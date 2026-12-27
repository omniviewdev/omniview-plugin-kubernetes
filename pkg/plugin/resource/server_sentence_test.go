package resource

import (
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/diag"
)

func said(t *testing.T, err error) *resourcev2.ResourceOperationError {
	t.Helper()
	var out *resourcev2.ResourceOperationError
	require.ErrorAs(t, classifyResourceError(err), &out)
	return out
}

const (
	noRight         = `namespaces "default" is forbidden: User "dev@example.com" cannot delete resource "namespaces" in API group "" in the namespace "default"`
	protected       = `namespaces "default" is forbidden: this namespace may not be deleted`
	webhookRefusal  = `admission webhook "policy.example.com" denied the request: deletions are frozen until Monday`
	policyRefusal   = `configmaps "web" is forbidden: ValidatingAdmissionPolicy 'no-cm' with binding 'no-cm-binding' denied request: no`
	staleObject     = `Operation cannot be fulfilled on deployments.apps "web": the object has been modified; please apply your changes to the latest version and try again`
	grantedTooMuch  = `roles.rbac.authorization.k8s.io "r" is forbidden: user "dev" (groups=["system:authenticated"]) is attempting to grant RBAC permissions not currently held:` + "\n" + `{APIGroups:[""], Resources:["secrets"], Verbs:["get"]}`
	unknownRule     = `nodes "a" is forbidden: node "b" is not allowed to modify node "a"`
	overQuota       = `pods "web" is forbidden: exceeded quota: compute, requested: cpu=2, used: cpu=8, limited: cpu=8`
	overLimit       = `pods "web" is forbidden: [maximum cpu usage per Container is 1, but limit is 2, maximum memory usage per Container is 1Gi, but limit is 2Gi]`
	closingSpace    = `pods "web" is forbidden: unable to create new content in namespace old because it is being terminated`
	belowPodSecured = `pods "web" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "hunter2" must set securityContext.allowPrivilegeEscalation=false)`
)

// A 403 that is no matter of the person's rights holds whoever sends the request: saying "you do not have permission" of it is false.
func TestOnlyARefusalOfARightIsSaidToBeOne(t *testing.T) {
	for _, right := range []string{noRight, grantedTooMuch, "access denied by the proxy"} {
		refused := said(t, k8sStatusError(403, right))
		require.Equal(t, "FORBIDDEN", refused.Code, right)
		require.Equal(t, "You do not have permission to perform this resource operation.", refused.Message, right)
		require.NotEmpty(t, refused.Suggestions, right)
	}

	for message, sentence := range map[string]string{
		protected:       "The cluster says: " + protected,
		overLimit:       "The cluster says: " + overLimit,
		closingSpace:    "The cluster says: " + closingSpace,
		belowPodSecured: `The cluster says: pods "web" is forbidden: violates PodSecurity "restricted:latest"`,
		webhookRefusal:  `Admission webhook "policy.example.com" denied the request.`,
		policyRefusal:   `Admission policy "no-cm" denied the request.`,
		unknownRule:     "The cluster refused this request.",
	} {
		refused := said(t, k8sStatusError(403, message))
		// Not FORBIDDEN: a host words that class itself, and would show nothing of why.
		require.Equal(t, "INVALID_REQUEST", refused.Code, message)
		require.Equal(t, "Request refused", refused.Title, message)
		require.Equal(t, sentence, refused.Message, message)
		require.Empty(t, refused.Suggestions, message)
	}
}

// A quota that is used up is a limit that was reached, not a request that is not valid. A rule of a quota about what a request must say is one.
func TestAQuotaThatIsUsedUpIsALimit(t *testing.T) {
	for message, sentence := range map[string]string{
		overQuota: "The cluster says: " + overQuota,
		`pods "web" is forbidden: exceeded quota: compute, requested: the value hunter2`: "A quota does not allow this.",
	} {
		refused := said(t, k8sStatusError(403, message))
		require.Equal(t, "RESOURCE_LIMIT", refused.Code, message)
		require.Equal(t, "Quota exceeded", refused.Title, message)
		require.Equal(t, sentence, refused.Message, message)
	}

	require.Equal(t, "INVALID_REQUEST", said(t, k8sStatusError(403, `pods "web" is forbidden: failed quota: compute: must specify cpu`)).Code)
}

func TestAConflictSaysWhatTheAPIServerSays(t *testing.T) {
	const fixed = "The resource operation conflicts with the current cluster state."
	for message, sentence := range map[string]string{
		staleObject:                             "The cluster says: " + staleObject,
		`deployments.apps "web" already exists`: `The cluster says: deployments.apps "web" already exists`,
		"Precondition failed: UID in precondition: a, UID in object meta: b": fixed,
		"the value hunter2 is taken":                                         fixed,
		webhookRefusal:                                                       `Admission webhook "policy.example.com" denied the request.`,
	} {
		refused := said(t, k8sStatusError(409, message))
		require.Equal(t, "CONFLICT", refused.Code, message)
		require.Equal(t, sentence, refused.Message, message)
	}
}

