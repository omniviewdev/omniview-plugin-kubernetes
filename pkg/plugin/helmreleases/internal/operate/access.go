// Package operate changes releases. It is the only package of the module that runs Helm.
//
// A change starts from a plan that a person reviewed, checks it again, and then lets Helm's own upgrade or rollback work
// through a storage driver and a cluster client that stand between Helm and the API server. They write down every
// step, refuse whatever the plan did not say, and refuse everything after a stop. Helm's own cancel does not: it
// answers at once while its other goroutine goes on applying.
package operate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"helm.sh/helm/v4/pkg/kube"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
)

const (
	requestTimeout = time.Minute
	maxResponse    = 32 << 20
)

// Helm keeps the owner of a field under the name of the program. Under any other name than that of its own client, the
// next helm upgrade that applies on the server would conflict with every field that was changed here.
func init() { kube.ManagedFieldsManager = "helm" }

// silent takes the log of Helm, which quotes what servers and templates say.
var silent = slog.DiscardHandler

// gate is the transport of all that Helm does to objects. It knows for each write whether the API server answered,
// and lets nothing pass once it is shut.
type gate struct {
	base http.RoundTripper
	// ends cuts off every request that is on its way. Helm gives most of them no context of their own.
	ends context.Context
	// dry asks the API server only what a write would do.
	dry bool
	// guarded sends no write but to the object that the attempt names, and mayWrite is asked right before.
	guarded  bool
	mayWrite func() error

	mu   sync.Mutex
	shut error
	now  *attempt
	// first are the reads that are held, by the path of the object.
	first map[string]*firstRead
}

// attempt is what happened to the requests for one object.
type attempt struct {
	// sent says that a write left, and lost that the last one has no usable answer. A lost one can have been done.
	sent, lost bool
	// done says that a write was accepted.
	done bool
	// before and after are the resourceVersion that was read, and the one that the write answered.
	before, after string
	// missing says that the last read found nothing.
	missing bool
	// who is the object that may be written, and other what it became instead.
	who   *identity
	other string
	// at is what the requests have to be for.
	at *sending
	// into says that a write went into that object all the same, and made that the write made a new one.
	into, made bool
}

// begin counts the requests from now on for another object.
func (g *gate) begin(who *identity, at *sending) *attempt {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.now = &attempt{who: who, at: at}
	return g.now
}

func (g *gate) close(why error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.shut == nil {
		g.shut = why
	}
}

func (g *gate) note(change func(*attempt)) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.now != nil {
		change(g.now)
	}
}

func reads(req *http.Request) bool {
	return req.Method == http.MethodGet || req.Method == http.MethodHead
}

func (g *gate) RoundTrip(req *http.Request) (*http.Response, error) {
	if g.guarded && !reads(req) {
		return g.careful(req)
	}
	return g.send(req)
}

func (g *gate) send(req *http.Request) (*http.Response, error) {
	write := !reads(req)
	query := req.URL.Query()
	g.mu.Lock()
	shut := g.shut
	if shut == nil && write && g.now != nil {
		g.now.sent, g.now.lost = true, true // Until the answer is here.
	}
	g.mu.Unlock()
	if shut != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, shut
	}
	if watch := query.Get("watch"); !write && (watch == "true" || watch == "1") {
		return g.base.RoundTrip(req)
	}
	if !write {
		if held := g.again(req); held != nil {
			return held, nil
		}
	}
	if write && g.dry {
		var err error
		if req, err = g.proves(req); err != nil {
			return nil, err
		}
		query.Set("dryRun", "All")
		req = req.Clone(req.Context())
		req.URL.RawQuery = query.Encode()
		if req.Method == http.MethodDelete {
			if err := onlyAsk(req); err != nil {
				return nil, err
			}
		}
	}
	ctx, cancel := context.WithTimeout(req.Context(), requestTimeout)
	defer cancel()
	defer context.AfterFunc(g.ends, cancel)()
	response, err := g.base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		if write && noLogin(err) { // Without a login nothing is sent.
			g.note(func(a *attempt) { a.lost = false })
		}
		return nil, err
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxResponse+1))
	_ = response.Body.Close()
	if err == nil && len(body) > maxResponse {
		err = errors.New("the answer of the API server is too large")
	}
	if err != nil {
		return nil, err
	}
	response.Body, response.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	if !write {
		g.note(func(a *attempt) {
			a.missing = response.StatusCode == http.StatusNotFound
			if response.StatusCode == http.StatusOK {
				a.before = versionOf(body)
			}
		})
		g.keeps(req, response, body)
		return response, nil
	}
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return nil, errors.New("the API server redirected a write, which is not followed")
	}
	if response.StatusCode == http.StatusConflict {
		g.lets(req.URL.Path)
	}
	// A client of Kubernetes sends any request again that is answered with this. A write is sent once.
	response.Header.Del("Retry-After")
	g.note(func(a *attempt) {
		a.lost = response.StatusCode >= 500
		if response.StatusCode < 300 {
			a.done, a.after = true, versionOf(body)
		}
	})
	return response, nil
}

