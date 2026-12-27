package networker

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	apitypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"

	"github.com/omniview/kubernetes/pkg/connid"
)

func livePod(name string, uid apitypes.UID, phase corev1.PodPhase) *corev1.Pod {
	return &corev1.Pod{
		TypeMeta: metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"},
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uid, ResourceVersion: "7", Labels: map[string]string{"app": "web"},
			CreationTimestamp: metav1.Now()},
		Status: corev1.PodStatus{Phase: phase},
	}
}

var pods = schema.GroupResource{Resource: "pods"}

// read is one answer to a read of the pod, and watched what the watch that follows it says before it breaks.
type read struct {
	pod     *corev1.Pod
	err     error
	refused error
	watched []watch.Event
	uptime  time.Duration
}

// follow runs the life of the pod "web" over the scripted reads. After the last one the context ends. Somebody uses the forward all the while.
func follow(t *testing.T, reads ...read) (*fakeClock, int, error) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	clock := &fakeClock{now: time.Unix(1000, 0)}
	client := fake.NewClientset()
	at, watches := -1, 0
	client.PrependReactor("get", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		at++
		if at == len(reads) {
			cancel()
			return true, nil, context.Canceled
		}
		return true, reads[at].pod, reads[at].err
	})
	client.PrependWatchReactor("pods", func(action k8stesting.Action) (bool, watch.Interface, error) {
		watches++
		restrictions := action.(k8stesting.WatchAction).GetWatchRestrictions()
		assert.Equal(t, "metadata.name=web", restrictions.Fields.String(), "one pod is watched and not a namespace")
		assert.Equal(t, "7", restrictions.ResourceVersion, "from what was read")
		step := reads[at]
		if step.refused != nil {
			return true, nil, step.refused
		}
		clock.Advance(step.uptime)
		stream := watch.NewFakeWithChanSize(len(step.watched), false)
		for _, event := range step.watched {
			stream.Action(event.Type, event.Object)
		}
		stream.Stop()
		return true, stream, nil
	})
	used := make(chan struct{})
	go func() {
		for {
			select {
			case used <- struct{}{}:
			case <-ctx.Done():
				return
			}
		}
	}()
	life := podLife{pods: client.CoreV1().Pods("ns"), name: "web", clock: clock, allowed: func() error { return nil }, used: used}
	err := life.end(ctx)
	return clock, watches, err
}

func TestAPodThatIsGoneEndsItsLife(t *testing.T) {
	running := livePod("web", "one", corev1.PodRunning)
	gone := apierrors.NewNotFound(pods, "web")
	// Its containers end before the pod is gone.
	stopped := livePod("web", "one", corev1.PodSucceeded)
	stopped.DeletionTimestamp = &metav1.Time{Time: time.Unix(1, 0)}
	killed := livePod("web", "one", corev1.PodFailed)
	killed.DeletionTimestamp = stopped.DeletionTimestamp
	for name, c := range map[string]struct {
		reads []read
		why   string
	}{
		"deleted while it is watched":        {[]read{{pod: running, watched: []watch.Event{{Type: watch.Modified, Object: running}, {Type: watch.Deleted, Object: running}}}}, "Pod deleted"},
		"finished while it is watched":       {[]read{{pod: running, watched: []watch.Event{{Type: watch.Modified, Object: livePod("web", "one", corev1.PodSucceeded)}}}}, "Pod finished"},
		"failed while it is watched":         {[]read{{pod: running, watched: []watch.Event{{Type: watch.Modified, Object: livePod("web", "one", corev1.PodFailed)}}}}, "Pod finished"},
		"finished before it was watched":     {[]read{{pod: livePod("web", "one", corev1.PodSucceeded)}}, "Pod finished"},
		"deleted, and its containers ended":  {[]read{{pod: running, watched: []watch.Event{{Type: watch.Modified, Object: stopped}}}}, "Pod deleted"},
		"deleted, and its containers failed": {[]read{{pod: killed}}, "Pod deleted"},
		"deleted while the watch broke":      {[]read{{pod: running}, {err: gone}}, "Pod deleted"},
		"replaced while the watch broke":     {[]read{{pod: running}, {pod: livePod("web", "two", corev1.PodRunning)}}, "Pod deleted"},
		"replaced while it is watched":       {[]read{{pod: running, watched: []watch.Event{{Type: watch.Added, Object: livePod("web", "two", corev1.PodRunning)}}}}, "Pod deleted"},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := follow(t, c.reads...)
			var end *podGoneError
			require.ErrorAs(t, err, &end)
			assert.Equal(t, c.why, err.Error())
			assert.ErrorIs(t, err, lost(), "a workload goes on to its next pod")
		})
	}
}

