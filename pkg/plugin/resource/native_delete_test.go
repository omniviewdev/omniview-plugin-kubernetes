package resource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	clienttesting "k8s.io/client-go/testing"
)

// deleteServer is an API server that answers with answer, given how many requests came before, and keeps what it was asked.
type deleteServer struct {
	*httptest.Server
	mu    sync.Mutex
	asked []string
	sent  []metav1.DeleteOptions
}

func newDeleteServer(t *testing.T, answer func(w http.ResponseWriter, before int)) *deleteServer {
	t.Helper()
	server := &deleteServer{}
	server.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var options metav1.DeleteOptions
		_ = json.NewDecoder(r.Body).Decode(&options)
		server.mu.Lock()
		before := len(server.asked)
		server.asked, server.sent = append(server.asked, r.Method+" "+r.URL.Path), append(server.sent, options)
		server.mu.Unlock()
		answer(w, before)
	}))
	t.Cleanup(server.Close)
	return server
}

// got is what the server was asked so far.
func (s *deleteServer) got() ([]string, []metav1.DeleteOptions) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.asked, s.sent
}

func answerStatus(w http.ResponseWriter, status metav1.Status) {
	status.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
	w.Header().Set("Content-Type", "application/json")
	if status.Code != 0 {
		w.WriteHeader(int(status.Code))
	}
	_ = json.NewEncoder(w).Encode(status)
}

// deleteClient is the client of the running plugin, with the login of a kubeconfig.
func deleteClient(t *testing.T, url, user string) dynamic.Interface {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	config := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: %q, insecure-skip-tls-verify: true}\ncontexts:\n- name: c\n  context: {cluster: c, user: u}\ncurrent-context: c\nusers:\n- name: u\n  user: %s\n", url, user)
	require.NoError(t, os.WriteFile(path, []byte(config), 0o600))
	bundle, err := kubeauth.LoadResourceKubeClients(t.Context(), path, "c")
	require.NoError(t, err)
	t.Cleanup(bundle.HTTPClient.CloseIdleConnections)
	return bundle.Dynamic
}

// deleteAt sends the delete of an object by its UID with the client and the proof of the running plugin.
func deleteAt(t *testing.T, url string) (resourcev2.MutationRequest, resourcev2.Record, error) {
	t.Helper()
	client := deleteClient(t, url, "{token: fixture}")
	request := boundaryMutation(t, "delete")
	request.Reference.Incarnation = mutationToken("uid-1")
	record, err := provenDelete(client)(t.Context(), nil, request)
	return request, record, err
}

func provenDelete(client dynamic.Interface) clientMutate {
	return provenMutate(func(ctx context.Context, _ *clients.ClientSet, request resourcev2.MutationRequest) (resourcev2.Record, error) {
		return NativeMutate(ctx, nil, client, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())
	})
}

const deletePath = "DELETE /api/v1/namespaces/selected/pods/native-name"

func TestADeleteIsOneRequest(t *testing.T) {
	server := newDeleteServer(t, func(w http.ResponseWriter, _ int) { answerStatus(w, metav1.Status{Status: metav1.StatusSuccess}) })
	request, record, err := deleteAt(t, server.URL)
	require.NoError(t, err)
	asked, sent := server.got()
	require.Equal(t, []string{deletePath}, asked)
	require.Equal(t, "uid-1", string(*sent[0].Preconditions.UID))
	require.Nil(t, sent[0].Preconditions.ResourceVersion)

	descriptor := resourcev2.ResourceType{Type: request.Reference.Address.Type, IdentityDimensions: []resourcev2.Dimension{{Name: "namespace"}}, Representations: []resourcev2.Representation{boundaryRepresentation()}}
	require.NoError(t, resourcev2.ValidateOperationResult(request, record, descriptor), "a host takes the answer for the object that it named")
	require.Empty(t, record.Body.Map)
	require.Equal(t, "partial", record.Coverage.Kind, "an answer without the object does not say that it is whole")
}

