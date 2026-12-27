package metric

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// nativeClusterAnswers serves the sample Pod in each of the namespaces, the list of all namespaces (namespace "") holding
// every one of them and, before them, a Pod of a namespace that nothing asks about.
func nativeClusterAnswers(namespaces int) func(*http.Request, string) (*http.Response, error) {
	in := func(namespace string) string {
		return strings.ReplaceAll(nativeSample, `"namespace":"one"`, `"namespace":"`+namespace+`"`)
	}
	return func(request *http.Request, namespace string) (*http.Response, error) {
		if namespace != "" {
			return nativeTestResponse(request, nativePage(in(namespace))), nil
		}
		items := []string{in("elsewhere")}
		for index := range namespaces {
			items = append(items, in(fmt.Sprintf("ns-%02d", index)))
		}
		return nativeTestResponse(request, nativePage(strings.Join(items, ","))), nil
	}
}

// nativeStatusCounts counts the statuses of a response's results.
func nativeStatusCounts(response *sdkmetric.ResourceMetricsResponse) map[string]int {
	out := map[string]int{}
	for _, result := range response.Results {
		out[result.Status]++
	}
	return out
}

func nativeClusterProvider(t *testing.T, serve func(*http.Request, string) (*http.Response, error)) (*nativeProvider, *nativeFakeAPI) {
	t.Helper()
	api := newNativeFakeAPI(serve)
	provider := nativeTestProvider(t, api.RoundTrip)
	provider.clusterAbove = nativeClusterAbove
	return provider, api
}

func TestNativeManyNamespacesAreReadInOneList(t *testing.T) {
	provider, api := nativeClusterProvider(t, nativeClusterAnswers(36))
	pc := nativeSelectedPC()
	query := nativeNamespaceQuery(pc, 36)
	// A Pod that the list does not hold: the same name stands in every namespace, and is not taken for it.
	query.Targets = append(query.Targets, nativeTestTarget("gone", "ns-00", "gone"))

	now := time.Now()
	provider.now = func() time.Time { return now }
	ask := func() {
		t.Helper()
		response, err := provider.query(pc, query)
		if err != nil {
			t.Fatal(err)
		}
		if got := nativeStatusCounts(response); got["ok"] != 36 || got["missing"] != 1 || !response.Complete {
			t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
		}
	}
	ask()
	if api.total() != 1 || api.namespaceCalls("") != 1 {
		t.Fatalf("a query over 36 namespaces made %d requests, %d of them of all namespaces; want 1 and 1", api.total(), api.namespaceCalls(""))
	}
	// A list read a moment ago answers the next query; an older one is read again.
	ask()
	now = now.Add(nativeWholeFresh)
	ask()
	if api.total() != 2 {
		t.Fatalf("made %d requests, want the second list once the first had aged", api.total())
	}
}

// nativeAfter holds an answer back for delay, or until the request is given up.
func nativeAfter(request *http.Request, delay time.Duration, answer func() (*http.Response, error)) (*http.Response, error) {
	select {
	case <-time.After(delay):
		return answer()
	case <-request.Context().Done():
		return nil, request.Context().Err()
	}
}

// nativeSlowly serves as nativeClusterAnswers does, the list of all namespaces after whole and a namespace's after each.
func nativeSlowly(namespaces int, whole, each time.Duration) func(*http.Request, string) (*http.Response, error) {
	answers := nativeClusterAnswers(namespaces)
	return func(request *http.Request, namespace string) (*http.Response, error) {
		delay := each
		if namespace == "" {
			delay = whole
		}
		return nativeAfter(request, delay, func() (*http.Response, error) { return answers(request, namespace) })
	}
}

func TestNativeASlowListOfEverythingIsOvertakenByTheNamespaces(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		provider, api := nativeClusterProvider(t, nativeSlowly(12, 20*time.Second, 0))
		pc := nativeSelectedPC()
		for _, want := range []time.Duration{nativeHedgeAfter, 0} {
			start := time.Now()
			response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
			if err != nil {
				t.Fatal(err)
			}
			if got := nativeStatusCounts(response); got["ok"] != 12 || !response.Complete {
				t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
			}
			if took := time.Since(start); took != want {
				t.Fatalf("answered after %v, want %v", took, want)
			}
		}
		// The list lost once: the next query does not ask for it.
		if api.namespaceCalls("") != 1 {
			t.Fatalf("the list of everything was asked %d times, want once", api.namespaceCalls(""))
		}
	})
}

func TestNativeASlowSourceStillAnswersByItsList(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		provider, api := nativeClusterProvider(t, nativeSlowly(20, 10*time.Second, 10*time.Second))
		pc := nativeSelectedPC()
		for poll := range 2 {
			start := time.Now()
			response, err := provider.query(pc, nativeNamespaceQuery(pc, 20))
			if err != nil {
				t.Fatal(err)
			}
			if got := nativeStatusCounts(response); got["ok"] != 20 || time.Since(start) != 10*time.Second {
				t.Fatalf("poll %d: statuses = %v after %v", poll, got, time.Since(start))
			}
			time.Sleep(nativeWholeFresh)
		}
		if api.namespaceCalls("") != 2 {
			t.Fatalf("the list of everything was asked %d times, want each poll", api.namespaceCalls(""))
		}
	})
}

