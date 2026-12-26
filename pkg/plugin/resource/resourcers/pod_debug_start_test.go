package resourcers

import (
	"errors"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/debugwait"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
)

func startDebug(t *testing.T, client *fake.Clientset, uid string, params map[string]any) (resource.Value, error) {
	t.Helper()
	return startDebugAs(t, client, "debug-start", uid, params)
}

func startDebugAs(t *testing.T, client *fake.Clientset, action, uid string, params map[string]any) (resource.Value, error) {
	t.Helper()
	input := debugInput()
	input.Params = params
	request := debugActionRequest(t, input)
	request.Action = action
	if uid != "" {
		request.Reference.Incarnation = &uid
	}
	return NewPodResourcer(zap.NewNop().Sugar()).ExecuteAction(t.Context(), &clients.ClientSet{KubeClient: client}, request)
}

func startParams() map[string]any {
	return map[string]any{"name": "debugger-1a2b", "image": "busybox:1.37.0", "targetContainerName": "app"}
}

func TestPodDebugStartAsksForNothingThePageKnows(t *testing.T) {
	actions, err := NewPodResourcer(zap.NewNop().Sugar()).GetActions(t.Context(), nil)
	require.NoError(t, err)
	require.NoError(t, sdkaction.ValidateCatalog(actions))
	found := map[string]sdkaction.Descriptor{}
	for _, action := range actions {
		found[action.ID] = action
	}
	start, ok := found["debug-start"]
	require.True(t, ok)
	assert.True(t, start.Hidden, "the page draws the form")
	// The host asks before either: a plain yes or no for a restricted container. A destructive action makes the person type the Pod's name, which Root keeps.
	assert.Equal(t, sdkaction.EffectWrite, start.Effect)
	require.NotNil(t, start.Confirmation)
	assert.Contains(t, start.Confirmation.Title, "{name}")
	assert.Contains(t, start.Confirmation.Message, "until the Pod ends")
	require.NotNil(t, start.ParamsSchema)
	assert.ElementsMatch(t, []string{"name", "image", "targetContainerName"}, start.ParamsSchema.Required)
	assert.Len(t, start.ParamsSchema.Properties, 3, "the access is the action, so that its question can say it")
	assert.Contains(t, start.Confirmation.Message, "Access: Restricted.")
	rooted, ok := found["debug-start-root"]
	require.True(t, ok)
	assert.True(t, rooted.Hidden)
	assert.Equal(t, sdkaction.EffectDestructive, rooted.Effect)
	assert.Contains(t, rooted.Confirmation.Title, "root")
	assert.Contains(t, rooted.Confirmation.Message, "Access: Root: full control of the target's files, processes and secrets, and of every container that shares its processes")
	assert.Contains(t, rooted.Confirmation.Message, "until the Pod ends")
	// The host's window cuts a longer message and says so (`MESSAGE_LIMIT`).
	for _, question := range []string{start.Confirmation.Message, rooted.Confirmation.Message} {
		assert.LessOrEqual(t, len([]rune(question)), 300, question)
	}
	assert.True(t, found["debug-create"].Hidden, "the form that asks for the Pod's UID is in no menu")
}

func TestPodDebugStartAddsARestrictedContainerToTheObjectTheReferenceNames(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	_, err := startDebug(t, client, "original-uid", startParams())
	require.NoError(t, err)
	pod, err := client.CoreV1().Pods("debug-test").Get(t.Context(), "app", metav1.GetOptions{})
	require.NoError(t, err)
	require.Len(t, pod.Spec.EphemeralContainers, 2)
	added := pod.Spec.EphemeralContainers[1]
	assert.Equal(t, "debugger-1a2b", added.Name)
	assert.Equal(t, "busybox:1.37.0", added.Image)
	assert.Equal(t, "app", added.TargetContainerName)
	assert.Equal(t, []string{"sh"}, added.Command)
	assert.True(t, added.Stdin)
	assert.True(t, added.TTY)
	require.NotNil(t, added.SecurityContext.RunAsNonRoot)
	assert.True(t, *added.SecurityContext.RunAsNonRoot)
}

