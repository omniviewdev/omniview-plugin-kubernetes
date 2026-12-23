package logs

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/omniview/kubernetes/pkg/connid/connidtest"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// kindRig is the container kind over the fake kubelet, on a clock the test moves.
type kindRig struct {
	t       *testing.T
	kubelet *fakeKubelet
	leases  *leases
	clock   *timeutil.FakeClock
	kind    *logKind
	ctx     *types.PluginContext
}

func newKindRig(t *testing.T) *kindRig {
	t.Helper()
	k := newFakeKubelet(t)
	l := newLeases(k)
	clock := timeutil.NewFakeClock()
	return &kindRig{
		t: t, kubelet: k, leases: l, clock: clock,
		kind: &logKind{lend: lend(l.borrow), clock: clock, bound: replayCountBound},
		ctx:  &types.PluginContext{Context: context.Background(), Connection: &types.Connection{ID: "selected"}},
	}
}

// request is what the SDK hands the kind to open the container of a pod of the namespace "ns" on
// behalf of a session on the Deployment "web": a following stream of a source that has a container.
func (r *kindRig) request(pod, container string, mutate ...func(*logsv2.OpenRequest)) logsv2.OpenRequest {
	id := sourceID("ns", pod, container)
	req := logsv2.OpenRequest{
		Ref:    logsv2.SourceRef{ID: id},
		Origin: origin(resourceDeployments, "web"),
		Source: logsv2.LogSource{
			ID: id, Kind: kindContainer, Label: pod + "/" + container,
			Labels: map[string]string{"pod": pod, "container": container}, Instance: containerID(pod, container, 1),
		},
		Follow: true,
	}
	for _, m := range mutate {
		m(&req)
	}
	return req
}

func isFollowing(req *logsv2.OpenRequest) { req.Follow = true }
func finite(req *logsv2.OpenRequest)      { req.Follow = false }
func previous(req *logsv2.OpenRequest)    { req.Previous = true }
func withTailLines(n int64) func(*logsv2.OpenRequest) {
	return func(req *logsv2.OpenRequest) { req.TailLines = n }
}

func since(at time.Time) func(*logsv2.OpenRequest) {
	return func(req *logsv2.OpenRequest) { req.SinceTime = &at }
}

// onPod makes the request one of a session on a Pod.
func onPod(name string) func(*logsv2.OpenRequest) {
	return func(req *logsv2.OpenRequest) { req.Origin = origin(resourcePods, name) }
}

func (r *kindRig) open(req logsv2.OpenRequest) (io.ReadCloser, error) {
	return r.kind.open(r.ctx, req)
}

// readLog opens the stream and reads it to its end, and closes it.
func (r *kindRig) readLog(req logsv2.OpenRequest) string {
	r.t.Helper()
	stream, err := r.open(req)
	require.NoError(r.t, err)
	body, err := io.ReadAll(stream)
	require.NoError(r.t, err)
	require.NoError(r.t, stream.Close())
	return string(body)
}

func (r *kindRig) awaitHeld(n int32) {
	r.t.Helper()
	require.Eventually(r.t, func() bool { return r.leases.held.Load() == n }, mustHappen, time.Millisecond)
}