func TestWhatIsNotTheEndOfAPodEndsNothing(t *testing.T) {
	running := livePod("web", "one", corev1.PodRunning)
	expired := apierrors.NewResourceExpired("too old").Status()
	// What a gateway in front of the API server answers for a path it does not know.
	gateway := apierrors.NewGenericServerResponse(http.StatusNotFound, "get", pods, "web", "404 page not found", 0, true)
	terminating := running.DeepCopy()
	terminating.DeletionTimestamp = &metav1.Time{Time: time.Unix(1, 0)}
	clock, watches, err := follow(t,
		read{pod: running, watched: []watch.Event{{Type: watch.Error, Object: &expired}}},
		read{err: errors.New("connection refused")},
		read{err: gateway},
		// What says yes to everything in front of a cluster: an answer that is no pod.
		read{pod: &corev1.Pod{}},
		// What a proxy of many clusters answers for a cluster it does not have, in the form of an API server.
		read{err: apierrors.NewNotFound(schema.GroupResource{Group: "management.example.com", Resource: "clusters"}, "web")},
		read{err: apierrors.NewNotFound(pods, "another")},
		read{pod: running, watched: []watch.Event{{Type: watch.Modified, Object: terminating}, {Type: watch.Deleted, Object: livePod("web", "another", corev1.PodRunning)}}, uptime: time.Hour},
		read{pod: running},
	)
	require.NoError(t, err)
	assert.Equal(t, 3, watches)
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, maxReconnectBackoff, time.Second}, clock.Waits(), "each failure waits longer, and a watch that lasted starts over at once")
}

func TestAPodThatMayNotBeSeenIsNotFollowed(t *testing.T) {
	forbidden := apierrors.NewForbidden(pods, "web", errors.New("no"))
	for name, only := range map[string]read{
		"no right to read":  {err: forbidden},
		"no right to watch": {pod: livePod("web", "one", corev1.PodRunning), refused: forbidden},
		"its path refused":  {err: apierrors.NewUnauthorized(diag.PathRefused)},
	} {
		t.Run(name, func(t *testing.T) {
			clock, _, err := follow(t, only, read{err: apierrors.NewNotFound(pods, "web")})
			require.NoError(t, err)
			assert.Empty(t, clock.Waits(), "it is not asked again")
		})
	}
}

func TestALoginThatFailedIsTriedAgainOnceTheForwardIsUsed(t *testing.T) {
	for name, failed := range map[string]error{
		"refused":              apierrors.NewUnauthorized("expired"),
		"no login to be had":   &url.Error{Op: "Get", URL: "https://api", Err: errors.New("getting credentials: exec: executable login failed with exit code 1")},
		"no login for a watch": nil,
	} {
		t.Run(name, func(t *testing.T) {
			first := read{err: failed}
			if failed == nil {
				first = read{pod: livePod("web", "one", corev1.PodRunning), refused: apierrors.NewUnauthorized("expired")}
			}
			// The port is used all the while, as by a page that polls it.
			reads := slices.Repeat([]read{first}, 14)
			reads = append(reads, read{pod: livePod("web", "one", corev1.PodRunning)}, first, read{err: apierrors.NewNotFound(pods, "web")})
			clock, _, err := follow(t, reads...)
			require.ErrorIs(t, err, errPodDeleted)
			waits := clock.Waits()
			require.Len(t, waits, 16)
			assert.Equal(t, []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}, waits[:3], "each failure waits longer")
			assert.Equal(t, maxLoginBackoff, waits[13])
			assert.Equal(t, []time.Duration{time.Second, time.Second}, waits[14:], "a read that worked starts over")
		})
	}
}

