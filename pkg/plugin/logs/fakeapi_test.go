package logs

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	clienttesting "k8s.io/client-go/testing"

	logging "github.com/omniviewdev/plugin-sdk/log"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
)

// mustHappen bounds the wait for something that has to happen. It only bounds a failure: what a
// test asserts never depends on how long a wait took, because the clocks of the tests are fakes.
const mustHappen = 10 * time.Second

// request is a list or a watch the engine made.
type request struct {
	resource string // "pods", "replicasets", or a workload's
	labels   string
	fields   string
	version  string // the resourceVersion of a watch
}

// fakeAPI is the cluster side of the engine's tests: a fake clientset whose lists of pods and of
// ReplicaSets, and whose watches, the test controls. A list answers with the objects the test set
// and a resource version that names it ("p1", "p2", ...); a watch hands the test a watcher to
// push events through, or fails, as the test says. Everything else (a Get of a workload) is the
// clientset's own, over the objects the test made it with.
type fakeAPI struct {
	t     *testing.T
	kube  *fake.Clientset
	clock *timeutil.FakeClock

	mu       sync.Mutex
	pods     []corev1.Pod
	sets     []appsv1.ReplicaSet
	versions map[string]int
	blank    map[string]int // the lists to come that say no version
	getErr   map[string]error
	listErr  map[string]error
	watchErr map[string]error
	lists    []request
	watches  []request
	watchers map[string]chan *watch.RaceFreeFakeWatcher
	// podGate holds every GET of a pod until it is closed. stale is what the next staleGets of them answer: a status that the kubelet has not posted yet.
	podGate   chan struct{}
	stale     *corev1.Pod
	staleGets int
	// attempts has one entry for each time the engine tried to start a watch, failed or not.
	attempts chan string
}

func newFakeAPI(t *testing.T, objects ...runtime.Object) *fakeAPI {
	t.Helper()
	api := &fakeAPI{
		t: t, kube: fake.NewSimpleClientset(objects...), clock: timeutil.NewFakeClock(),
		versions: map[string]int{}, blank: map[string]int{}, getErr: map[string]error{}, listErr: map[string]error{}, watchErr: map[string]error{},
		watchers: map[string]chan *watch.RaceFreeFakeWatcher{
			"pods": make(chan *watch.RaceFreeFakeWatcher, 64), "replicasets": make(chan *watch.RaceFreeFakeWatcher, 64),
		},
		attempts: make(chan string, 256),
	}
	for _, resource := range []string{"pods", "replicasets"} {
		api.kube.PrependReactor("list", resource, func(action clienttesting.Action) (bool, runtime.Object, error) {
			api.mu.Lock()
			defer api.mu.Unlock()
			restrictions := action.(clienttesting.ListAction).GetListRestrictions()
			api.lists = append(api.lists, request{resource: resource, labels: restrictions.Labels.String(), fields: restrictions.Fields.String()})
			if err := api.listErr[resource]; err != nil {
				return true, nil, err
			}
			api.versions[resource]++
			meta := metav1.ListMeta{ResourceVersion: fmt.Sprintf("%c%d", resource[0], api.versions[resource])}
			if api.blank[resource] > 0 {
				api.blank[resource]--
				meta = metav1.ListMeta{}
			}
			if resource == "pods" {
				return true, &corev1.PodList{ListMeta: meta, Items: slices.Clone(api.pods)}, nil
			}
			return true, &appsv1.ReplicaSetList{ListMeta: meta, Items: slices.Clone(api.sets)}, nil
		})
		api.kube.PrependWatchReactor(resource, func(action clienttesting.Action) (bool, watch.Interface, error) {
			api.mu.Lock()
			defer api.mu.Unlock()
			restrictions := action.(clienttesting.WatchAction).GetWatchRestrictions()
			api.watches = append(api.watches, request{
				resource: resource, labels: restrictions.Labels.String(), fields: restrictions.Fields.String(), version: restrictions.ResourceVersion,
			})
			api.attempts <- resource
			if err := api.watchErr[resource]; err != nil {
				return true, nil, err
			}
			w := watch.NewRaceFreeFake()
			api.watchers[resource] <- w
			return true, w, nil
		})
	}
	// A GET of a pod answers what the API server holds (setPods), whatever its watch has told so far.
	api.kube.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		api.mu.Lock()
		gate := api.podGate
		api.mu.Unlock()
		if gate != nil {
			<-gate
		}
		api.mu.Lock()
		defer api.mu.Unlock()
		if err := api.getErr["pods"]; err != nil {
			return true, nil, err
		}
		if api.stale != nil && api.staleGets > 0 {
			api.staleGets--
			return true, api.stale.DeepCopy(), nil
		}
		name := action.(clienttesting.GetAction).GetName()
		i := slices.IndexFunc(api.pods, func(pod corev1.Pod) bool { return pod.Name == name })
		if i < 0 {
			return false, nil, nil
		}
		return true, api.pods[i].DeepCopy(), nil
	})
	for _, resource := range []string{"deployments", "statefulsets", "daemonsets", "replicasets", "jobs"} {
		api.kube.PrependReactor("get", resource, func(clienttesting.Action) (bool, runtime.Object, error) {
			api.mu.Lock()
			defer api.mu.Unlock()
			return api.getErr[resource] != nil, nil, api.getErr[resource]
		})
	}
	for _, resource := range []string{"deployments", "statefulsets"} {
		api.kube.PrependReactor("list", resource, func(action clienttesting.Action) (bool, runtime.Object, error) {
			api.mu.Lock()
			defer api.mu.Unlock()
			restrictions := action.(clienttesting.ListAction).GetListRestrictions()
			api.lists = append(api.lists, request{resource: resource, labels: restrictions.Labels.String(), fields: restrictions.Fields.String()})
			return api.listErr[resource] != nil, nil, api.listErr[resource]
		})
	}
	return api
}

