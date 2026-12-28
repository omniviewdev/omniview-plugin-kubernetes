package metric

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkmetric "github.com/omniviewdev/plugin-sdk/pkg/v1/metric"
)

func readerQuery(targets int) (*types.PluginContext, sdkmetric.ResourceMetricsQuery) {
	pc := &types.PluginContext{Context: context.Background(), Connection: &types.Connection{ID: "selected"}}
	query := sdkmetric.ResourceMetricsQuery{Source: nativeSource(pc), Shape: "current", MetricIDs: []string{nativeCPU}}
	for i := range targets {
		query.Targets = append(query.Targets, nativeTestTarget(fmt.Sprint(i), "one", fmt.Sprintf("pod-%d", i)))
	}
	return pc, query
}

func TestTheReaderReadsANamespaceOnceHoweverManyOfItsPodsAreAsked(t *testing.T) {
	calls := 0
	reader := &Reader{native: nativeTestProvider(t, func(request *http.Request) (*http.Response, error) {
		calls++
		return nativeTestResponse(request, nativePage(nativeSample)), nil
	})}
	pc, query := readerQuery(3 * MaxTargetsOfAFiniteQuery)

	response, err := reader.Query(pc, query)

	if err != nil || len(response.Results) != len(query.Targets) || calls != 1 {
		t.Fatalf("calls=%d err=%v", calls, err)
	}
}

func TestTheReaderSaysThatAnUnservedMetricsAPIIsUnsupported(t *testing.T) {
	for code, want := range map[int]string{http.StatusNotFound: "unsupported", http.StatusServiceUnavailable: "failed"} {
		native := nativeTestProvider(t, func(request *http.Request) (*http.Response, error) {
			response := nativeTestResponse(request, fmt.Sprintf(`{"kind":"Status","apiVersion":"v1","status":"Failure","code":%d}`, code))
			response.StatusCode = code
			return response, nil
		})
		reader := &Reader{native: native}
		pc, query := readerQuery(2)
		// The second read is of what is remembered.
		for range 2 {
			response, err := reader.Query(pc, query)
			if err != nil || response.Results[0].Status != want {
				t.Fatalf("%d: response=%+v err=%v", code, response, err)
			}
		}
		finite, err := native.query(pc, query)
		if err != nil || finite.Results[0].Status != "failed" {
			t.Fatalf("%d: the finite answer changed: response=%+v err=%v", code, finite, err)
		}
	}
}
