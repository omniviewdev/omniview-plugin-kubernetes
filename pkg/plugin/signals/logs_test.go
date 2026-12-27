package signals

import (
	"context"
	"encoding/json"
	"fmt"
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
	// retirements end the clients that are lent.
	retirements []context.CancelFunc
	// reads counts the requests for a log.
	reads int
	// replacedPod has a read of one Pod answer with another of its name, while the lists still have the old one;
	// replacedWorkload has the Deployment be another.
	replacedPod, replacedWorkload bool
	// refuseList and refuseLog are the status that refuses a list of Pods, and a log.
	refuseList, refuseLog int
	// refusedPod is the one Pod whose log refuseLog refuses, and empty for every Pod's.
	refusedPod string
	// workloadReads counts the reads of the Deployment.
	workloadReads int
	// mirror is the UID that the kubelet knows a static Pod by, which its mirror Pod is annotated with; unnamed has a
	// read of a Pod answer with no UID.
	mirror  string
	unnamed bool
	// unowned has the annotated Pod owned by no Node, podStatus refuses the read of a Pod, and stalledPath is the one read of
	// the API's kinds that answers never.
	unowned     bool
	podStatus   int
	stalledPath string
	// installed has observe.example/v1 serve one kind more, and versionReads counts the reads of its kinds.
	installed    bool
	versionReads int
	// downs is how many reads of the kinds of apps/v1 fail; stalled has every read of the API's kinds answer never.
	downs, discoveries int
	stalled            bool
	// accepted are the Accept headers of the reads of one object.
	accepted []string
	// recreated has the Pod "web-1-a" be another one to the list of the workload and to a read of it, while the list of
	// the Pod by its name still has the one before.
	recreated bool
	// events are what the requests for events answer.
	events *eventsAPI
}

// retire ends every client that is lent, as the retirement of their generation does.
func (c *logCluster) retire() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, retire := range c.retirements {
		retire()
	}
}

func (c *logCluster) replaceWorkload() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.replacedWorkload = true
}

func (c *logCluster) logReads() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.reads
}

func (c *logCluster) holding() (watching, leased int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.watching, c.leased
}

func refused(request *http.Request, code int) (*http.Response, error) {
	body := fmt.Sprintf(`{"kind":"Status","apiVersion":"v1","status":"Failure","code":%d,"reason":%q}`,
		code, http.StatusText(code))
	return &http.Response{
		StatusCode: code, Header: http.Header{"Content-Type": {"application/json"}},
		Body: io.NopCloser(strings.NewReader(body)), Request: request,
	}, nil
}