func (a *fakeAPI) setPods(pods ...*corev1.Pod) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pods = nil
	for _, pod := range pods {
		a.pods = append(a.pods, *pod)
	}
}

func (a *fakeAPI) setReplicaSets(sets ...*appsv1.ReplicaSet) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.sets = nil
	for _, rs := range sets {
		a.sets = append(a.sets, *rs)
	}
}

// failGet makes the reads of a workload of the resource fail with err until it is nil.
func (a *fakeAPI) failGet(resource string, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.getErr[resource] = err
}

// forbidden is what an API server answers a request that the user's role does not allow.
func forbidden() error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Status: metav1.StatusFailure, Code: 403, Reason: metav1.StatusReasonForbidden, Message: "secret-forbidden-text",
	}}
}

// failList makes the lists of a resource fail with err until it is nil.
func (a *fakeAPI) failList(resource string, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.listErr[resource] = err
}

// failWatch makes the watches of a resource fail with err until it is nil.
func (a *fakeAPI) failWatch(resource string, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.watchErr[resource] = err
}

// watcher is the next watch the engine started on the resource.
func (a *fakeAPI) watcher(resource string) *fakeWatch {
	a.t.Helper()
	select {
	case w := <-a.watchers[resource]:
		return &fakeWatch{RaceFreeFakeWatcher: w, api: a}
	case <-time.After(mustHappen):
		a.t.Fatalf("the engine started no watch of %s", resource)
		return nil
	}
}

// fakeWatch tells a watcher of a change. A pod that it tells of is what the API server holds from then on, as a real one stores a change before it tells it.
type fakeWatch struct {
	*watch.RaceFreeFakeWatcher
	api *fakeAPI
}

func (w *fakeWatch) Add(obj runtime.Object) { w.api.holds(obj, false); w.RaceFreeFakeWatcher.Add(obj) }
func (w *fakeWatch) Modify(obj runtime.Object) {
	w.api.holds(obj, false)
	w.RaceFreeFakeWatcher.Modify(obj)
}
func (w *fakeWatch) Delete(obj runtime.Object) {
	w.api.holds(obj, true)
	w.RaceFreeFakeWatcher.Delete(obj)
}

