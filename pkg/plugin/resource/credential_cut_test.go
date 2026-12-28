package resource

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"

	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	pluginutils "github.com/omniview/kubernetes/pkg/utils"
)

var heldGVR = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}

func heldMutation(t *testing.T, operation string) resourcev2.MutationRequest {
	t.Helper()
	request := boundaryMutation(t, operation)
	request.Reference.Address = resourcev2.ResourceAddress{
		Provider: "kubernetes", Authority: "host-authority", Type: "k8s:/configmaps", ID: "a",
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "held"}},
	}
	if operation != "delete" {
		body, err := resourcev2.ValueFromNative(map[string]any{
			"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": "a", "namespace": "held"},
		})
		require.NoError(t, err)
		request.Input = body
	}
	return request
}

// A request that a drop or a bind cuts is not one that the person cancelled: it says that the identity is gone, and a
// write that may have reached the cluster says that its outcome is not known.
func TestARequestThatTheIdentityCutIsNotACancel(t *testing.T) {
	operations := map[string]func(context.Context, kubernetes.Interface, dynamic.Interface) error{
		"list": func(ctx context.Context, typed kubernetes.Interface, _ dynamic.Interface) error {
			_, err := typed.CoreV1().ConfigMaps("held").List(ctx, metav1.ListOptions{})
			return err
		},
	}
	for _, verb := range []string{"create", "update", "delete"} {
		operations[verb] = func(ctx context.Context, _ kubernetes.Interface, client dynamic.Interface) error {
			_, err := NativeMutate(ctx, nil, client, heldGVR, "ConfigMap", true, []string{verb}, heldMutation(t, verb), boundaryRepresentation())
			return err
		}
	}
	for name, run := range operations {
		code := func(read string) string {
			if name == "list" {
				return read
			}
			return "PARTIAL_RESULT"
		}
		t.Run("a credential that is withdrawn/"+name, func(t *testing.T) {
			s := newIdentityServer(t)
			c := newSession(t, s)
			h := mountBroker(t)
			bindLease(t, h, leasedSecret)
			set, err := startClients(t, h, c.provider, c.connection)
			require.NoError(t, err)
			answered := make(chan error, 1)
			go func() { answered <- run(t.Context(), set.Clientset, set.DynamicClient) }()
			await(t, s.held, "the request was not sent")
			require.NoError(t, h.Withdraw(credentials.SlotAccess))

			err = awaitErr(t, answered, "the request did not end")
			assert.NotErrorIs(t, err, context.Canceled)
			assert.Equal(t, code("UNAUTHORIZED"), resourcev2.ErrorCode(err), "%v", err)
		})
		t.Run("the file's identity, when the connection is bound/"+name, func(t *testing.T) {
			s := newIdentityServer(t)
			c := newSession(t, s)
			c.startUnbound(t)
			bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
			require.NoError(t, err)
			client, err := dynamic.NewForConfig(bundle.RestConfig)
			require.NoError(t, err)
			answered := make(chan error, 1)
			go func() { answered <- run(t.Context(), bundle.Clientset, client) }()
			await(t, s.held, "the request was not sent")
			c.startBound(t, leasedSecret)

			err = awaitErr(t, answered, "the request did not end")
			assert.NotErrorIs(t, err, context.Canceled)
			assert.Equal(t, code("UNAVAILABLE"), resourcev2.ErrorCode(err), "%v", err)
		})
	}

	// What the person cancels is still a cancel.
	s := newIdentityServer(t)
	c := newSession(t, s)
	c.startUnbound(t)
	bundle, err := pluginutils.KubeClientsFromContext(&types.PluginContext{Context: t.Context(), Connection: c.connection})
	require.NoError(t, err)
	ctx, cancel := context.WithCancel(t.Context())
	answered := make(chan error, 1)
	go func() { answered <- operations["list"](ctx, bundle.Clientset, nil) }()
	await(t, s.held, "the request was not sent")
	cancel()
	require.ErrorIs(t, awaitErr(t, answered, "the request did not end"), context.Canceled)
}