func TestNativeAPagedListPastItsBudgetMarksNoPodTwice(t *testing.T) {
	answers := nativeClusterAnswers(12)
	provider, _ := nativeClusterProvider(t, func(request *http.Request, namespace string) (*http.Response, error) {
		response, err := answers(request, namespace)
		if namespace != "" || err != nil || request.URL.Query().Get("continue") != "" {
			return response, err
		}
		body, err := io.ReadAll(response.Body)
		if err != nil {
			return nil, err
		}
		// The first page holds every Pod and says that there is more: the second is past the budget.
		return nativeTestResponse(request, strings.Replace(string(body), `"metadata":{}`, `"metadata":{"continue":"next"}`, 1)), nil
	})
	provider.clusterObjects = 14
	pc := nativeSelectedPC()

	response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
	if err != nil {
		t.Fatal(err)
	}
	if got := nativeStatusCounts(response); got["ok"] != 12 {
		t.Fatalf("statuses = %v", got)
	}
}

func TestNativeFewNamespacesOfALargeClusterAreReadEachByItself(t *testing.T) {
	provider, api := nativeClusterProvider(t, nativeClusterAnswers(13))
	now := time.Now()
	provider.now = func() time.Time { return now }
	provider.wholeLarge = 100 // The list of this cluster is large.
	pc := nativeSelectedPC()
	ask := func(namespaces int) int {
		t.Helper()
		before := api.namespaceCalls("")
		now = now.Add(nativeWholeFresh)
		response, err := provider.query(pc, nativeNamespaceQuery(pc, namespaces))
		if err != nil {
			t.Fatal(err)
		}
		if got := nativeStatusCounts(response); got["ok"] != namespaces {
			t.Fatalf("statuses = %v", got)
		}
		return api.namespaceCalls("") - before
	}

	if ask(4) != 1 {
		t.Fatal("how large the list is, is not known before it was read")
	}
	if ask(4) != 0 || ask(12) != 0 {
		t.Fatal("up to 12 namespaces of a large cluster are read each by itself")
	}
	if ask(13) != 1 {
		t.Fatal("more than 12 namespaces are read in one list")
	}
	// What was known of its size does not outlast ten minutes.
	now = now.Add(nativeMaxFailureTTL)
	if ask(4) != 1 {
		t.Fatal("the size is found out again")
	}
}

func TestNativeQueriesOfOtherRowsShareTheList(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		provider, api := nativeClusterProvider(t, nativeSlowly(36, time.Second, 0))
		pc := nativeSelectedPC()
		first, second := nativeNamespaceQuery(pc, 36), nativeNamespaceQuery(pc, 36)
		second.Targets = second.Targets[20:]
		var group sync.WaitGroup
		for _, query := range []sdkmetric.ResourceMetricsQuery{first, second} {
			group.Go(func() {
				response, err := provider.query(pc, query)
				if err != nil {
					t.Error(err)
					return
				}
				if got := nativeStatusCounts(response); got["ok"] != len(query.Targets) {
					t.Errorf("statuses = %v", got)
				}
			})
		}
		group.Wait()
		if api.total() != 1 {
			t.Fatalf("2 queries at once made %d requests, want one", api.total())
		}
		time.Sleep(nativeWholeFresh)
	})
}