func TestPodDebugStartSaysWhyInItsOwnCodesAndTellsTheShellThatWaits(t *testing.T) {
	pods := schema.GroupResource{Resource: "pods"}
	for _, test := range []struct {
		name  string
		uid   string
		fail  error
		code  string
		words string
	}{
		{"a webhook refuses", "original-uid", &apierrors.StatusError{ErrStatus: metav1.Status{Code: 403, Reason: metav1.StatusReasonForbidden, Message: `admission webhook "no-debug.example.com" denied the request: secret server text`}}, "INVALID_INPUT", `Admission webhook "no-debug.example.com" denied the request.`},
		{"a policy refuses", "original-uid", &apierrors.StatusError{ErrStatus: metav1.Status{Code: 422, Reason: metav1.StatusReasonInvalid, Message: `pods "app" is forbidden: ValidatingAdmissionPolicy 'no-debug' with binding 'b' denied request: secret server text`}}, "INVALID_INPUT", `Admission policy "no-debug" denied the request.`},
		{"a rule refuses", "original-uid", apierrors.NewForbidden(pods, "app", errors.New("secret server text")), "INVALID_INPUT", "The cluster refused this request."},
		{"no right", "original-uid", apierrors.NewForbidden(pods, "app", errors.New(`User "u" cannot update resource "pods/ephemeralcontainers"`)), "FORBIDDEN", "You may not add a debug container to this Pod"},
		{"replaced", "gone-uid", nil, "CONFLICT", "The Pod was replaced"},
		{"gone", "original-uid", apierrors.NewNotFound(pods, "app"), "NOT_FOUND", "The Pod no longer exists"},
		{"refused", "original-uid", apierrors.NewInvalid(schema.GroupKind{Kind: "Pod"}, "app", nil), "INVALID_REQUEST", "The cluster refused the debug container"},
		{"unknown outcome", "original-uid", errors.New("connection reset"), "PROVIDER_ERROR", "may not have been added"},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := fake.NewSimpleClientset(debugPodFixture())
			client.PrependReactor("update", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
				if action.GetSubresource() != "ephemeralcontainers" || test.fail == nil {
					return false, nil, nil
				}
				return true, nil, test.fail
			})
			refused, release := debugwait.Expect(debugwait.Key{Connection: "test-connection", Namespace: "debug-test", Pod: "app", Container: "debugger-1a2b"})
			defer release()
			_, err := startDebug(t, client, test.uid, startParams())
			require.Error(t, err)
			assert.Equal(t, test.code, resource.ErrorCode(err))
			var failure *resource.ResourceOperationError
			require.ErrorAs(t, err, &failure)
			assert.Contains(t, failure.Message, test.words)
			assert.NotContains(t, failure.Message, "secret server text")
			select {
			case words := <-refused:
				assert.Equal(t, failure.Message, words)
			default:
				t.Fatal("the waiting shell was not told")
			}
		})
	}
}

func TestPodDebugStartNeedsTheIncarnationAndOnlyItsThreeInputs(t *testing.T) {
	for name, call := range map[string]struct {
		uid    string
		params map[string]any
	}{
		"no incarnation": {"", startParams()},
		"a profile":      {"original-uid", map[string]any{"name": "debugger-1a2b", "image": "busybox", "targetContainerName": "app", "profile": "sysadmin"}},
		"a podUID":       {"original-uid", map[string]any{"name": "debugger-1a2b", "image": "busybox", "targetContainerName": "app", "podUID": "original-uid"}},
	} {
		client := fake.NewSimpleClientset(debugPodFixture())
		_, err := startDebug(t, client, call.uid, call.params)
		assert.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), name)
		assert.Equal(t, 0, debugMutationCount(t, client), name)
	}
}

func TestPodDebugRefusesAnImageThatIsNoReferenceBeforeAnythingIsAdded(t *testing.T) {
	for _, image := range []string{"team/UPPER", "busybox:", "a//b", "busybox:tag:tag", "http://registry/x", "x\x1b[31m", "busybox@sha256:short", strings.Repeat("a/", 300) + "b"} {
		client := fake.NewSimpleClientset(debugPodFixture())
		params := startParams()
		params["image"] = image
		_, err := startDebug(t, client, "original-uid", params)
		assert.Equal(t, "INVALID_REQUEST", resource.ErrorCode(err), "%q", image)
		assert.Equal(t, 0, debugMutationCount(t, client), "%q", image)
	}
	for _, image := range []string{"busybox", "busybox:1.37.0", "nicolaka/netshoot:v0.14", "registry.local:5000/team/tools@sha256:" + strings.Repeat("a", 64)} {
		client := fake.NewSimpleClientset(debugPodFixture())
		params := startParams()
		params["image"] = image
		_, err := startDebug(t, client, "original-uid", params)
		assert.NoError(t, err, image)
	}
}