func TestARefusedDeleteSaysWhyAndCarriesTheProof(t *testing.T) {
	pods := schema.GroupResource{Resource: "pods"}
	for name, c := range map[string]struct {
		answer *apierrors.StatusError
		code   string
		then   []string
	}{
		"replaced":              {apierrors.NewConflict(pods, "native-name", errors.New("the UID in the precondition (uid-1) does not match the UID in record (uid-2). The object might have been deleted and then recreated")), "RESET_REQUIRED", nil},
		"replaced a moment ago": {apierrors.NewConflict(pods, "native-name", errors.New("StorageError: invalid object, Code: 4, Key: /registry/pods/selected/native-name, ResourceVersion: 0, AdditionalErrorMsg: Precondition failed: UID in precondition: uid-1, UID in object meta: uid-2")), "RESET_REQUIRED", nil},
		"a definition replaced": {apierrors.NewConflict(schema.GroupResource{Group: "apiextensions.k8s.io", Resource: "customresourcedefinitions"}, "native-name", errors.New("precondition failed: UID in precondition: uid-1, UID in object meta: uid-2")), "RESET_REQUIRED", nil},
		"another conflict":      {apierrors.NewConflict(pods, "native-name", errors.New("the object has been modified; please apply your changes to the latest version and try again")), "CONFLICT", []string{"GET /api/v1/namespaces/selected/pods/native-name"}},
		"gone":                  {apierrors.NewNotFound(pods, "native-name"), "NOT_FOUND", nil},
	} {
		t.Run(name, func(t *testing.T) {
			server := newDeleteServer(t, func(w http.ResponseWriter, before int) {
				if before == 1 {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(boundaryObject("native-name", "selected").Object)
					return
				}
				answerStatus(w, c.answer.ErrStatus)
			})
			_, _, err := deleteAt(t, server.URL)
			asked, _ := server.got()
			require.Equal(t, append([]string{deletePath}, c.then...), asked)
			require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
			var said *resourcev2.ResourceOperationError
			if !errors.As(err, &said) {
				require.ErrorAs(t, classifyResourceError(err), &said)
			}
			require.Equal(t, c.code, said.Code)
			if c.code == "RESET_REQUIRED" {
				require.Contains(t, said.Message, "replaced")
			}
		})
	}
}

// The seconds that the server names reach the wait through the plugin's own client, which repeats no write by itself.
func TestADeleteOfABusyServerIsSentAgain(t *testing.T) {
	server := newDeleteServer(t, func(w http.ResponseWriter, before int) {
		if before == 0 {
			// Priority and fairness refuses with a line of text and no Status.
			w.Header().Set("Retry-After", "1")
			http.Error(w, "Too many requests, please try again later.", http.StatusTooManyRequests)
			return
		}
		answerStatus(w, metav1.Status{Status: metav1.StatusSuccess})
	})
	began := time.Now()
	_, _, err := deleteAt(t, server.URL)
	require.NoError(t, err)
	require.GreaterOrEqual(t, time.Since(began), time.Second)
	asked, sent := server.got()
	require.Equal(t, []string{deletePath, deletePath}, asked)
	require.Equal(t, sent[0], sent[1])
}

// A server that is busy and names no time that is one is asked again after a second.
func TestADeleteOfAServerThatNamesNoWaitWaitsASecond(t *testing.T) {
	for _, after := range []string{"0", "-3"} {
		t.Run(after, func(t *testing.T) {
			server := newDeleteServer(t, func(w http.ResponseWriter, before int) {
				if before == 0 {
					w.Header().Set("Retry-After", after)
					http.Error(w, "busy", http.StatusTooManyRequests)
					return
				}
				answerStatus(w, metav1.Status{Status: metav1.StatusSuccess})
			})
			began := time.Now()
			_, _, err := deleteAt(t, server.URL)
			require.NoError(t, err)
			require.GreaterOrEqual(t, time.Since(began), time.Second)
			asked, _ := server.got()
			require.Len(t, asked, 2)
		})
	}
}

// The first request was refused, and the second never left: nothing was deleted.
func TestASecondTryThatNeverLeftCarriesTheProof(t *testing.T) {
	var server *deleteServer
	server = newDeleteServer(t, func(w http.ResponseWriter, _ int) {
		_ = server.Listener.Close()
		w.Header().Set("Connection", "close")
		w.Header().Set("Retry-After", "1")
		http.Error(w, "busy", http.StatusTooManyRequests)
	})
	_, _, err := deleteAt(t, server.URL)
	require.Error(t, err)
	require.False(t, apierrors.IsTooManyRequests(err), "it was the second that failed: %v", err)
	require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
}