// The cause of a CustomResourceDefinition's rule names the object the rule stands on; the field stands in the rule's words. The causes are a kube-apiserver 1.34's.
func TestARefusalOfARuleSaysTheRulesWords(t *testing.T) {
	const rejected = "The cluster rejected the resource request: "
	rule := func(field, message string) metav1.StatusCause {
		return metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: field, Message: message}
	}
	of := func(group, kind string, causes ...metav1.StatusCause) string {
		status := invalidAt(causes...)
		status.Details.Group, status.Details.Kind = group, kind
		return said(t, k8sStatus(status)).Message
	}
	thing := func(causes ...metav1.StatusCause) string { return of("probe.io", "Thing", causes...) }

	require.Equal(t, rejected+"spec: max must be at least min.", thing(rule("spec", `Invalid value: "object": max must be at least min`)))
	require.Equal(t, rejected+"spec: failed rule: self.min <= self.max.", thing(rule("spec", `Invalid value: "object": failed rule: self.min <= self.max`)))
	require.Equal(t, rejected+"spec.ports: ports must differ.", thing(rule("spec.ports", `Invalid value: "array": ports must differ.`)))
	// oneOf: the server names no field of its own cause, and nothing is said of it.
	require.Equal(t, rejected+"spec.one: required.", thing(
		rule("<nil>", `Invalid value: "": "spec" must validate one and only one schema (oneOf). Found none valid`),
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueRequired, Field: "spec.one", Message: "Required value"}))

	// A value the server quotes, a schema's own refusal, and the core group, whose kinds hold values: the place alone.
	require.Equal(t, rejected+"spec.name: not valid.", thing(rule("spec.name", `Invalid value: "hunter2": must not be that`)))
	require.Equal(t, rejected+"spec: not valid.", thing(metav1.StatusCause{Type: metav1.CauseTypeTypeInvalid, Field: "spec", Message: `Invalid value: "object": hunter2`}))
	require.Equal(t, rejected+"spec: not valid.", of("", "Secret", rule("spec", `Invalid value: "object": hunter2`)))
	// Neither is anything said of a kind or a place named for a secret.
	require.Equal(t, rejected+"spec: not valid.", of("probe.io", "ApiToken", rule("spec", `Invalid value: "object": hunter2`)))
	require.Equal(t, rejected+"spec.credentials: not valid.", thing(rule("spec.credentials", `Invalid value: "object": hunter2`)))
	// Or of words that name one, wherever in them the name stands: a rule that is composed of the object can quote its value.
	require.Equal(t, rejected+"spec: not valid.", thing(rule("spec", `Invalid value: "object": failed rule: self.password == self.confirm`)))
	require.Equal(t, rejected+"spec: not valid.", thing(rule("spec", `Invalid value: "object": `+strings.Repeat("a ", 200)+"token hunter2")))

	// A rule composes what it likes: one line, bounded, without what turns text about.
	long := thing(rule("spec", "Invalid value: \"object\": first\n\u202esecond "+strings.Repeat("a", 500)))
	require.LessOrEqual(t, len(long), diag.MaxServerSentence)
	require.Contains(t, long, "spec: first ")
	require.NotContains(t, long, "\n")
	require.NotContains(t, long, "\u202e")
	require.True(t, strings.HasSuffix(long, "…."), long)
}

func invalidAt(causes ...metav1.StatusCause) metav1.Status {
	return metav1.Status{Code: http.StatusUnprocessableEntity, Reason: metav1.StatusReasonInvalid, Message: "hunter2", Details: &metav1.StatusDetails{Causes: causes}}
}