// onlyAsk has a deletion be a dry run. The API server takes no notice of the address when the options are in the body.
func onlyAsk(req *http.Request) error {
	options := map[string]any{"kind": "DeleteOptions", "apiVersion": "v1"}
	if req.Body != nil {
		body, err := io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return err
		}
		if len(body) != 0 && json.Unmarshal(body, &options) != nil {
			return errNoShape
		}
	}
	options["dryRun"] = []string{"All"}
	body, err := json.Marshal(options)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Body, req.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
	return nil
}

func versionOf(body []byte) string {
	var object struct {
		Metadata struct{ ResourceVersion string }
	}
	_ = json.Unmarshal(body, &object) // No version is no claim.
	return object.Metadata.ResourceVersion
}

// getter gives Helm a way to the cluster. Its transport has the login, so nothing of it is told.
type getter struct {
	config    *rest.Config
	client    *http.Client
	namespace string

	once   sync.Once
	cached discovery.CachedDiscoveryInterface
	mapper meta.RESTMapper
	err    error
	// like has the same discovery.
	like *getter
}

func newGetter(config *rest.Config, transport http.RoundTripper, namespace string) *getter {
	config.Transport = transport
	return &getter{config: config, client: &http.Client{Transport: transport}, namespace: namespace}
}

func (g *getter) discover() {
	g.once.Do(func() {
		if g.like != nil {
			g.like.discover()
			g.cached, g.mapper, g.err = g.like.cached, g.like.mapper, g.like.err
			return
		}
		found, err := discovery.NewDiscoveryClientForConfigAndClient(g.config, g.client)
		if err != nil {
			g.err = err
			return
		}
		g.cached = memory.NewMemCacheClient(found)
		g.mapper = restmapper.NewDeferredDiscoveryRESTMapper(g.cached)
	})
}

func (g *getter) ToRESTConfig() (*rest.Config, error) { return rest.CopyConfig(g.config), nil }

func (g *getter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	g.discover()
	return g.cached, g.err
}

func (g *getter) ToRESTMapper() (meta.RESTMapper, error) {
	g.discover()
	return g.mapper, g.err
}

func (g *getter) ToRawKubeConfigLoader() clientcmd.ClientConfig { return inNamespace(g.namespace) }

type inNamespace string

func (inNamespace) RawConfig() (clientcmdapi.Config, error) { return clientcmdapi.Config{}, nil }
func (inNamespace) ClientConfig() (*rest.Config, error) {
	return nil, errors.New("the login of the connection is not told")
}
func (n inNamespace) Namespace() (string, bool, error)   { return string(n), true, nil }
func (inNamespace) ConfigAccess() clientcmd.ConfigAccess { return nil }

// lane is the way of a plan, and of the looks of a run: its client asks for dry runs, and plain only reads. Under both
// lies a transport that refuses everything else.
type lane struct {
	*gate
	getter *getter
	client *kube.Client
	plain  *getter
}

func newLane(ends context.Context, from way.Looking, namespace string) *lane {
	g := &gate{base: from.Transport(), ends: ends, dry: true}
	out := &lane{gate: g, getter: newGetter(from.Config(), g, namespace)}
	out.client = helmClient(out.getter)
	out.plain = newGetter(from.Config(), &gate{base: from.Transport(), ends: ends}, namespace)
	out.plain.like = out.getter
	return out
}

// actor is the way of a run that writes objects: only those that it began, and only while mayWrite says so.
type actor struct {
	*gate
	getter *getter
	client *kube.Client
}

func newActor(ends context.Context, from way.Changing, namespace string, mayWrite func() error) *actor {
	g := &gate{base: from.Transport(), ends: ends, guarded: true, mayWrite: mayWrite}
	out := &actor{gate: g, getter: newGetter(from.Config(), g, namespace)}
	out.client = helmClient(out.getter)
	return out
}

func helmClient(of *getter) *kube.Client {
	out := kube.New(of)
	out.Namespace = of.namespace
	out.SetLogger(silent)
	return out
}

// each does n things, some at a time, and answers the first error of the context. A panic in one of them is one of the
// caller, who can end his work with it: in a goroutine of its own it would end the process.
func each(ctx context.Context, n int, do func(int)) error {
	const together = 8
	var wait sync.WaitGroup
	var failed atomic.Value
	defer func() {
		if why := failed.Load(); why != nil {
			panic(why)
		}
	}()
	room := make(chan struct{}, together)
	for i := range n {
		select {
		case room <- struct{}{}:
		case <-ctx.Done():
			wait.Wait()
			return ctx.Err()
		}
		wait.Go(func() {
			defer func() {
				if why := recover(); why != nil {
					failed.Store(fmt.Sprint(why))
				}
				<-room
			}()
			do(i)
		})
	}
	wait.Wait()
	return ctx.Err()
}

func minutes(d time.Duration) string {
	if d%time.Minute != 0 {
		return d.String()
	}
	if d == time.Minute {
		return "1 minute"
	}
	return strings.TrimSuffix(d.String(), "m0s") + " minutes"
}