// cluster is an API server with the pods of one workload: it reads, lists and watches them and opens tunnels.
type cluster struct {
	*httptest.Server
	mu      sync.Mutex
	pods    map[string]*corev1.Pod
	watches map[string]chan watch.Event
	tunnels chan string
	watched chan string
	left    chan string
	// cut ends one tunnel from the side of the API server.
	cut chan struct{}
	// expired: the login is refused, but for tunnels.
	expired bool
	// noTunnels: a good login is refused each tunnel, as by a proxy, and is good for all else.
	noTunnels bool
	// replicas is what the Deployment "web" wants now; nil where there is none.
	replicas *int64
	// ports are those of the Service "web" now.
	ports []any
	// listsRefused says that the pods may be listed once, and not again.
	listsRefused bool
	lists        int
	reads        int
	// selector is the one that the service has now.
	selector map[string]string
	// login is the login command of the kubeconfig, in the place of a token, and token the only one that is taken then.
	login *clientcmdapi.ExecConfig
	token string
	// kubeconfig is that of the connection, which all of its forwards share.
	kubeconfig string
	// path is what the server of the kubeconfig has behind its host, as behind a gateway.
	path string
}

func newCluster(t *testing.T, names ...string) *cluster {
	t.Helper()
	c := &cluster{pods: map[string]*corev1.Pod{}, watches: map[string]chan watch.Event{}, tunnels: make(chan string, 8), watched: make(chan string, 8), left: make(chan string, 8), cut: make(chan struct{})}
	for _, name := range names {
		c.pods[name] = livePod(name, apitypes.UID(name), corev1.PodRunning)
	}
	c.Server = httptest.NewTLSServer(c)
	t.Cleanup(func() {
		c.CloseClientConnections()
		c.Close()
	})
	return c
}

func (c *cluster) delete(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	pod := c.pods[name]
	delete(c.pods, name)
	if stream := c.watches[name]; stream != nil {
		stream <- watch.Event{Type: watch.Deleted, Object: pod}
	}
}

// refuse answers as an API server does.
func refuse(w http.ResponseWriter, err *apierrors.StatusError) {
	status := err.Status()
	status.TypeMeta = metav1.TypeMeta{Kind: "Status", APIVersion: "v1"}
	w.WriteHeader(int(status.Code))
	_ = json.NewEncoder(w).Encode(status)
}