func TestOpenAsksForTheContainerWithTheOptionsOfTheRequest(t *testing.T) {
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		mutate []func(*logsv2.OpenRequest)
		want   url.Values
	}{
		{"a following stream with no option: no tail, no since, no previous",
			nil, url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}}},
		{"a finite stream", []func(*logsv2.OpenRequest){finite},
			url.Values{"container": {"app"}, "timestamps": {"true"}}},
		{"a tail", []func(*logsv2.OpenRequest){withTailLines(50)},
			url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}, "tailLines": {"50"}}},
		{"no tail is no tail parameter, not a tail of nothing", []func(*logsv2.OpenRequest){withTailLines(0)},
			url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}}},
		{"since a time", []func(*logsv2.OpenRequest){since(at)},
			url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}, "sinceTime": {"2026-12-01T09:00:00Z"}}},
		{"the previous container", []func(*logsv2.OpenRequest){previous},
			url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}, "previous": {"true"}}},
		{"all of them", []func(*logsv2.OpenRequest){finite, previous, withTailLines(7), since(at)},
			url.Values{"container": {"app"}, "timestamps": {"true"}, "previous": {"true"}, "tailLines": {"7"}, "sinceTime": {"2026-12-01T09:00:00Z"}}},
		{"a resume goes on from the line it stopped at, which the stream includes: the second of it",
			[]func(*logsv2.OpenRequest){withTailLines(logsv2.ResumeMaxLines), func(req *logsv2.OpenRequest) {
				stopped := time.Date(2026, 12, 1, 9, 30, 15, 789_000_000, time.UTC)
				req.SinceTime = &stopped
				req.Resume = &logsv2.Resume{After: stopped, SkipAt: 2}
			}},
			url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}, "tailLines": {"1000"}, "sinceTime": {"2026-12-01T09:30:15Z"}}},
		{"a resume starts from where it stopped whatever the session's since says", []func(*logsv2.OpenRequest){since(at), func(req *logsv2.OpenRequest) {
			req.Resume = &logsv2.Resume{After: time.Date(2026, 12, 1, 9, 45, 0, 0, time.UTC)}
		}}, url.Values{"container": {"app"}, "follow": {"true"}, "timestamps": {"true"}, "sinceTime": {"2026-12-01T09:45:00Z"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			c := r.kubelet.container("ns", "web-1", "app")
			c.previous = newFakeLog()
			r.kubelet.writeNumbered(c, "app", 1, 3)

			stream, err := r.open(r.request("web-1", "app", tc.mutate...))
			require.NoError(t, err)
			require.NoError(t, stream.Close())

			reads := r.kubelet.Reads("app")
			require.Len(t, reads, 1, "one request and no other: the pod is not read to name a container")
			assert.Equal(t, tc.want, reads[0].Query)
			assert.Equal(t, "web-1", reads[0].Pod)
		})
	}
}

func TestOpenGivesTheLinesOfTheContainerWithTheirTimestamps(t *testing.T) {
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "line", 1, 3)

	body := r.readLog(r.request("web-1", "app", finite))

	want := ""
	for i := 1; i <= 3; i++ {
		want += fmt.Sprintf("2026-11-22T10:00:00.%03d000000Z line %06d\n", i, i)
	}
	assert.Equal(t, want, body)
	assert.Zero(t, r.leases.held.Load(), "the client is given back when the stream is closed")
}

func TestTheClientIsHeldForAsLongAsTheStreamIsOpen(t *testing.T) {
	for _, how := range []string{"close", "cancel"} {
		t.Run(how, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.container("ns", "web-1", "app")
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			r.ctx = &types.PluginContext{Context: ctx, Connection: &types.Connection{ID: "selected"}}

			stream, err := r.open(r.request("web-1", "app"))
			require.NoError(t, err)

			assert.EqualValues(t, 1, r.leases.held.Load(), "a live stream holds the client")
			if how == "close" {
				require.NoError(t, stream.Close())
				assert.Zero(t, r.leases.held.Load(), "closed: the client is back by the time Close returns")
			} else {
				cancel()
				r.awaitHeld(0)
				_, err := io.ReadAll(stream)
				require.Error(t, err, "a stream whose context ended is over")
			}
			require.NoError(t, stream.Close(), "and closing it again is fine")
		})
	}
}

func TestAReadThatEndsWithTheLogEndsWithEOF(t *testing.T) {
	r := newKindRig(t)
	c := r.kubelet.container("ns", "web-1", "app")
	c.previous = newFakeLog()
	for i := range 2 {
		c.previous.append(fakeLine{at: r.kubelet.stamp(), text: fmt.Sprintf("before the restart %d", i)})
	}

	stream, err := r.open(r.request("web-1", "app", previous))
	require.NoError(t, err)
	body, err := io.ReadAll(stream)

	require.NoError(t, err, "the end of the previous container's log is the end of the stream")
	assert.Contains(t, string(body), "before the restart 1")
	require.NoError(t, stream.Close())
}