func (a *fakeAPI) holds(obj runtime.Object, gone bool) {
	pod, isPod := obj.(*corev1.Pod)
	if !isPod {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pods = slices.DeleteFunc(slices.Clone(a.pods), func(held corev1.Pod) bool { return held.Name == pod.Name })
	if !gone {
		a.pods = append(a.pods, *pod.DeepCopy())
	}
}

// attempt waits for the engine to try to start a watch.
func (a *fakeAPI) attempt() string {
	a.t.Helper()
	select {
	case resource := <-a.attempts:
		return resource
	case <-time.After(mustHappen):
		a.t.Fatal("the engine did not try to start a watch")
		return ""
	}
}

func (a *fakeAPI) listed(resource string) []request {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []request
	for _, r := range a.lists {
		if r.resource == resource {
			out = append(out, r)
		}
	}
	return out
}

func (a *fakeAPI) watched(resource string) []request {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []request
	for _, r := range a.watches {
		if r.resource == resource {
			out = append(out, r)
		}
	}
	return out
}

// calls is the verb and resource of every call the clientset got, in order: "list pods".
func (a *fakeAPI) calls() []string {
	var out []string
	for _, action := range a.kube.Actions() {
		out = append(out, action.GetVerb()+" "+action.GetResource().Resource)
	}
	return out
}

// engine is the engine of the tests: it reads the fake, and waits out its backoffs on the clock
// of the test, with no jitter, so that a test knows how long a backoff is.
func (a *fakeAPI) engine() *engine {
	return &engine{log: logging.NewNop(), clock: a.clock, jitter: noJitter}
}

// noJitter leaves a delay as it is.
func noJitter(d time.Duration) time.Duration { return d }

// blankVersions makes the next n lists of the resource say no resource version.
func (a *fakeAPI) blankVersions(resource string, n int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.blank[resource] = n
}

// started is an engine that lists a subject and follows it.
type started struct {
	*following
	out    <-chan siglogs.SourceEvent
	cancel context.CancelFunc
	done   chan struct{}
}

// start lists the subject and starts following it. The test ends the following when it ends.
func (a *fakeAPI) start(s subject) *started { return a.startWith(a.engine(), s) }

// startWith is start with an engine of the test's own, one that logs to somewhere the test reads.
func (a *fakeAPI) startWith(e *engine, s subject) *started {
	a.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	following, err := e.open(ctx, a.kube, s)
	if err != nil {
		cancel()
		require.NoError(a.t, err)
	}
	events := make(chan siglogs.SourceEvent, 16)
	run := &started{following: following, out: events, cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(run.done)
		following.run(ctx, events)
	}()
	a.t.Cleanup(func() { run.stop(a.t) })
	return run
}

// stop ends the following and waits for it to be over.
func (s *started) stop(t *testing.T) {
	t.Helper()
	s.cancel()
	select {
	case <-s.done:
	case <-time.After(mustHappen):
		t.Fatal("the following did not end when its context did")
	}
}

// next is the next event of the following.
func (s *started) next(t *testing.T) siglogs.SourceEvent {
	t.Helper()
	select {
	case event, open := <-s.out:
		require.True(t, open, "the events were closed")
		return event
	case <-time.After(mustHappen):
		t.Fatal("no event came")
		return siglogs.SourceEvent{}
	}
}

// nextSaid is next, as said describes it.
func (s *started) nextSaid(t *testing.T) string {
	t.Helper()
	return said([]siglogs.SourceEvent{s.next(t)})[0]
}

// waitTimer waits until the engine waits out a backoff.
func (a *fakeAPI) waitTimer() {
	a.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), mustHappen)
	defer cancel()
	require.NoError(a.t, a.clock.WaitForTimers(ctx, 1), "the engine does not wait out a backoff")
}

// elapse moves the clock by d less a millisecond, shows that the engine still waits, and moves it
// by the millisecond.
func (a *fakeAPI) elapse(d time.Duration) {
	a.t.Helper()
	a.clock.Advance(d - time.Millisecond)
	require.Equal(a.t, 1, a.clock.PendingTimers(), "the backoff is over before %v", d)
	a.clock.Advance(time.Millisecond)
}

// waitBackoff waits for the engine to wait out a backoff and lets it elapse, which has to take d.
func (a *fakeAPI) waitBackoff(d time.Duration) {
	a.t.Helper()
	a.waitTimer()
	a.elapse(d)
}

// noAttempt shows that the engine has not tried to start a watch since the last attempt was taken.
// The engine has to be waiting out a backoff, which it only does once it has done what came before.
func (a *fakeAPI) noAttempt() {
	a.t.Helper()
	select {
	case resource := <-a.attempts:
		a.t.Fatalf("the engine tried to start a watch of %s", resource)
	default:
	}
}

// testStatefulSet is a StatefulSet of the namespace "ns" that selects pods by these labels.
func testStatefulSet(name string, selector map[string]string) *appsv1.StatefulSet {
	return &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uidOf("StatefulSet", name)},
		Spec:       appsv1.StatefulSetSpec{Selector: &metav1.LabelSelector{MatchLabels: selector}},
	}
}

func testDeployment(name string, selector map[string]string) *appsv1.Deployment {
	return &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uidOf("Deployment", name)},
		Spec:       appsv1.DeploymentSpec{Selector: &metav1.LabelSelector{MatchLabels: selector}},
	}
}

func testDaemonSet(name string, selector map[string]string) *appsv1.DaemonSet {
	return &appsv1.DaemonSet{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uidOf("DaemonSet", name)},
		Spec:       appsv1.DaemonSetSpec{Selector: &metav1.LabelSelector{MatchLabels: selector}},
	}
}

func testReplicaSetOf(name string, selector map[string]string) *appsv1.ReplicaSet {
	return &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uidOf("ReplicaSet", name)},
		Spec:       appsv1.ReplicaSetSpec{Selector: &metav1.LabelSelector{MatchLabels: selector}},
	}
}

func testJob(name string, selector map[string]string) *batchv1.Job {
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns", UID: uidOf("Job", name)},
		Spec:       batchv1.JobSpec{Selector: &metav1.LabelSelector{MatchLabels: selector}},
	}
}