func TestNativeAListIsAskedCompressedAndItsBudgetCountsItUnpacked(t *testing.T) {
	answers := nativeClusterAnswers(12)
	var asked []string
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		namespace := ""
		if rest, ok := strings.CutPrefix(request.URL.Path, "/apis/metrics.k8s.io/v1beta1/namespaces/"); ok {
			namespace = strings.TrimSuffix(rest, "/pods")
		}
		response, err := answers(request, namespace)
		if err != nil {
			t.Error(err)
			return
		}
		mu.Lock()
		asked = append(asked, request.Header.Get("Accept-Encoding"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		packed := gzip.NewWriter(w)
		defer func() { _ = packed.Close() }()
		_, _ = io.Copy(packed, response.Body)
	}))
	defer server.Close()
	clientset, err := kubernetes.NewForConfig(&rest.Config{Host: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	provider := newNativeProvider()
	t.Cleanup(provider.cache.Stop)
	provider.cache.factory = func(context.Context, *types.Connection) (*kubeauth.KubeClientBundle, error) {
		return &kubeauth.KubeClientBundle{Clientset: clientset}, nil
	}
	pc := nativeSelectedPC()

	response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
	if err != nil {
		t.Fatal(err)
	}
	if got := nativeStatusCounts(response); got["ok"] != 12 {
		t.Fatalf("statuses = %v", got)
	}
	if !slices.Equal(asked, []string{"gzip"}) {
		t.Fatalf("Accept-Encoding = %q, want one list asked compressed", asked)
	}
}

func TestNativeFewNamespacesAreReadEachByItself(t *testing.T) {
	provider, api := nativeClusterProvider(t, nativeClusterAnswers(3))
	pc := nativeSelectedPC()

	response, err := provider.query(pc, nativeNamespaceQuery(pc, 3))
	if err != nil {
		t.Fatal(err)
	}
	if got := nativeStatusCounts(response); got["ok"] != 3 {
		t.Fatalf("statuses = %v", got)
	}
	if api.total() != 3 || api.namespaceCalls("") != 0 {
		t.Fatalf("made %d requests, %d of all namespaces; want 3 and none", api.total(), api.namespaceCalls(""))
	}
}

func TestNativeACallerWhoMayNotListEverythingReadsItsNamespaces(t *testing.T) {
	answers := nativeClusterAnswers(12)
	provider, api := nativeClusterProvider(t, func(request *http.Request, namespace string) (*http.Response, error) {
		if namespace == "" {
			return nativeFailureStatus(request, http.StatusForbidden, "Forbidden"), nil
		}
		return answers(request, namespace)
	})
	pc := nativeSelectedPC()
	for range 3 {
		response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
		if err != nil {
			t.Fatal(err)
		}
		if got := nativeStatusCounts(response); got["ok"] != 12 || !response.Complete {
			t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
		}
	}
	// The refusal is remembered for the connection: the list of everything is asked for once.
	if api.namespaceCalls("") != 1 || api.total() != 37 {
		t.Fatalf("made %d requests, %d of all namespaces; want 37 and 1", api.total(), api.namespaceCalls(""))
	}
}

func TestNativeAFailingServerIsNotAskedOncePerNamespaceInstead(t *testing.T) {
	for _, test := range []struct {
		code   int
		reason string
		status string
	}{
		{http.StatusInternalServerError, "InternalError", "failed"},
		{http.StatusTooManyRequests, "TooManyRequests", "failed"},
		{http.StatusUnauthorized, "Unauthorized", "denied"},
		{http.StatusNotFound, "NotFound", "failed"},
	} {
		t.Run(test.reason, func(t *testing.T) {
			provider, api := nativeClusterProvider(t, nativeRefuses(test.code, test.reason))
			pc := nativeSelectedPC()
			for range 2 {
				response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
				if err != nil {
					t.Fatal(err)
				}
				if got := nativeStatusCounts(response); got[test.status] != 12 || response.Complete {
					t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
				}
			}
			if api.total() != 1 {
				t.Fatalf("made %d requests, want the one that failed, once", api.total())
			}
		})
	}
}

func TestNativeAListTooLargeForOneReadIsReadByNamespace(t *testing.T) {
	answers := nativeClusterAnswers(12)
	provider, api := nativeClusterProvider(t, answers)
	// The list of everything, 13 Pods, is past the budget of one read; each namespace is well within its own.
	provider.clusterObjects = 5
	pc := nativeSelectedPC()
	for range 2 {
		response, err := provider.query(pc, nativeNamespaceQuery(pc, 12))
		if err != nil {
			t.Fatal(err)
		}
		if got := nativeStatusCounts(response); got["ok"] != 12 || !response.Complete {
			t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
		}
	}
	if api.namespaceCalls("") != 1 || api.total() != 25 {
		t.Fatalf("made %d requests, %d of all namespaces; want 25 and 1", api.total(), api.namespaceCalls(""))
	}
}

func TestNativeAFewNamespacesThatOvertookTheListDoNotSpeakForMany(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		provider, api := nativeClusterProvider(t, nativeSlowly(40, 6*time.Second, time.Second))
		pc := nativeSelectedPC()
		ask := func(namespaces int, took time.Duration, lists int) {
			t.Helper()
			start := time.Now()
			response, err := provider.query(pc, nativeNamespaceQuery(pc, namespaces))
			if err != nil {
				t.Fatal(err)
			}
			if got := nativeStatusCounts(response); got["ok"] != namespaces {
				t.Fatalf("%d namespaces: statuses = %v", namespaces, got)
			}
			if got := time.Since(start); got != took || api.namespaceCalls("") != lists {
				t.Fatalf("%d namespaces answered after %v with %d lists of everything, want %v and %d", namespaces, got, api.namespaceCalls(""), took, lists)
			}
			time.Sleep(nativeWholeFresh)
		}
		// Four namespaces, the first of them alone to find that the API answers, are read by 5 s, before the list is.
		ask(4, nativeHedgeAfter+2*time.Second, 1)
		// Forty are no faster than their list, which they still ask.
		ask(40, 6*time.Second, 2)
		// As many as overtook it, or fewer, no longer do.
		ask(4, time.Second, 2)
	})
}