// A refused object is told by its places and the kinds of their causes, never by a cause's message, which quotes the value.
func TestAnInvalidObjectIsToldByItsPlaces(t *testing.T) {
	status := invalidAt(
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "spec.replicas", Message: "Invalid value: -1: hunter2"},
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueRequired, Field: "spec.ports[0].name", Message: "Required value"},
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueNotSupported, Field: "metadata.labels[app.kubernetes.io/name]"},
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "data[3f2b8c1e-9a4d-4c2b-8f1e-2d7a6b5c4e3f]"},
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "stringData.hunter2"},
		metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: "<nil>", Message: "hunter2"},
	)

	refused := said(t, k8sStatus(status))

	require.Equal(t, "INVALID_REQUEST", refused.Code)
	require.Equal(t, "The cluster rejected the resource request: spec.replicas: not valid; spec.ports[0].name: required; metadata.labels[app.kubernetes.io/name]: not one of the allowed values; data: not valid; stringData: not valid.", refused.Message)
	require.Equal(t, "The cluster rejected the resource request.", said(t, k8sStatus(invalidAt())).Message)

	// Under a member that is named for a secret, what follows may be one: a map's key, a member of an object a type of the cluster's own takes as it likes.
	for field, path := range map[string]string{
		"spec.secretEnv.hunter2": "spec.secretEnv", "spec.apiKeys[hunter2]": "spec.apiKeys", "spec.Tokens.hunter2": "spec.Tokens",
		"spec.db.password.hunter2": "spec.db.password", "spec.credentials[0].hunter2": "spec.credentials",
	} {
		status := invalidAt(metav1.StatusCause{Type: metav1.CauseTypeFieldValueInvalid, Field: field})
		require.Equal(t, "The cluster rejected the resource request: "+path+": not valid.", said(t, k8sStatus(status)).Message, field)
	}

	var many []metav1.StatusCause
	for i := range 200 {
		many = append(many, metav1.StatusCause{Type: metav1.CauseTypeFieldValueRequired, Field: "spec.containers[" + strings.Repeat("1", 1+i%9) + "].image"})
	}
	require.LessOrEqual(t, len(said(t, k8sStatus(invalidAt(many...))).Message), diag.MaxServerSentence)
}

// What a webhook, a policy, a plugin of the API server or a proxy writes can quote what was sent, in forms that no list of words finds.
func TestNoTextOfAnothersIsRepeated(t *testing.T) {
	for _, leak := range []string{
		"env DB_PWD=hunter2 is not allowed",
		`object "{\"data\":{\"key\":\"aHVudGVyMg==\"}}" is not allowed`,
		"env {DB_PWD hunter2 nil} is not allowed",
		"the key 3f2b8c1e-9a4d-4c2b-8f1e-2d7a6b5c4e3f is not allowed",
	} {
		for _, message := range []string{
			leak,
			`admission webhook "w" denied the request: ` + leak,
			`pods "web" is forbidden: ValidatingAdmissionPolicy 'p' with binding 'b' denied request: ` + leak,
			`pods "web" is forbidden: ` + leak,
			`pods "web" is forbidden: exceeded quota: ` + leak,
			`pods "web" is forbidden: this namespace may not be deleted ` + leak,
			`Operation cannot be fulfilled on pods "web": ` + leak,
		} {
			for _, code := range []int32{400, 403, 409, 422} {
				refused := said(t, k8sStatusError(code, message))
				for _, value := range []string{"hunter2", "aHVudGVyMg", "3f2b8c1e"} {
					require.NotContains(t, refused.Message, value, "%d %s", code, message)
				}
			}
		}
	}
}

func TestTheNameOfAWebhookIsCleanedAndBounded(t *testing.T) {
	refused := said(t, k8sStatusError(403, `admission webhook "a`+"\u202e"+strings.Repeat("b", 4000)+`" denied the request: no`))
	require.LessOrEqual(t, len(refused.Message), 200)
	require.Contains(t, refused.Message, `a\u202E`)
}

// What the HOST reads of a refused delete: it counts these codes as the server's answer that nothing was deleted, and any other as an outcome it does not know.
func TestAHostReadsARefusedDeleteAsRefused(t *testing.T) {
	refusals := []string{"FORBIDDEN", "PERMISSION_DENIED", "UNAUTHORIZED", "INVALID_INPUT", "CONFLICT", "NOT_FOUND"}
	api := newWriteAPI("v1.34.0")
	h := startWrites(t, api)
	path := writeDeployments + "/web"
	api.put(t, path, "apps/v1", "Deployment", deploymentMembers())
	for name, tc := range map[string]struct {
		refusal  metav1.Status
		sentence string
	}{
		"a rule":    {metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden, Message: protected}, "The cluster says: " + protected},
		"a webhook": {metav1.Status{Code: http.StatusBadRequest, Reason: metav1.StatusReasonBadRequest, Message: webhookRefusal}, `Admission webhook "policy.example.com" denied the request.`},
		"invalid":   {invalidAt(metav1.StatusCause{Type: metav1.CauseTypeForbidden, Field: "metadata.finalizers"}), "The cluster rejected the resource request: metadata.finalizers: not valid."},
		"a right":   {metav1.Status{Code: http.StatusForbidden, Reason: metav1.StatusReasonForbidden, Message: noRight}, "You do not have permission to perform this resource operation."},
	} {
		t.Run(name, func(t *testing.T) {
			api.mu.Lock()
			api.refuse[path] = tc.refusal
			api.mu.Unlock()
			request := h.request(deploymentType, "web", "delete")
			request.Input = resourcev2.Value{Kind: "null"}
			_, err := h.client.Mutate(h.ctx, request)
			var typed *resourcev2.ResourceOperationError
			require.ErrorAs(t, err, &typed)
			require.Contains(t, refusals, typed.Code)
			require.Equal(t, tc.sentence, typed.Message)
		})
	}
}
