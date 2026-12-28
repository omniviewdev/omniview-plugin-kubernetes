package resource

import (
	"context"
	"errors"
	"io"
	"net/url"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/registry"
	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/telemetrytest"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"
)

// The native read spans, driven with a canary in every input the plugin could echo (the object name, the namespace, the provider's error text and the URL of a transport error), declare only what telemetry/registry.yaml declares and carry no canary.
func TestNativeReadSpansConformToTheRegistryAndLeakNoCanary(t *testing.T) {
	reg, err := registry.LoadFile("../../../telemetry/registry.yaml")
	require.NoError(t, err)
	recorder := telemetrytest.NewRecorder()
	t.Cleanup(func() { _ = recorder.Close(context.Background()) })
	previous := otel.GetTracerProvider()
	otel.SetTracerProvider(recorder.TracerProvider())
	t.Cleanup(func() { otel.SetTracerProvider(previous) })

	const nameCanary, namespaceCanary, textCanary, hostCanary = "canary-object-name", "canary-namespace", "canary-provider-text", "canary-host.internal"
	failing := nativeTestClient()
	failing.PrependReactor("get", "widgets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "widgets"}, nameCanary, errors.New(textCanary))
	})
	_, err = NativeGet(context.Background(), nil, failing, nativeTestGVR, true, nativeTestGet(namespaceCanary), nativeTestRepresentation())
	require.Error(t, err)

	unreachable := nativeTestClient()
	unreachable.PrependReactor("get", "widgets", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, &url.Error{Op: "Get", URL: "https://" + hostCanary + ":6443/apis/example/v1/widgets/" + nameCanary, Err: io.EOF}
	})
	_, err = NativeGet(context.Background(), nil, unreachable, nativeTestGVR, true, nativeTestGet(namespaceCanary), nativeTestRepresentation())
	require.Error(t, err)

	listing := nativeTestClient(nativeTestObject(nameCanary, namespaceCanary))
	_, err = NativeEnumerate(context.Background(), nil, listing, nativeTestGVR, true, nativeTestEnumerate(nativeTestOneOf(namespaceCanary)), nativeTestRepresentation())
	require.NoError(t, err)

	spans := recorder.Spans()
	require.Len(t, spans, 3)
	for _, v := range telemetrytest.CheckSpans(spans, reg) {
		t.Error(v)
	}
	telemetrytest.AssertRecorderNoCanary(t, recorder, nameCanary, namespaceCanary, textCanary, hostCanary)
	telemetrytest.AssertGolden(t, telemetrytest.Inventory{Spans: telemetrytest.SpanInventory(spans)}, "testdata/native_read_spans.golden.json")
}