// What stands in front of a cluster can answer in its place, and its page does not say that the object was deleted.
func TestAPageIsNoDelete(t *testing.T) {
	for name, page := range map[string]string{
		"a login page": "<html>login</html>",
		"nothing":      "",
		"null":         "null",
		"no object":    "{}",
		"its own JSON": `{"error":"login required"}`,
		"a failure":    `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"no"}`,
	} {
		t.Run(name, func(t *testing.T) {
			server := newDeleteServer(t, func(w http.ResponseWriter, _ int) { _, _ = io.WriteString(w, page) })
			_, _, err := deleteAt(t, server.URL)
			require.Error(t, err)
			require.True(t, unknownOutcome(err), "%v", err)
			asked, _ := server.got()
			require.Equal(t, []string{deletePath}, asked)
		})
	}
	t.Run("the object that is going away", func(t *testing.T) {
		server := newDeleteServer(t, func(w http.ResponseWriter, _ int) {
			_, _ = io.WriteString(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"native-name"},"status":{"phase":"Running"}}`)
		})
		_, _, err := deleteAt(t, server.URL)
		require.NoError(t, err)
	})
}

// refusedDeletes answers every delete with the refusal, and says how often it was asked and with what grace.
func refusedDeletes(t *testing.T, refusal error, change func(*resourcev2.MutationRequest)) (sent []*int64, err error) {
	t.Helper()
	backend := boundaryClient(boundaryObject("native-name", "selected"))
	backend.PrependReactor("delete", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		sent = append(sent, action.(interface{ GetDeleteOptions() metav1.DeleteOptions }).GetDeleteOptions().GracePeriodSeconds)
		return true, nil, refusal
	})
	request := boundaryMutation(t, "delete")
	request.Reference.Incarnation = mutationToken("uid-1")
	if change != nil {
		change(&request)
	}
	_, err = NativeMutate(t.Context(), nil, backend, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())
	return sent, err
}

func withGrace(seconds string) func(*resourcev2.MutationRequest) {
	return func(request *resourcev2.MutationRequest) {
		request.Input = resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{"gracePeriodSeconds": {Kind: "int64", Int: seconds}}}
	}
}

func TestTheGraceOfADeleteOfOneRequestIsSent(t *testing.T) {
	for _, seconds := range []int64{0, 7} {
		sent, err := refusedDeletes(t, nil, withGrace(fmt.Sprint(seconds)))
		require.NoError(t, err)
		require.Equal(t, []*int64{&seconds}, sent)
	}
	sent, err := refusedDeletes(t, nil, nil)
	require.NoError(t, err)
	require.Equal(t, []*int64{nil}, sent)
}

func refusedByWebhook(code int32, reason metav1.StatusReason, words string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: code, Reason: reason, Message: `admission webhook "a.b.c" denied the request: ` + words, Details: &metav1.StatusDetails{RetryAfterSeconds: 1}}}
}

// A Pod can be going away already when its delete is refused: the API server asks its webhooks and policies once more where no
// time is left for it.
func TestARefusedDeleteOfAPodIsProvenByThePod(t *testing.T) {
	refusal := func(code int32, reason metav1.StatusReason, words string) error {
		return &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: code, Reason: reason, Message: words, Details: &metav1.StatusDetails{RetryAfterSeconds: 1}}}
	}
	policy := `pods "native-name" is forbidden: ValidatingAdmissionPolicy 'p' with binding 'b' denied request: no`
	untouched := boundaryObject("native-name", "selected")
	leaving := untouched.DeepCopy()
	leaving.SetDeletionTimestamp(&metav1.Time{Time: time.Unix(1, 0)})
	another := untouched.DeepCopy()
	another.SetUID("uid-2")
	pods := map[string]struct {
		pod    *unstructured.Unstructured
		err    error
		proven bool
	}{
		"untouched":      {pod: untouched, proven: true},
		"going away":     {pod: leaving},
		"another one":    {pod: another},
		"gone":           {err: apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "native-name")},
		"not to be read": {err: apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "native-name", errors.New("no"))},
	}
	for name, c := range map[string]struct {
		refusal error
		change  func(*resourcev2.MutationRequest)
		// sure is a refusal that came before anything was asked of the Pod.
		sure bool
	}{
		"a webhook":              {refusal: refusedByWebhook(http.StatusForbidden, metav1.StatusReasonForbidden, "no")},
		"a webhook at once":      {refusal: refusedByWebhook(http.StatusForbidden, metav1.StatusReasonForbidden, "no"), change: withGrace("0")},
		"a webhook that is busy": {refusal: refusedByWebhook(http.StatusTooManyRequests, metav1.StatusReasonTooManyRequests, "later")},
		"a webhook's conflict":   {refusal: refusedByWebhook(http.StatusConflict, metav1.StatusReasonConflict, "no")},
		"a policy":               {refusal: refusal(http.StatusForbidden, metav1.StatusReasonForbidden, policy)},
		"a policy's 401":         {refusal: refusal(http.StatusUnauthorized, metav1.StatusReasonUnauthorized, policy)},
		"a policy's 413":         {refusal: refusal(http.StatusRequestEntityTooLarge, metav1.StatusReasonRequestEntityTooLarge, policy)},
		"a policy's 422":         {refusal: refusal(http.StatusUnprocessableEntity, metav1.StatusReasonInvalid, policy)},
		"a path":                 {refusal: refusal(http.StatusUnauthorized, metav1.StatusReasonUnauthorized, kubeauth.PathRefused)},
		"no login":               {refusal: refusal(http.StatusUnauthorized, metav1.StatusReasonUnauthorized, "Unauthorized"), sure: true},
		"a login that ended":     {refusal: refusal(http.StatusUnauthorized, metav1.StatusReasonUnauthorized, "Login expired"), sure: true},
		"a missing right":        {refusal: refusal(http.StatusForbidden, metav1.StatusReasonForbidden, `pods "native-name" is forbidden: User "u" cannot delete resource "pods" in API group "" in the namespace "selected"`), sure: true},
		"another version":        {refusal: apierrors.NewConflict(schema.GroupResource{Resource: "Pod"}, "native-name", errors.New("the ResourceVersion in the precondition (3) does not match the ResourceVersion in record (4). The object might have been modified")), sure: true},
		"a webhook's version":    {refusal: refusedByWebhook(http.StatusConflict, metav1.StatusReasonConflict, "the ResourceVersion in the precondition (3) does not match")},
		"a webhook's right":      {refusal: refusedByWebhook(http.StatusForbidden, metav1.StatusReasonForbidden, `pods "native-name" is forbidden: User "u" cannot delete`)},
		"not found":              {refusal: apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "native-name"), sure: true},
	} {
		for state, pod := range pods {
			t.Run(name+"/"+state, func(t *testing.T) {
				backend := boundaryClient()
				deletes, reads := 0, 0
				backend.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
					deletes++
					return true, nil, c.refusal
				})
				backend.PrependReactor("get", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
					reads++
					if pod.err != nil {
						return true, nil, pod.err
					}
					return true, pod.pod.DeepCopy(), nil
				})
				request := boundaryMutation(t, "delete")
				request.Reference.Incarnation = mutationToken("uid-1")
				if c.change != nil {
					c.change(&request)
				}
				_, err := NativeMutate(t.Context(), nil, backend, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())
				if c.sure {
					require.Zero(t, reads)
				} else {
					require.Equal(t, 1, reads)
					require.Equal(t, 1, deletes, "it may be going away, so it is not sent again")
				}
				require.Equal(t, c.sure || pod.proven, resourcev2.IsWriteRefused(err), "%v", err)
				require.Equal(t, !c.sure && !pod.proven, unknownOutcome(err), "%v", err)
			})
		}
	}
	t.Run("the server that is busy is not asked for it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			_, err := refusedDeletes(t, apierrors.NewTooManyRequests("Too many requests, please try again later.", 40), nil)
			require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
		})
	})
	t.Run("a read that hangs has a short limit", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				<-r.Context().Done()
				return
			}
			answerStatus(w, refusedByWebhook(http.StatusForbidden, metav1.StatusReasonForbidden, "no").(apierrors.APIStatus).Status())
		}))
		t.Cleanup(server.Close)
		began := time.Now()
		_, _, err := deleteAt(t, server.URL)
		require.True(t, unknownOutcome(err), "%v", err)
		require.Less(t, time.Since(began), 8*time.Second)
	})
	t.Run("only a Pod is read", func(t *testing.T) {
		gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
		backend := boundaryClient()
		backend.PrependReactor("delete", "configmaps", func(clienttesting.Action) (bool, runtime.Object, error) {
			return true, nil, refusedByWebhook(http.StatusForbidden, metav1.StatusReasonForbidden, "no")
		})
		request := boundaryMutation(t, "delete")
		request.Reference.Incarnation = mutationToken("uid-1")
		_, err := NativeMutate(t.Context(), nil, backend, gvr, "ConfigMap", true, []string{"delete"}, request, boundaryRepresentation())
		require.Len(t, backend.Actions(), 1)
		require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
	})
}

func TestOnlyTheServerSaysThatAnObjectWasReplaced(t *testing.T) {
	const words = "the UID in the precondition (uid-1) does not match the UID in record (uid-2)"
	_, err := refusedDeletes(t, refusedByWebhook(http.StatusConflict, metav1.StatusReasonConflict, words), nil)
	require.NotEqual(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "%v", err)
	require.True(t, resourcev2.IsWriteRefused(err), "%v", err)

	replaced := apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, "native-name", errors.New(words))
	_, err = refusedDeletes(t, replaced, nil)
	require.Equal(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "%v", err)
	_, err = refusedDeletes(t, replaced, func(request *resourcev2.MutationRequest) { request.Reference.Incarnation = nil })
	require.NotEqual(t, "RESET_REQUIRED", resourcev2.ErrorCode(err), "a request that names no object: %v", err)
}

func TestOnlyABusyServerIsAskedAgain(t *testing.T) {
	conflict := &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Code: http.StatusConflict, Reason: metav1.StatusReasonConflict, Details: &metav1.StatusDetails{RetryAfterSeconds: 1}}}
	sent, err := refusedDeletes(t, conflict, nil)
	require.Len(t, sent, 1)
	require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
}

// hostDeletes sends the deletes as a host does, eight at a time, and the next one when one was answered. It says when each was answered, and with what.
func hostDeletes(t *testing.T, count int, pinned bool, server func(id string, at time.Duration) error) (answered []time.Duration, failed map[string]error, sent map[string][]time.Duration) {
	t.Helper()
	var mu sync.Mutex
	failed, sent = map[string]error{}, map[string][]time.Duration{}
	began := time.Now()
	backend := boundaryClient()
	backend.PrependReactor("get", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		return true, boundaryObject(action.(clienttesting.GetAction).GetName(), "selected"), nil
	})
	backend.PrependReactor("delete", "pods", func(action clienttesting.Action) (bool, runtime.Object, error) {
		mu.Lock()
		defer mu.Unlock()
		id := action.(clienttesting.DeleteAction).GetName()
		sent[id] = append(sent[id], time.Since(began))
		return true, nil, server(id, time.Since(began))
	})
	binding := nativeType{GVR: boundaryGVR, API: metav1.APIResource{Name: "pods", Kind: "Pod", Namespaced: true, Verbs: metav1.Verbs{"get", "delete"}},
		Descriptor: resourcev2.ResourceType{Type: "k8s:/pods", Representations: []resourcev2.Representation{boundaryRepresentation()}}}
	remove, client := (&kubernetesProvider{}).nativeRegistration(boundaryGet().Route, binding).Mutate, &clients.ClientSet{DynamicClient: backend}
	next := make(chan string)
	var all sync.WaitGroup
	for range min(count, 8) {
		all.Go(func() {
			for id := range next {
				request := boundaryMutation(t, "delete")
				request.Reference.Address.ID = id
				if !pinned {
					request.Reference.Incarnation = mutationToken("uid-1")
				}
				_, err := remove(t.Context(), client, request)
				mu.Lock()
				answered = append(answered, time.Since(began))
				if err != nil {
					failed[id] = err
				}
				mu.Unlock()
			}
		})
	}
	for i := range count {
		next <- fmt.Sprint("p", i)
	}
	close(next)
	all.Wait()
	return answered, failed, sent
}

// A host takes a server for gone that answers nothing of a batch for 10 s, and sends no more of it.
func TestABatchIsNeverSilentWhileItsDeletesWait(t *testing.T) {
	busy := func(seconds int) error { return apierrors.NewTooManyRequests("slow down", seconds) }
	silence := func(answered []time.Duration) (longest time.Duration) {
		last := time.Duration(0)
		for _, at := range answered {
			longest, last = max(longest, at-last), at
		}
		return longest
	}
	proven := func(t *testing.T, failed map[string]error, sent map[string][]time.Duration) {
		t.Helper()
		for id, err := range failed {
			require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
			require.Equal(t, "RESOURCE_LIMIT", resourcev2.ErrorCode(err), "a host takes other classes for a server that is gone: %v", err)
			require.ErrorContains(t, err, "busy")
			require.Len(t, sent[id], 1, "the one that gives up is not sent again")
		}
	}
	t.Run("the first eight are busy and the server is free for the others", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			first := map[string]bool{}
			answered, failed, sent := hostDeletes(t, 40, false, func(id string, at time.Duration) error {
				if at == 0 && len(first) < 8 {
					first[id] = true
					return busy(15)
				}
				return nil
			})
			require.Len(t, answered, 40)
			require.Len(t, failed, 1)
			require.LessOrEqual(t, silence(answered), 8*time.Second)
			proven(t, failed, sent)
		})
	})
	t.Run("all are busy for 28 s", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			answered, failed, sent := hostDeletes(t, 40, false, func(_ string, at time.Duration) error {
				if at < 28*time.Second {
					return busy(28)
				}
				return nil
			})
			require.Len(t, answered, 40)
			require.Equal(t, []time.Duration{8 * time.Second, 16 * time.Second, 24 * time.Second}, answered[:3], "one at a time")
			// Those that were sent for them were told to wait longer than the server is busy.
			require.LessOrEqual(t, len(failed), 5)
			// Nothing is left to send for the last two, and one that is alone waits.
			require.LessOrEqual(t, silence(answered[:38]), 8*time.Second)
			proven(t, failed, sent)
		})
	})
	t.Run("one alone waits", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			answered, failed, _ := hostDeletes(t, 1, false, func(_ string, at time.Duration) error {
				if at < 25*time.Second {
					return busy(25)
				}
				return nil
			})
			require.Empty(t, failed)
			require.Equal(t, []time.Duration{25 * time.Second}, answered)
		})
	})
	t.Run("none gives up while others are answered", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// One waits for 20 s, and the others are done one after the other, 3 s each.
			asked := map[string]bool{}
			_, failed, sent := hostDeletes(t, 60, false, func(id string, _ time.Duration) error {
				again := asked[id]
				asked[id] = true
				switch {
				case again:
					return nil
				case id == "p0":
					return busy(20)
				}
				return busy(3)
			})
			require.Empty(t, failed)
			require.Equal(t, []time.Duration{0, 20 * time.Second}, sent["p0"])
		})
	})
	t.Run("one that reads first waits too", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			_, failed, sent := hostDeletes(t, 1, true, func(_ string, at time.Duration) error {
				if at < 5*time.Second {
					return busy(5)
				}
				return nil
			})
			require.Empty(t, failed)
			require.Equal(t, []time.Duration{0, 5 * time.Second}, sent["p0"])
		})
	})
}

func TestTheLastTriesAreSpread(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Each of a client of its own, so none gives up for the others.
		moments := map[time.Duration]bool{}
		for range 8 {
			_, _, sent := hostDeletes(t, 1, false, func(string, time.Duration) error { return apierrors.NewTooManyRequests("slow down", 60) })
			moments[sent["p0"][1]] = true
		}
		require.Greater(t, len(moments), 1)
	})
}

// The clock that a wait is measured with stands still while the computer sleeps. A person who said yes hours ago does not expect
// the object to go now.
func TestADeleteIsNotSentAgainAfterASleep(t *testing.T) {
	busy, login := apierrors.NewTooManyRequests("slow down", 20), apierrors.NewUnauthorized("Unauthorized")
	for name, c := range map[string]struct {
		refusal error
		moved   time.Duration // what the clock on the wall does during the wait or the login, beside its going on
		sent    int
	}{
		"busy, awake":                        {busy, 0, 2},
		"busy, the clock is corrected":       {busy, 2 * time.Second, 2},
		"busy, it is corrected back":         {busy, -2 * time.Second, 2},
		"busy, asleep for hours":             {busy, 8 * time.Hour, 1},
		"busy, asleep for half a minute":     {busy, 30 * time.Second, 1},
		"busy, the clock is set back":        {busy, -time.Hour, 1},
		"a new login, awake":                 {login, 0, 2},
		"a new login, asleep for hours":      {login, 8 * time.Hour, 1},
		"a new login, the clock is set back": {login, -time.Hour, 1},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var moved time.Duration
				deleteClock.Wall = func() time.Time { return time.Now().Add(moved) }
				defer func() { deleteClock.Wall = nil }()
				sent := 0
				backend := boundaryClient()
				backend.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
					if sent++; sent == 1 {
						moved = c.moved
						return true, nil, c.refusal
					}
					return true, nil, nil
				})
				request := boundaryMutation(t, "delete")
				request.Reference.Incarnation = mutationToken("uid-1")
				_, err := NativeMutate(t.Context(), nil, backend, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())
				require.Equal(t, c.sent, sent, "%v", err)
				if c.sent == 2 {
					require.NoError(t, err)
					return
				}
				require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
				require.ErrorIs(t, err, c.refusal)
				if c.refusal == error(busy) {
					require.ErrorContains(t, err, "The server is busy. Nothing was deleted.")
				}
			})
		})
	}
}

// loginCluster is an API server that takes one login, for a client whose login a program makes.
type loginCluster struct {
	client dynamic.Interface
	// takes is the login that it takes now, and refuses has it refuse each write with any.
	takes   atomic.Value
	refuses atomic.Bool
	// words is what it says with each 401, and leaving has its Pod be going away.
	words   atomic.Value
	leaving atomic.Bool
	writes  atomic.Int32
	program string
}

// newLoginCluster has a client whose login "one" has worked.
func newLoginCluster(t *testing.T) *loginCluster {
	t.Helper()
	if goruntime.GOOS == "windows" {
		t.Skip("the login program is a shell script")
	}
	c := &loginCluster{program: filepath.Join(t.TempDir(), "login")}
	c.takes.Store("one")
	c.words.Store("Unauthorized")
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		write := r.Method == http.MethodDelete || r.Method == http.MethodPut
		if write {
			c.writes.Add(1)
		}
		switch {
		case r.Header.Get("Authorization") != "Bearer "+c.takes.Load().(string), write && c.refuses.Load():
			answerStatus(w, metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonUnauthorized, Message: c.words.Load().(string), Code: http.StatusUnauthorized})
		case strings.HasSuffix(r.URL.Path, "/selfsubjectreviews"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"kind":"SelfSubjectReview","apiVersion":"authentication.k8s.io/v1","status":{"userInfo":{"username":"somebody"}}}`)
		case r.Method == http.MethodGet:
			w.Header().Set("Content-Type", "application/json")
			pod := boundaryObject("native-name", "selected")
			if c.leaving.Load() {
				pod.SetDeletionTimestamp(&metav1.Time{Time: time.Unix(1, 0)})
			}
			_ = json.NewEncoder(w).Encode(pod.Object)
		default:
			answerStatus(w, metav1.Status{Status: metav1.StatusSuccess})
		}
	}))
	t.Cleanup(server.Close)
	c.makes(t, "one")
	c.client = deleteClient(t, server.URL, fmt.Sprintf("{exec: {apiVersion: client.authentication.k8s.io/v1, command: %q, interactiveMode: Never}}", c.program))
	_, err := c.client.Resource(boundaryGVR).Namespace("selected").Get(t.Context(), "native-name", metav1.GetOptions{})
	require.NoError(t, err)
	return c
}