func (c *cluster) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.URL.Path, c.path+"/api") {
		http.NotFound(w, r)
		return
	}
	_, name, _ := strings.Cut(r.URL.Path, "/pods/")
	if name, tunnel := strings.CutSuffix(name, "/portforward"); tunnel {
		if c.noTunnels {
			w.Header().Set("Content-Type", "application/json")
			refuse(w, apierrors.NewUnauthorized("no"))
			return
		}
		if _, err := httpstream.Handshake(r, w, []string{"portforward.k8s.io"}); err != nil {
			return
		}
		connection := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(httpstream.Stream, <-chan struct{}) error { return nil })
		if connection != nil {
			c.tunnels <- name
			select {
			case <-connection.CloseChan():
			case <-c.cut:
				_ = connection.Close()
			}
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	c.mu.Lock()
	refused := c.login != nil && r.Header.Get("Authorization") != "Bearer "+c.token ||
		c.expired && strings.HasSuffix(r.URL.Path, "/selfsubjectreviews") // The question of the connection, whether the login is good.
	c.mu.Unlock()
	if c.noTunnels && strings.HasSuffix(r.URL.Path, "/selfsubjectreviews") {
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"kind":"SelfSubjectReview","apiVersion":"authentication.k8s.io/v1","status":{"userInfo":{"username":"somebody"}}}`)
		return
	}
	if refused {
		refuse(w, apierrors.NewUnauthorized("expired"))
		return
	}
	if r.URL.Query().Get("watch") != "" {
		name = strings.TrimPrefix(r.URL.Query().Get("fieldSelector"), "metadata.name=")
		stream := make(chan watch.Event, 1)
		c.mu.Lock()
		c.watches[name] = stream
		c.mu.Unlock()
		w.(http.Flusher).Flush()
		c.watched <- name
		defer func() { c.left <- name }()
		for {
			select {
			case <-r.Context().Done():
				return
			case event := <-stream:
				_ = json.NewEncoder(w).Encode(map[string]any{"type": event.Type, "object": event.Object})
				w.(http.Flusher).Flush()
			}
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if strings.HasSuffix(r.URL.Path, "/services/web") {
		// It is there as long as the test keeps a pod of it.
		if len(c.pods) == 0 {
			refuse(w, apierrors.NewNotFound(schema.GroupResource{Resource: "services"}, "web"))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "Service", "apiVersion": "v1", "metadata": map[string]any{"name": "web", "namespace": "ns"}, "spec": map[string]any{"selector": c.selector, "ports": c.ports}})
		return
	}
	if strings.HasSuffix(r.URL.Path, "/deployments/web") {
		if c.replicas == nil {
			refuse(w, apierrors.NewNotFound(schema.GroupResource{Group: "apps", Resource: "deployments"}, "web"))
			return
		}
		_ = json.NewEncoder(w).Encode(deployment(*c.replicas))
		return
	}
	if name == "" {
		if c.lists++; c.listsRefused && c.lists > 1 {
			refuse(w, apierrors.NewForbidden(pods, "", errors.New("no")))
			return
		}
		list := corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}}
		wanted, err := labels.Parse(r.URL.Query().Get("labelSelector"))
		for _, pod := range c.pods {
			if err != nil || !wanted.Matches(labels.Set(pod.Labels)) {
				continue
			}
			list.Items = append(list.Items, *pod)
		}
		_ = json.NewEncoder(w).Encode(list)
		return
	}
	c.reads++
	if c.expired {
		refuse(w, apierrors.NewUnauthorized("expired"))
		return
	}
	pod := c.pods[name]
	if pod == nil {
		refuse(w, apierrors.NewNotFound(pods, name))
		return
	}
	_ = json.NewEncoder(w).Encode(pod)
}

// forward opens a forward of the target on a free local port, and is its result and that port.
func (c *cluster) forward(t *testing.T, ctx context.Context, forwarder networker.ResourceForwarder, key, name string, data map[string]any) (*networker.ForwarderResult, string) {
	t.Helper()
	result, address, err := c.start(t, ctx, forwarder, key, name, data)
	require.NoError(t, err)
	return heard(t, result), address
}

func deployment(replicas int64) map[string]any {
	return map[string]any{
		"kind": "Deployment", "apiVersion": "apps/v1", "metadata": map[string]any{"name": "web", "namespace": "ns"},
		"spec": map[string]any{"replicas": replicas, "selector": map[string]any{"matchLabels": map[string]any{"app": "web"}}},
	}
}

func (c *cluster) start(t *testing.T, ctx context.Context, forwarder networker.ResourceForwarder, key, name string, data map[string]any) (*networker.ForwarderResult, string, error) {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["c"] = &clientcmdapi.Cluster{Server: c.URL + c.path}
	if certificate := c.Certificate(); certificate != nil {
		config.Clusters["c"].CertificateAuthorityData = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate.Raw})
	}
	config.AuthInfos["u"] = &clientcmdapi.AuthInfo{Token: "t"}
	if c.login != nil {
		config.AuthInfos["u"] = &clientcmdapi.AuthInfo{Exec: c.login}
	}
	config.Contexts["x"] = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}
	config.CurrentContext = "x"
	if c.kubeconfig == "" {
		c.kubeconfig = filepath.Join(t.TempDir(), "config")
		require.NoError(t, clientcmd.WriteToFile(*config, c.kubeconfig))
	}
	connection := &types.Connection{ID: "x", Name: "x", Data: map[string]any{"kubeconfig": c.kubeconfig, connid.DataKeyContext: "x"}}

	free, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	address := free.Addr().String()
	require.NoError(t, free.Close())
	_, text, _ := net.SplitHostPort(address)
	port, err := strconv.Atoi(text)
	require.NoError(t, err)

	data["metadata"] = map[string]any{"name": name, "namespace": "ns"}
	result, err := forwarder.ForwardResource(ctx, &types.PluginContext{Context: ctx, Connection: connection}, networker.ResourcePortForwardHandlerOpts{
		Resource: networker.PortForwardResourceConnection{ConnectionID: "x", ResourceKey: key, ResourceID: name, ResourceData: taggedFixture(data)},
		Options:  networker.PortForwardSessionOptions{LocalPort: int32(port), RemotePort: 8080},
	})
	return result, address, err
}

func next(t *testing.T, from <-chan string) string {
	t.Helper()
	select {
	case name := <-from:
		return name
	case <-time.After(10 * time.Second):
		t.Fatal("nothing came in time")
		return ""
	}
}

func listens(address string) bool {
	connection, err := net.DialTimeout("tcp", address, time.Second)
	if err == nil {
		_ = connection.Close()
	}
	return err == nil
}

func TestAnIdleForwardOfAPodEndsWithIt(t *testing.T) {
	c := newCluster(t, "web")
	result, address := c.forward(t, t.Context(), &PodResourceForwarder{}, "k8s:/pods", "web", map[string]any{})
	<-result.Ready
	require.Equal(t, "web", next(t, c.tunnels))
	require.Equal(t, "web", next(t, c.watched))
	c.delete("web")
	require.EqualError(t, drain(t, result.ErrCh), "Pod deleted")
	require.False(t, listens(address), "nothing listens on its port")
	require.Equal(t, "web", next(t, c.left), "and nothing is watched")
}

func TestAForwardGoesToTheServerOfTheKubeconfig(t *testing.T) {
	service := map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}}
	for name, target := range map[string]struct {
		forwarder networker.ResourceForwarder
		key       string
		data      map[string]any
	}{
		"a pod":     {&PodResourceForwarder{}, "k8s:/pods", map[string]any{}},
		"a service": {&WorkloadResourceForwarder{}, "k8s:/services", service},
	} {
		t.Run(name+" over http", func(t *testing.T) {
			c := newCluster(t, "web")
			c.Close()
			c.Server = httptest.NewServer(c)
			c.forward(t, t.Context(), target.forwarder, target.key, "web", target.data)
			require.Equal(t, "web", next(t, c.tunnels))
		})
		t.Run(name+" behind a path", func(t *testing.T) {
			c := newCluster(t, "web")
			c.path = "/k8s/clusters/one"
			c.forward(t, t.Context(), target.forwarder, target.key, "web", target.data)
			require.Equal(t, "web", next(t, c.tunnels))
		})
	}
}

func TestAnIdleForwardOfAServiceGoesOnToTheNextPod(t *testing.T) {
	c := newCluster(t, "one")
	result, address := c.forward(t, t.Context(), &WorkloadResourceForwarder{}, "k8s:/services", "web", map[string]any{"spec": map[string]any{"selector": map[string]any{"app": "web"}}})
	<-result.Ready
	require.Equal(t, "one", next(t, c.tunnels))
	require.Equal(t, "one", next(t, c.watched))
	c.mu.Lock()
	c.pods["two"] = livePod("two", "two", corev1.PodRunning)
	c.mu.Unlock()
	c.delete("one")
	require.Equal(t, "two", next(t, c.tunnels))
	require.Equal(t, "one", next(t, c.left))
	require.Equal(t, "two", next(t, c.watched))
	require.Eventually(t, func() bool { return listens(address) }, 5*time.Second, 20*time.Millisecond, "on the port it had")
	select {
	case err := <-result.ErrCh:
		t.Fatalf("the forward ended: %v", err)
	default:
	}
}

func TestAForwardThatIsStoppedLeavesNoWatch(t *testing.T) {
	c := newCluster(t, "web")
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	result, address := c.forward(t, ctx, &PodResourceForwarder{}, "k8s:/pods", "web", map[string]any{})
	<-result.Ready
	require.Equal(t, "web", next(t, c.watched))
	stop()
	require.NoError(t, drain(t, result.ErrCh))
	require.Equal(t, "web", next(t, c.left))
	require.False(t, listens(address))
}

func TestAForwardThatLosesItsTunnelLeavesNoWatch(t *testing.T) {
	c := newCluster(t, "web")
	result, _ := c.forward(t, t.Context(), &PodResourceForwarder{}, "k8s:/pods", "web", map[string]any{})
	<-result.Ready
	require.Equal(t, "web", next(t, c.watched))
	c.cut <- struct{}{}
	err := drain(t, result.ErrCh)
	require.Error(t, err)
	require.NotErrorAs(t, err, new(*podGoneError), "the pod lives")
	require.Equal(t, "web", next(t, c.left))
}

func TestAForwardWhoseLoginExpiredAsksAgainWhenItIsUsed(t *testing.T) {
	c := newCluster(t, "web")
	c.expired = true
	result, address := c.forward(t, t.Context(), &PodResourceForwarder{}, "k8s:/pods", "web", map[string]any{})
	<-result.Ready
	reads := func() int {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.reads
	}
	require.Eventually(t, func() bool { return reads() == 1 }, 10*time.Second, 10*time.Millisecond)
	time.Sleep(1500 * time.Millisecond)
	require.Equal(t, 1, reads(), "nobody uses it, so nobody is asked to sign in")
	c.delete("web")
	c.mu.Lock()
	c.expired = false
	c.mu.Unlock()
	require.True(t, listens(address))
	require.EqualError(t, drain(t, result.ErrCh), "Pod deleted")
}
