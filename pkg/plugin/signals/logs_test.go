package signals

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/signals/signalstest/minimal"

	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
)

// logCluster answers the API server's requests that logs make, of the Deployment "web" and its two pods, in memory.
type logCluster struct {
	mu sync.Mutex
	// followed is what the follow of a container's log reads.
	followed *minimal.LineSource
	// read is true where a session that does not follow reads followed too, as the conformance kit's does: it reads
	// with no tail, which a read of rows always has.
	read bool
	// watching counts the watches that are open, and leased the clients that are lent.
	watching, leased int
}

func webPodOf(name string) corev1.Pod {
	yes := true
	return corev1.Pod{
		TypeMeta: metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"},
		ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "ns", UID: k8stypes.UID("uid-" + name), ResourceVersion: "1",
			Labels:          map[string]string{"app": "web"},
			OwnerReferences: []metav1.OwnerReference{{Kind: "ReplicaSet", Name: "web-1", UID: "set", Controller: &yes}},
		},
		// A container that is never started again.
		Spec: corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever, Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{{
			Name: "app", ContainerID: "containerd://" + name, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
		}}},
	}
}

// blocked is the body of a watch, which says nothing until it is closed.
type blocked struct {
	once   sync.Once
	closed chan struct{}
	gone   func()
}

func (b *blocked) Read([]byte) (int, error) {
	<-b.closed
	return 0, io.EOF
}

func (b *blocked) Close() error {
	b.once.Do(func() {
		close(b.closed)
		b.gone()
	})
	return nil
}

func (c *logCluster) RoundTrip(request *http.Request) (*http.Response, error) {
	answer := func(body io.ReadCloser) (*http.Response, error) {
		context.AfterFunc(request.Context(), func() { _ = body.Close() })
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"application/json"}}, Body: body, Request: request}, nil
	}
	object := func(value any) (*http.Response, error) {
		raw, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		return answer(io.NopCloser(strings.NewReader(string(raw))))
	}
	query := request.URL.Query()
	if query.Get("watch") == "true" {
		c.mu.Lock()
		c.watching++
		c.mu.Unlock()
		return answer(&blocked{closed: make(chan struct{}), gone: func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.watching--
		}})
	}
	pods := []corev1.Pod{webPodOf("web-1-a"), webPodOf("web-1-b")}
	list := metav1.ListMeta{ResourceVersion: "1"}
	switch path := request.URL.Path; {
	case strings.HasSuffix(path, "/log"):
		if query.Get("follow") == "true" || c.read && query.Get("tailLines") == "" {
			return answer(c.followed.Reader())
		}
		stamp := at.Add(-time.Minute)
		return answer(io.NopCloser(strings.NewReader(
			stamp.Format(time.RFC3339Nano) + " first\n" + stamp.Add(time.Second).Format(time.RFC3339Nano) + " second\n")))
	case path == "/api/v1/namespaces/ns/pods":
		if name, named := strings.CutPrefix(query.Get("fieldSelector"), "metadata.name="); named {
			pods = pods[:0]
			if strings.HasPrefix(name, "web-1-") {
				pods = append(pods, webPodOf(name))
			}
		}
		return object(corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}, ListMeta: list, Items: pods})
	case strings.HasPrefix(path, "/api/v1/namespaces/ns/pods/"):
		return object(webPodOf(path[strings.LastIndex(path, "/")+1:]))
	case path == "/apis/apps/v1/namespaces/ns/deployments/web":
		return object(appsv1.Deployment{
			TypeMeta:   metav1.TypeMeta{Kind: "Deployment", APIVersion: "apps/v1"},
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns", UID: "dep"},
			Spec:       appsv1.DeploymentSpec{Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}}},
		})
	case path == "/apis/apps/v1/namespaces/ns/replicasets":
		set := appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Name: "web-1", Namespace: "ns", UID: "set",
			OwnerReferences: []metav1.OwnerReference{{Kind: "Deployment", Name: "web", UID: "dep", Controller: new(true)}},
		}}
		return object(appsv1.ReplicaSetList{
			TypeMeta: metav1.TypeMeta{Kind: "ReplicaSetList", APIVersion: "apps/v1"}, ListMeta: list, Items: []appsv1.ReplicaSet{set},
		})
	}
	return &http.Response{StatusCode: http.StatusNotFound, Header: http.Header{}, Body: http.NoBody, Request: request}, nil
}

// logsOf is the logs of the cluster.
func logsOf(t *testing.T, c *logCluster) *siglogs.Service {
	t.Helper()
	if c.followed == nil {
		c.followed = minimal.NewLineSource()
	}
	client, err := kubernetes.NewForConfigAndClient(&rest.Config{Host: "https://cluster.invalid", QPS: -1}, &http.Client{Transport: c})
	if err != nil {
		t.Fatal(err)
	}
	service, err := siglogs.NewService(pluginlogs.SignalsOptions(
		func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *kubernetes.Clientset) error) error {
			c.mu.Lock()
			c.leased++
			c.mu.Unlock()
			defer func() {
				c.mu.Lock()
				defer c.mu.Unlock()
				c.leased--
			}()
			return use(ctx, client)
		}))
	if err != nil {
		t.Fatal(err)
	}
	return service
}

func openLogs(subject sdk.QuerySubject) sdk.OpenRequest {
	return sdk.OpenRequest{
		Connection: connection, Origin: subject, Signals: []string{signalLogs}, Selection: sdk.DefaultSelection(), Follow: true,
	}
}

type discard struct {
	mu  sync.Mutex
	seq uint64
}

func (d *discard) Next() sdk.Stream {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.seq++
	return sdk.Stream{Seq: d.seq}
}

func (*discard) Send(context.Context, sdk.Frame) error          { return nil }
func (*discard) Report(context.Context, sdk.SessionEvent) error { return nil }

func TestCloseStopsEveryWatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cluster := &logCluster{}
		p := newProvider(&metricsAPI{}, web())
		p.logs = logsOf(t, cluster)

		session, err := p.Open(t.Context(), openLogs(subject(resourceDeployments, "ns", "web", "dep")), &discard{})
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		count := func() (int, int, int) {
			cluster.mu.Lock()
			defer cluster.mu.Unlock()
			return cluster.watching, cluster.leased, cluster.followed.Readers()
		}
		if watching, leased, readers := count(); watching != 2 || leased == 0 || readers != 2 {
			t.Fatalf("open: %d watches, %d leases, %d readers", watching, leased, readers)
		}

		if err := session.Close(t.Context()); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if watching, leased, readers := count(); watching != 0 || leased != 0 || readers != 0 {
			t.Fatalf("closed: %d watches, %d leases, %d readers", watching, leased, readers)
		}
	})
}

func TestLogsOfAnotherIncarnationAreRefused(t *testing.T) {
	p := newProvider(&metricsAPI{}, web())
	p.logs = logsOf(t, &logCluster{})
	_, err := p.Open(context.Background(), openLogs(subject(resourcePods, "ns", "web-1-a", "old")), &discard{})
	if sdk.ProviderErrorKindOf(err) != sdk.FailNotFound {
		t.Fatalf("err: %v", err)
	}
}