// runs has the login program do what the line says, and makes has it make a login.
func (c *loginCluster) runs(t *testing.T, line string) {
	t.Helper()
	require.NoError(t, os.WriteFile(c.program+".new", []byte("#!/bin/sh\n"+line+"\n"), 0o700))
	require.NoError(t, os.Rename(c.program+".new", c.program))
}

func (c *loginCluster) makes(t *testing.T, token string) {
	t.Helper()
	c.runs(t, `echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"`+token+`"}}'`)
}

func TestADeleteThatMeetsTheEndOfALoginIsSentOnceMore(t *testing.T) {
	for name, c := range map[string]struct {
		// takes is the login that the server takes after the first one, and then the one that the program makes.
		takes, then string
		refuses     bool
		deletes     int32
	}{
		"with the new login":             {takes: "two", then: "two", deletes: 2},
		"and not where none is taken":    {takes: "three", then: "two", deletes: 1},
		"and not where the path refuses": {takes: "one", then: "one", refuses: true, deletes: 1},
	} {
		t.Run(name, func(t *testing.T) {
			cluster := newLoginCluster(t)
			cluster.makes(t, c.then)
			cluster.takes.Store(c.takes)
			cluster.refuses.Store(c.refuses)

			request := boundaryMutation(t, "delete")
			request.Reference.Incarnation = mutationToken("uid-1")
			_, err := provenDelete(cluster.client)(t.Context(), nil, request)
			require.Equal(t, c.deletes, cluster.writes.Load(), "%v", err)
			if c.deletes == 2 {
				require.NoError(t, err)
				return
			}
			require.True(t, apierrors.IsUnauthorized(err), "%v", err)
			require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
		})
	}
}

