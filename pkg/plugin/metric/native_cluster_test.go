package metric

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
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

	for range 2 {
		response, err := provider.query(pc, query)
		if err != nil {
			t.Fatal(err)
		}
		if got := nativeStatusCounts(response); got["ok"] != 36 || got["missing"] != 1 || !response.Complete {
			t.Fatalf("statuses = %v, complete = %v", got, response.Complete)
		}
	}
	if api.total() != 2 || api.namespaceCalls("") != 2 {
		t.Fatalf("2 queries over 36 namespaces made %d requests, %d of them of all namespaces; want 2 and 2", api.total(), api.namespaceCalls(""))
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