func resources(version string, list ...metav1.APIResource) metav1.APIResourceList {
	return metav1.APIResourceList{
		TypeMeta: metav1.TypeMeta{Kind: "APIResourceList", APIVersion: "v1"}, GroupVersion: version, APIResources: list,
	}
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
	switch path := request.URL.Path; {
	case strings.HasPrefix(path, "/api/v1/") && strings.HasSuffix(path, "/events") && c.events != nil:
		status, body := c.events.answer(request)
		response, err := answer(body)
		if err == nil {
			response.StatusCode = status
		}
		return response, err
	case path == "/apis/observe.example":
		return object(metav1.APIGroup{
			TypeMeta: metav1.TypeMeta{Kind: "APIGroup", APIVersion: "v1"}, Name: "observe.example",
			Versions: []metav1.GroupVersionForDiscovery{
				{GroupVersion: "observe.example/v1", Version: "v1"}, {GroupVersion: "observe.example/v1alpha1", Version: "v1alpha1"},
			},
			PreferredVersion: metav1.GroupVersionForDiscovery{GroupVersion: "observe.example/v1", Version: "v1"},
		})
	case path == "/apis/observe.example/v1":
		c.mu.Lock()
		defer c.mu.Unlock()
		c.versionReads++
		kinds := []metav1.APIResource{{Name: "monitors", Kind: "Monitor", Namespaced: true}}
		if c.installed {
			kinds = append(kinds, metav1.APIResource{Name: "alerts", Kind: "Alert", Namespaced: true})
		}
		return object(resources("observe.example/v1", kinds...))
	case path == "/apis/observe.example/v1alpha1":
		return object(resources("observe.example/v1alpha1", metav1.APIResource{Name: "scrapes", Kind: "Scrape", Namespaced: true}))
	case path == "/api/v1" || path == "/apis/apps" || path == "/apis/apps/v1":
		c.mu.Lock()
		c.discoveries++
		stalled, down := c.stalled || path == c.stalledPath, path == "/apis/apps/v1" && c.downs > 0
		if down {
			c.downs--
		}
		c.mu.Unlock()
		if stalled {
			<-request.Context().Done()
			return nil, request.Context().Err()
		}
		switch {
		case down:
			return refused(request, http.StatusServiceUnavailable)
		case path == "/api/v1":
			return object(resources("v1", metav1.APIResource{Name: "pods", Kind: "Pod", Namespaced: true},
				metav1.APIResource{Name: "nodes", Kind: "Node"}))
		case path == "/apis/apps":
			return object(metav1.APIGroup{
				TypeMeta: metav1.TypeMeta{Kind: "APIGroup", APIVersion: "v1"}, Name: "apps",
				Versions:         []metav1.GroupVersionForDiscovery{{GroupVersion: "apps/v1", Version: "v1"}},
				PreferredVersion: metav1.GroupVersionForDiscovery{GroupVersion: "apps/v1", Version: "v1"},
			})
		}
		return object(resources("apps/v1", metav1.APIResource{Name: "deployments", Kind: "Deployment", Namespaced: true}))
	case path == "/api/v1/nodes/n1":
		return object(corev1.Node{
			TypeMeta: metav1.TypeMeta{Kind: "Node", APIVersion: "v1"}, ObjectMeta: metav1.ObjectMeta{Name: "n1", UID: "uid-n1"},
		})
	}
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
	// No container here has been restarted, so none has a previous one. A follow looks for one's last line, which the API server refuses like this.
	case strings.HasSuffix(path, "/log") && query.Get("previous") == "true" && query.Get("tailLines") == "1":
		return refused(request, http.StatusBadRequest)
	case strings.HasSuffix(path, "/log"):
		c.mu.Lock()
		c.reads++
		c.mu.Unlock()
		if c.refuseLog != 0 && strings.Contains(path, "/"+c.refusedPod) {
			return refused(request, c.refuseLog)
		}
		if query.Get("follow") == "true" || c.read && query.Get("tailLines") == "" {
			return answer(c.followed.Reader())
		}
		stamp := at.Add(-time.Minute)
		return answer(io.NopCloser(strings.NewReader(
			stamp.Format(time.RFC3339Nano) + " first\n" + stamp.Add(time.Second).Format(time.RFC3339Nano) + " second\n")))
	case path == "/api/v1/namespaces/ns/pods":
		if c.refuseList != 0 {
			return refused(request, c.refuseList)
		}
		if name, named := strings.CutPrefix(query.Get("fieldSelector"), "metadata.name="); named {
			pods = pods[:0]
			if strings.HasPrefix(name, "web-1-") {
				pods = append(pods, webPodOf(name))
			}
		}
		for i := range pods {
			if c.recreated && pods[i].Name == "web-1-a" && query.Get("fieldSelector") == "" {
				pods[i].UID = "another"
			}
		}
		return object(corev1.PodList{TypeMeta: metav1.TypeMeta{Kind: "PodList", APIVersion: "v1"}, ListMeta: list, Items: pods})
	case strings.HasPrefix(path, "/api/v1/namespaces/ns/pods/"):
		pod := webPodOf(path[strings.LastIndex(path, "/")+1:])
		if c.replacedPod || c.recreated && pod.Name == "web-1-a" {
			pod.UID = "another"
		}
		c.mu.Lock()
		c.accepted = append(c.accepted, request.Header.Get("Accept"))
		if c.podStatus != 0 {
			defer c.mu.Unlock()
			return refused(request, c.podStatus)
		}
		if c.mirror != "" {
			pod.Annotations = map[string]string{corev1.MirrorPodAnnotationKey: c.mirror}
			if !c.unowned {
				pod.OwnerReferences = []metav1.OwnerReference{{Kind: "Node", Name: "n1", UID: "uid-n1", Controller: new(true)}}
			}
		}
		if c.unnamed {
			pod.UID = ""
		}
		c.mu.Unlock()
		return object(pod)
	case path == "/apis/apps/v1/namespaces/ns/deployments/web":
		uid := k8stypes.UID("dep")
		c.mu.Lock()
		c.workloadReads++
		if c.replacedWorkload {
			uid = "another"
		}
		c.mu.Unlock()
		return object(appsv1.Deployment{
			TypeMeta:   metav1.TypeMeta{Kind: "Deployment", APIVersion: "apps/v1"},
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns", UID: uid},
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
func logsOf(t *testing.T, c *logCluster) *pluginlogs.Signals {
	t.Helper()
	if c.followed == nil {
		c.followed = minimal.NewLineSource()
	}
	service, err := pluginlogs.NewSignals(c.borrow(t))
	if err != nil {
		t.Fatal(err)
	}
	return service
}

// borrow lends the client of the cluster.
func (c *logCluster) borrow(t *testing.T) pluginlogs.ClientBorrower {
	t.Helper()
	client, err := kubernetes.NewForConfigAndClient(&rest.Config{Host: "https://cluster.invalid", QPS: -1}, &http.Client{Transport: c})
	if err != nil {
		t.Fatal(err)
	}
	return func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *kubernetes.Clientset) error) error {
		ctx, retire := context.WithCancel(ctx)
		defer retire()
		c.mu.Lock()
		c.leased++
		c.retirements = append(c.retirements, retire)
		c.mu.Unlock()
		defer func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.leased--
		}()
		return use(ctx, client)
	}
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