// A webhook and a policy can answer 401 too, for a Pod that is going away already. What the login does meanwhile hides their
// words from the error, and not from what is said of the Pod.
func TestA401IsOfTheLoginOnlyInTheWordsOfTheServer(t *testing.T) {
	const policy = `pods "native-name" is forbidden: ValidatingAdmissionPolicy 'p' with binding 'b' denied request: no`
	for name, c := range map[string]struct {
		words, takes, login string
		leaving, proven     bool
	}{
		"a policy, and the login is good":            {words: policy, takes: "one", login: "one", proven: true},
		"a policy, and the Pod is leaving":           {words: policy, takes: "one", login: "one", leaving: true},
		"a policy, and the login is renewed":         {words: policy, takes: "two", login: "two", leaving: true},
		"a policy, and the login is not renewed":     {words: policy, takes: "two", leaving: true},
		"a webhook, and the login is not renewed":    {words: `admission webhook "a.b.c" denied the request: no`, takes: "two", leaving: true},
		"the server, for this path":                  {words: "Unauthorized", takes: "one", login: "one", leaving: true, proven: true},
		"the server, and the login is not renewed":   {words: "Unauthorized", takes: "two", leaving: true, proven: true},
		"no words at all, and the login is not made": {words: "", takes: "two", leaving: true},
	} {
		t.Run(name, func(t *testing.T) {
			cluster := newLoginCluster(t)
			if c.login == "" {
				cluster.runs(t, "exit 1")
			} else {
				cluster.makes(t, c.login)
			}
			cluster.words.Store(c.words)
			cluster.takes.Store(c.takes)
			cluster.refuses.Store(true)
			cluster.leaving.Store(c.leaving)

			request := boundaryMutation(t, "delete")
			request.Reference.Incarnation = mutationToken("uid-1")
			_, err := provenDelete(cluster.client)(t.Context(), nil, request)
			require.Error(t, err)
			require.Equal(t, int32(1), cluster.writes.Load(), "%v", err)
			require.Equal(t, c.proven, resourcev2.IsWriteRefused(err), "%v", err)
			require.Equal(t, !c.proven, unknownOutcome(err), "%v", err)
		})
	}
}