func TestOpenRefusesASourceThatIsNotTheResourcesBeforeAnyRequest(t *testing.T) {
	ref := func(resource string) *resourcev2.ResourceReference {
		return &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "host-owned", Type: resource, ID: "web",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
		}}
	}
	for _, tc := range []struct {
		name   string
		mutate func(*logsv2.OpenRequest)
	}{
		{"a source of another namespace than the resource's", func(req *logsv2.OpenRequest) { req.Source.ID = "elsewhere/web-1/app" }},
		{"a source of another pod than the id says", func(req *logsv2.OpenRequest) { req.Source.Labels["pod"] = "web-2" }},
		{"a source of another container than the id says", func(req *logsv2.OpenRequest) { req.Source.Labels["container"] = "side" }},
		{"a source with no pod", func(req *logsv2.OpenRequest) { delete(req.Source.Labels, "pod") }},
		{"a source with no container", func(req *logsv2.OpenRequest) { delete(req.Source.Labels, "container") }},
		{"a source of another pod than a Pod's", func(req *logsv2.OpenRequest) {
			onPod("web-2")(req)
		}},
		{"a route that is not the connection of the call", func(req *logsv2.OpenRequest) { req.Origin.Route = &resourcev2.AccessRoute{Connection: "other"} }},
		{"a reference with no route", func(req *logsv2.OpenRequest) { req.Origin.Reference = ref(resourceDeployments) }},
		{"a reference of another kind of resource", func(req *logsv2.OpenRequest) {
			req.Origin.Reference, req.Origin.Route = ref(resourceStatefulSets), &resourcev2.AccessRoute{Connection: "selected"}
		}},
		{"a resource that has no logs", func(req *logsv2.OpenRequest) { req.Origin.ResourceKey = "k8s:/services" }},
		{"a resource that is not named", func(req *logsv2.OpenRequest) { req.Origin.ResourceData = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 2)
			req := r.request("web-1", "app")
			tc.mutate(&req)

			stream, err := r.open(req)
			_, countErr := r.kind.replayCount(r.ctx, req)

			require.Error(t, err)
			assert.Nil(t, stream)
			assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err))
			assert.Equal(t, resourcev2.ErrorCode(err), resourcev2.ErrorCode(countErr), "the count refuses what the stream refuses")
			assert.Empty(t, r.kubelet.Requests(), "refused before any request")
			assert.Zero(t, r.leases.taken.Load(), "and before a client was borrowed")
		})
	}
}

func TestOpenTakesTheNameAndNamespaceOfAReferenceAndReadsOnlyTheLog(t *testing.T) {
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 2)
	req := r.request("web-1", "app", finite, onPod("web-1"))
	req.Origin = logsv2.SourceOrigin{
		ResourceKey: resourcePods, ResourceID: "web-1",
		Route: &resourcev2.AccessRoute{Connection: "selected"},
		Reference: &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
			Provider: "kubernetes", Authority: "host-owned", Type: resourcePods, ID: "web-1",
			Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
		}},
	}

	assert.Contains(t, r.readLog(req), "app 000002")

	for _, read := range r.kubelet.Requests() {
		assert.Equal(t, "app", read.Container)
	}
}

