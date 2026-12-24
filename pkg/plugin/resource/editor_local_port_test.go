package resource

import (
	"context"
	"net"
	"os"
	"strconv"
	"syscall"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"
)

func forwardBinding(token string) nativeType {
	return nativeType{
		Descriptor: resourcev2.ResourceType{Type: token},
		API:        metav1.APIResource{Kind: "Pod", Namespaced: true, Verbs: []string{"get", "list"}},
		GVR:        schema.GroupVersionResource{Version: "v1", Resource: "pods"},
	}
}

func askLocalPort(t *testing.T, token string, input any) (resourcev2.Value, error) {
	t.Helper()
	uid := "uid-1"
	client, _ := typed()
	return editorAction(context.Background(), &clients.ClientSet{KubeClient: client.KubeClient}, forwardBinding(token), resourcev2.ActionRequest{
		Route: resourcev2.AccessRoute{Connection: "route"},
		Reference: resourcev2.ResourceReference{
			Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: token, ID: "app", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "shop"}}},
			Incarnation: &uid,
		},
		Action: "kubernetes.local-port.v1",
		Input:  editorTestValue(t, input),
	})
}

func TestLocalPortIsDeclaredHiddenForEveryForwardedType(t *testing.T) {
	for _, token := range []string{"k8s:/pods", "k8s:/services", "k8s:apps/deployments", "k8s:apps/replicasets", "k8s:apps/statefulsets", "k8s:apps/daemonsets", "k8s:batch/jobs"} {
		var found *sdkaction.Descriptor
		for _, descriptor := range editorActionDescriptors(forwardBinding(token)) {
			if descriptor.ID == "kubernetes.local-port.v1" {
				found = &descriptor
			}
		}
		require.NotNil(t, found, token)
		assert.True(t, found.Hidden, token)
		assert.Equal(t, sdkaction.EffectRead, found.Effect, token)
	}
	for _, descriptor := range editorActionDescriptors(forwardBinding("k8s:/configmaps")) {
		assert.NotEqual(t, "kubernetes.local-port.v1", descriptor.ID, "a ConfigMap is not forwarded")
	}
}

func TestLocalPortSaysWhetherThisComputerCanListen(t *testing.T) {
	var config net.ListenConfig
	listener, err := config.Listen(context.Background(), "tcp4", "127.0.0.1:0")
	require.NoError(t, err)
	_, text, err := net.SplitHostPort(listener.Addr().String())
	require.NoError(t, err)
	port, err := strconv.Atoi(text)
	require.NoError(t, err)

	answer, err := askLocalPort(t, "k8s:/pods", map[string]any{"port": port})
	require.NoError(t, err)
	assert.Equal(t, "taken", answer.Map["state"].String)

	require.NoError(t, listener.Close())
	answer, err = askLocalPort(t, "k8s:/pods", map[string]any{"port": port})
	require.NoError(t, err)
	assert.Equal(t, "free", answer.Map["state"].String)
}

func TestLocalPortRefusesWhatIsNoPort(t *testing.T) {
	for _, input := range []any{map[string]any{}, map[string]any{"port": 0}, map[string]any{"port": 65536}, map[string]any{"port": "80"}, map[string]any{"port": 1.5}} {
		_, err := askLocalPort(t, "k8s:/pods", input)
		assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%v", input)
	}
}

func TestLocalPortStateTellsAPrivilegedPortFromATakenOne(t *testing.T) {
	refused := func(errno syscall.Errno) func(string, string) error {
		return func(network, address string) error {
			return &net.OpError{Op: "listen", Net: network, Err: os.NewSyscallError("bind", errno)}
		}
	}
	nobody := func(int32) bool { return false }
	assert.Equal(t, "denied", localPortState(80, nobody, refused(syscall.EACCES)))
	assert.Equal(t, "taken", localPortState(8080, nobody, refused(syscall.EADDRINUSE)))
	// A computer without one of the two loopback families is not one whose port is taken.
	assert.Equal(t, "free", localPortState(8080, nobody, refused(syscall.EADDRNOTAVAIL)))
	// The same on Windows, whose numbers are its own, and for a computer that lacks one family only.
	assert.Equal(t, "free", localPortState(8080, nobody, refused(syscall.Errno(10049))))
	assert.Equal(t, "free", localPortState(8080, nobody, refused(syscall.Errno(10047))))
	assert.Equal(t, "taken", localPortState(8080, nobody, func(network, address string) error {
		if network == "tcp4" {
			return refused(syscall.EAFNOSUPPORT)(network, address)
		}
		return refused(syscall.EADDRINUSE)(network, address)
	}))
	// Something answers there, which is the check the host's own start makes: a listener of every address does not stop a bind of one on macOS.
	assert.Equal(t, "taken", localPortState(8080, func(int32) bool { return true }, func(string, string) error { return nil }))
}

func TestDebugAccessAsksForTheTwoRightsADebugShellNeeds(t *testing.T) {
	for name, refuse := range map[string]string{"all": "", "no debug container": "ephemeralcontainers", "no shell": "exec"} {
		client, api := typed()
		var asked []authorizationv1.ResourceAttributes
		api.PrependReactor("create", "selfsubjectaccessreviews", func(action clienttesting.Action) (bool, runtime.Object, error) {
			attributes := *action.(clienttesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview).Spec.ResourceAttributes
			asked = append(asked, attributes)
			return true, &authorizationv1.SelfSubjectAccessReview{Status: authorizationv1.SubjectAccessReviewStatus{Allowed: attributes.Subresource != refuse}}, nil
		})
		uid := "uid-1"
		answer, err := editorAction(context.Background(), client, forwardBinding("k8s:/pods"), resourcev2.ActionRequest{
			Route: resourcev2.AccessRoute{Connection: "route"},
			Reference: resourcev2.ResourceReference{
				Address:     resourcev2.ResourceAddress{Provider: "kubernetes", Authority: "authority", Type: "k8s:/pods", ID: "app", Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "shop"}}},
				Incarnation: &uid,
			},
			Action: "kubernetes.debug-access.v1",
			Input:  editorTestValue(t, map[string]any{}),
		})
		require.NoError(t, err, name)
		assert.Equal(t, refuse != "ephemeralcontainers", answer.Map["add"].Bool, name)
		assert.Equal(t, refuse != "exec", answer.Map["shell"].Bool, name)
		assert.ElementsMatch(t, []authorizationv1.ResourceAttributes{
			{Namespace: "shop", Verb: "update", Version: "v1", Resource: "pods", Subresource: "ephemeralcontainers", Name: "app"},
			{Namespace: "shop", Verb: "create", Version: "v1", Resource: "pods", Subresource: "exec", Name: "app"},
		}, asked, name)
	}
}