// The server refused the write, whatever became of the login afterwards.
func TestAWriteWhoseLoginCannotBeRenewedCarriesTheProof(t *testing.T) {
	for _, operation := range []string{"delete", "update"} {
		t.Run(operation, func(t *testing.T) {
			cluster := newLoginCluster(t)
			cluster.runs(t, "exit 1")
			cluster.takes.Store("two")

			request := boundaryMutation(t, operation)
			request.Reference.Incarnation = mutationToken("uid-1")
			_, err := provenMutate(func(ctx context.Context, _ *clients.ClientSet, request resourcev2.MutationRequest) (resourcev2.Record, error) {
				return NativeMutate(ctx, nil, cluster.client, boundaryGVR, "Pod", true, []string{operation}, request, boundaryRepresentation())
			})(t.Context(), nil, request)
			require.Equal(t, int32(1), cluster.writes.Load(), "%v", err)
			require.ErrorIs(t, err, kubeauth.ErrLoggingIn, "it still says what became of the login")
			require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
			require.False(t, unknownOutcome(err), "%v", err)
		})
	}
}

func TestADeleteThatMayHaveBeenMadeIsNotSentAgain(t *testing.T) {
	for name, answer := range map[string]func(http.ResponseWriter){
		"503": func(w http.ResponseWriter) {
			w.Header().Set("Retry-After", "1")
			http.Error(w, "away", http.StatusServiceUnavailable)
		},
		"a server error that calls itself too many requests": func(w http.ResponseWriter) {
			w.Header().Set("Retry-After", "1")
			answerStatus(w, metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonTooManyRequests, Code: http.StatusInternalServerError})
		},
		"a lost answer": func(http.ResponseWriter) { panic(http.ErrAbortHandler) },
	} {
		t.Run(name, func(t *testing.T) {
			server := newDeleteServer(t, func(w http.ResponseWriter, _ int) { answer(w) })
			_, _, err := deleteAt(t, server.URL)
			require.Error(t, err)
			asked, _ := server.got()
			require.Equal(t, []string{deletePath}, asked)
			require.True(t, unknownOutcome(err), "%v", err)
			require.False(t, resourcev2.IsWriteRefused(err), "%v", err)
		})
	}
}