func TestOpenBorrowsTheClientByTheConnectionIDNotItsContextsName(t *testing.T) {
	// The logs lane builds no client of its own: it borrows the connection's, by the route, and the
	// route names the connection by its ID, which is derived, and never by its kube context.
	connection := connidtest.Connection(t, connidtest.Kubeconfig(t, "prod"), "prod")
	require.NotEqual(t, "prod", connection.ID)
	for _, tc := range []struct {
		name  string
		route *resourcev2.AccessRoute
	}{
		{"no route: the connection of the call", nil},
		{"the route the host gave", &resourcev2.AccessRoute{Connection: connection.ID}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "app", 1, 1)
			r.ctx = &types.PluginContext{Context: context.Background(), Connection: connection}
			req := r.request("web-1", "app", finite)
			req.Origin.Route = tc.route

			r.readLog(req)
			_, err := r.kind.replayCount(r.ctx, req)

			require.NoError(t, err)
			assert.Equal(t, []resourcev2.AccessRoute{{Connection: connection.ID}, {Connection: connection.ID}}, r.leases.Routes())
		})
	}
}

func TestOpenErrorsKeepTheirClassAndNeverCarryTheClusterText(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
	}{
		{http.StatusBadRequest, "UNAVAILABLE"}, // of the current container: see the test of the Bad Requests
		{http.StatusUnauthorized, "UNAUTHORIZED"},
		{http.StatusForbidden, "FORBIDDEN"},
		{http.StatusNotFound, "NOT_FOUND"},
		{http.StatusTooManyRequests, "RESOURCE_LIMIT"},
		{http.StatusInternalServerError, "PROVIDER_ERROR"},
		{http.StatusBadGateway, "UNAVAILABLE"},
		{http.StatusServiceUnavailable, "UNAVAILABLE"},
		{http.StatusGatewayTimeout, "TIMEOUT"},
	} {
		t.Run(http.StatusText(tc.status), func(t *testing.T) {
			sink := captureDefaultLogs(t)
			r := newKindRig(t)
			r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
				fakeStatus(w, tc.status, http.StatusText(tc.status), "secret kube credential diagnostic")
			}

			stream, err := r.open(r.request("web-1", "app"))
			_, countErr := r.kind.replayCount(r.ctx, r.request("web-1", "app"))

			require.Error(t, err)
			assert.Nil(t, stream)
			assert.Equal(t, tc.code, resourcev2.ErrorCode(err))
			assert.Equal(t, tc.code, resourcev2.ErrorCode(countErr), "the count fails with the class the open does")
			assert.NotContains(t, err.Error(), "secret")
			assert.NotContains(t, countErr.Error(), "secret")
			assert.NotContains(t, recordText(sink), "secret")
			assert.Zero(t, r.leases.held.Load())
		})
	}
}

func TestAContainerThatIsNotRunningYetIsNotReady(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(c *fakeContainer)
	}{
		{"waiting to start", func(c *fakeContainer) { c.waiting = "ContainerCreating" }},
		{"waiting for its init containers", func(c *fakeContainer) { c.waiting = "PodInitializing" }},
		{"waiting for its image", func(c *fakeContainer) { c.waiting = "trying and failing to pull image" }},
		{"a container the kubelet has no status for yet", func(c *fakeContainer) {
			c.serve = func(w http.ResponseWriter, _ *http.Request) {
				fakeStatus(w, http.StatusBadRequest, "BadRequest", `container "app" in pod "web-1" is not available`)
			}
		}},
	} {
		for _, req := range []struct {
			name   string
			mutate func(*logsv2.OpenRequest)
		}{{"following", isFollowing}, {"finite", finite}} {
			t.Run(tc.name+", "+req.name, func(t *testing.T) {
				r := newKindRig(t)
				tc.setup(r.kubelet.container("ns", "web-1", "app"))

				stream, err := r.open(r.request("web-1", "app", req.mutate))
				_, countErr := r.kind.replayCount(r.ctx, r.request("web-1", "app", req.mutate))

				assert.Nil(t, stream)
				assert.ErrorIs(t, err, logsv2.ErrSourceNotReady, "the source turns pending: no failure, no slot")
				assert.ErrorIs(t, countErr, logsv2.ErrSourceNotReady, "and the count says the same")
				assert.Zero(t, r.leases.held.Load())
			})
		}
	}
}