func TestPodDebugRootAccessReadsTheTargetAndIsNotPrivileged(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	_, err := startDebugAs(t, client, "debug-start-root", "original-uid", startParams())
	require.NoError(t, err)
	pod, err := client.CoreV1().Pods("debug-test").Get(t.Context(), "app", metav1.GetOptions{})
	require.NoError(t, err)
	context := pod.Spec.EphemeralContainers[1].SecurityContext
	require.NotNil(t, context.RunAsUser)
	assert.Equal(t, int64(0), *context.RunAsUser)
	require.NotNil(t, context.RunAsNonRoot, "a Pod that asks for non-root would refuse the container")
	assert.False(t, *context.RunAsNonRoot)
	assert.Nil(t, context.Privileged)
	assert.Equal(t, []corev1.Capability{"SYS_PTRACE", "NET_RAW"}, context.Capabilities.Add)
	assert.Empty(t, context.Capabilities.Drop)
}

func TestPodDebugSaysThatPodSecurityRefusedRoot(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	client.PrependReactor("update", "pods", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New(`violates PodSecurity "baseline:latest": non-default capabilities (secret detail)`))
	})
	_, err := startDebugAs(t, client, "debug-start-root", "original-uid", startParams())
	assert.Equal(t, "UNSUPPORTED", resource.ErrorCode(err))
	var failure *resource.ResourceOperationError
	require.ErrorAs(t, err, &failure)
	assert.Equal(t, `This namespace enforces the "baseline" Pod Security standard, which does not allow root access. Choose Restricted.`, failure.Message)
}

func TestPodDebugRootIsRefusedOnAPodThatSharesTheNode(t *testing.T) {
	for words, share := range map[string]func(*corev1.PodSpec){
		"This Pod shares the node's processes: root here would be root on the node.":    func(spec *corev1.PodSpec) { spec.HostPID = true },
		"This Pod uses the node's network: root here could capture the node's traffic.": func(spec *corev1.PodSpec) { spec.HostNetwork = true },
	} {
		pod := debugPodFixture()
		share(&pod.Spec)
		client := fake.NewSimpleClientset(pod)
		_, err := startDebugAs(t, client, "debug-start-root", "original-uid", startParams())
		var failure *resource.ResourceOperationError
		require.ErrorAs(t, err, &failure, words)
		assert.Equal(t, words, failure.Message)
		assert.Equal(t, 0, debugMutationCount(t, client), words)
		_, err = startDebug(t, client, "original-uid", startParams())
		assert.NoError(t, err, "a restricted one is still added: %s", words)
	}
}

func TestPodDebugDoesNotAdviseRestrictedToWhoChoseIt(t *testing.T) {
	client := fake.NewSimpleClientset(debugPodFixture())
	client.PrependReactor("update", "pods", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app", errors.New(`violates PodSecurity "baseline:latest": host namespaces`))
	})
	_, err := startDebug(t, client, "original-uid", startParams())
	var failure *resource.ResourceOperationError
	require.ErrorAs(t, err, &failure)
	assert.Equal(t, `This namespace enforces the "baseline" Pod Security standard, which does not allow a debug container in this Pod.`, failure.Message)
}

// The question of `debug-create` covers every profile it takes, so it says what the widest one gives: privileged, root on the node, and no time limit.
func TestTheDebugCreateQuestionSaysThatSysadminIsPrivileged(t *testing.T) {
	actions, err := (&PodResourcer{}).GetActions(t.Context(), nil)
	require.NoError(t, err)
	require.Equal(t, "debug-create", actions[0].ID)
	require.NotNil(t, actions[0].Confirmation)
	assert.Contains(t, actions[0].Confirmation.Message, "Sysadmin profile: privileged, root on the node, no time limit.")
	assert.Contains(t, actions[0].Confirmation.Message, "Cannot be removed")
}