// Without a read before it, the delete itself is what finds that the cluster cannot be reached.
func TestADeleteThatNeverLeftCarriesTheProof(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	server.Close()
	_, _, err := deleteAt(t, server.URL)
	require.Error(t, err)
	require.True(t, resourcev2.IsWriteRefused(err), "%v", err)
}

func TestHowLongADeleteWaitsForABusyServer(t *testing.T) {
	busy := func(seconds int) error { return apierrors.NewTooManyRequests("slow down", seconds) }
	lost := errors.New("read: connection reset by peer")
	noWait := &apierrors.StatusError{ErrStatus: metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonServerTimeout, Code: http.StatusTooManyRequests, Details: &metav1.StatusDetails{}}}
	const s = time.Second
	for name, c := range map[string]struct {
		answers []error // The last one repeats.
		// sent is when each request goes out, and the last may go up to spread earlier.
		sent    []time.Duration
		spread  time.Duration
		cancel  time.Duration
		err     error
		refused bool
	}{
		"as long as it names":                {answers: []error{busy(5), nil}, sent: []time.Duration{0, 5 * s}},
		"as often as fits":                   {answers: []error{busy(10)}, sent: []time.Duration{0, 10 * s, 20 * s, 30 * s}, refused: true},
		"what is left, and once more":        {answers: []error{busy(32), nil}, sent: []time.Duration{0, 30 * s}, spread: 2 * s},
		"what is left, and never twice":      {answers: []error{busy(32), busy(1)}, sent: []time.Duration{0, 30 * s}, spread: 2 * s, refused: true},
		"what is left after a wait":          {answers: []error{busy(25)}, sent: []time.Duration{0, 25 * s, 30 * s}, spread: 2 * s, refused: true},
		"less is left than the spread":       {answers: []error{busy(29)}, sent: []time.Duration{0, 29 * s, 30 * s}, spread: s, refused: true},
		"never without a wait":               {answers: []error{noWait, noWait, nil}, sent: []time.Duration{0, s, 2 * s}},
		"one login and no second":            {answers: []error{apierrors.NewUnauthorized("Unauthorized")}, sent: []time.Duration{0, 0}, refused: true},
		"a login, and then a wait":           {answers: []error{apierrors.NewUnauthorized("Unauthorized"), busy(5), nil}, sent: []time.Duration{0, 0, 5 * s}},
		"no time named":                      {answers: []error{busy(0)}, sent: []time.Duration{0}, refused: true},
		"the answer to the second is lost":   {answers: []error{busy(1), lost}, sent: []time.Duration{0, s}, err: lost},
		"a server error after the wait":      {answers: []error{busy(1), apierrors.NewServiceUnavailable("away")}, sent: []time.Duration{0, s}},
		"gone meanwhile":                     {answers: []error{busy(1), apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "native-name")}, sent: []time.Duration{0, s}, refused: true},
		"cancelled during the wait":          {answers: []error{busy(5)}, sent: []time.Duration{0}, cancel: 3 * s, err: context.Canceled, refused: true},
		"cancelled during the last long one": {answers: []error{busy(32)}, sent: []time.Duration{0}, cancel: 3 * s, err: context.Canceled, refused: true},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				began := time.Now()
				var sent []time.Duration
				backend := boundaryClient(boundaryObject("native-name", "selected"))
				backend.PrependReactor("delete", "pods", func(clienttesting.Action) (bool, runtime.Object, error) {
					answer := c.answers[min(len(sent), len(c.answers)-1)]
					sent = append(sent, time.Since(began))
					if len(sent) > 10 {
						return true, nil, errors.New("sent without end")
					}
					return true, nil, answer
				})
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if c.cancel != 0 {
					time.AfterFunc(c.cancel, cancel)
				}
				request := boundaryMutation(t, "delete")
				request.Reference.Incarnation = mutationToken("uid-1")
				_, err := NativeMutate(ctx, nil, backend, boundaryGVR, "Pod", true, []string{"delete"}, request, boundaryRepresentation())

				require.Len(t, sent, len(c.sent))
				last := len(sent) - 1
				require.Equal(t, c.sent[:last], sent[:last])
				require.LessOrEqual(t, sent[last], c.sent[last])
				require.GreaterOrEqual(t, sent[last], c.sent[last]-c.spread)
				if c.cancel != 0 {
					require.Equal(t, c.cancel, time.Since(began))
				}
				if final := c.answers[len(c.answers)-1]; final == nil {
					require.NoError(t, err)
					return
				}
				require.Error(t, err)
				if c.err != nil {
					require.ErrorIs(t, err, c.err)
				}
				require.Equal(t, c.refused, resourcev2.IsWriteRefused(err), "%v", err)
				require.Equal(t, !c.refused, unknownOutcome(err), "%v", err)
			})
		})
	}
}