func TestARefusedRequestForTheCurrentContainerThatIsNotAContainerWaitingIsTransient(t *testing.T) {
	for _, text := range []string{
		`pod "web-1" cannot be found - no logs available`, // the kubelet that has just restarted has not got its pods yet
		`container side is not valid for pod web-1`,
	} {
		for _, req := range []struct {
			name   string
			mutate func(*logsv2.OpenRequest)
		}{{"following", isFollowing}, {"finite", finite}} {
			t.Run(text+", "+req.name, func(t *testing.T) {
				r := newKindRig(t)
				r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
					fakeStatus(w, http.StatusBadRequest, "BadRequest", text)
				}

				_, err := r.open(r.request("web-1", "app", req.mutate))
				_, countErr := r.kind.replayCount(r.ctx, r.request("web-1", "app", req.mutate))

				for _, got := range []error{err, countErr} {
					require.Error(t, got)
					assert.NotErrorIs(t, got, logsv2.ErrSourceNotReady)
					assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(got), "transient: the source is opened again, and not failed for good")
					var coded *resourcev2.ResourceOperationError
					require.ErrorAs(t, got, &coded)
					assert.Empty(t, coded.Message, "it carries its class and no text")
				}
				assert.Zero(t, r.leases.held.Load())
			})
		}
	}
}

func TestThePreviousContainerOfAContainerThatNeverRestartedEndsTheSource(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*logsv2.OpenRequest)
	}{{"following", isFollowing}, {"finite", finite}} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "now", 1, 3) // no previous instance

			stream, err := r.open(r.request("web-1", "app", tc.mutate, previous))
			_, countErr := r.kind.replayCount(r.ctx, r.request("web-1", "app", tc.mutate, previous))

			assert.Nil(t, stream)
			for _, got := range []error{err, countErr} {
				var ended logsv2.EndedError
				require.ErrorAs(t, got, &ended, "it is not a failure: the source has no stream to give and will have none")
				assert.Equal(t, "No previous instance", ended.Reason)
			}
			assert.Zero(t, r.leases.held.Load())
		})
	}

	// The same container, asked for the container that runs, has its lines.
	r := newKindRig(t)
	r.kubelet.writeNumbered(r.kubelet.container("ns", "web-1", "app"), "now", 1, 3)
	assert.Contains(t, r.readLog(r.request("web-1", "app", finite)), "now 000003")
}

func TestARefusedRequestForThePreviousContainerEndsTheSourceWhateverTheKubeletSays(t *testing.T) {
	for _, text := range []string{
		`previous terminated container "app" in pod "web-1" not found`,
		`container side is not valid for pod web-1`,
		`a sentence of a kubelet that words it otherwise`,
	} {
		t.Run(text, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
				fakeStatus(w, http.StatusBadRequest, "BadRequest", text)
			}

			_, err := r.open(r.request("web-1", "app", previous))
			_, countErr := r.kind.replayCount(r.ctx, r.request("web-1", "app", previous))

			for _, got := range []error{err, countErr} {
				var ended logsv2.EndedError
				require.ErrorAs(t, got, &ended, "a Bad Request for the previous container is that there is none")
				assert.Equal(t, "No previous instance", ended.Reason)
			}
			assert.Zero(t, r.leases.held.Load())
		})
	}
}

func TestAReadThatFailsKeepsItsClass(t *testing.T) {
	r := newKindRig(t)
	r.kubelet.container("ns", "web-1", "app").serve = func(w http.ResponseWriter, _ *http.Request) {
		// The connection is dropped when fewer bytes than declared are written.
		w.Header().Set("Content-Length", "1000")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "2026-11-03T00:00:01Z partial secret line\n")
	}

	stream, err := r.open(r.request("web-1", "app", finite))
	require.NoError(t, err)
	_, err = io.ReadAll(stream)

	require.Error(t, err)
	assert.Equal(t, "UNAVAILABLE", resourcev2.ErrorCode(err), "a body cut short is a transport failure, not INTERNAL")
	assert.NotContains(t, err.Error(), "secret")
	r.awaitHeld(0)
}
