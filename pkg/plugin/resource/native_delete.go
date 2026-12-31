package resource

import (
	"context"
	"errors"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/limit"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/plugin/resource/resourcers"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

const (
	// busyDeleteLimit is how long after its first request a delete is still sent again to a server that is busy. The answer to
	// the last one can take longer.
	busyDeleteLimit = 30 * time.Second
	// busyDeleteSpread is the time before that limit over which the last tries of the deletes that wait together are spread.
	busyDeleteSpread = 2 * time.Second
	// deleteClockSlack is how far the clock on the wall may be corrected while a delete waits.
	deleteClockSlack = 5 * time.Second
	// deleteSilence is how long the deletes of a connection that wait together stay without any answer. A host takes the server
	// for gone after 10 s, and sends nothing more of a batch.
	deleteSilence = 8 * time.Second
	// untouchedPodLimit bounds the look at a Pod whose delete was refused.
	untouchedPodLimit = 3 * time.Second
	// deletedUnread is what the record of a delete says that was sent without a read before it.
	deletedUnread = "The object was not read before it was deleted, so this record holds nothing of it"
)

// deleteClock is the time of a delete. A test that sleeps has its own.
var deleteClock limit.Clock

// deletesKey holds the deletes that are under way with the client of a request (clients.Deletes).
type deletesKey struct{}

// nativeDelete deletes the object that the request names. One that names the incarnation and no version means this object at
// whatever version it is by now: it is one request, and the API server holds it to the UID. Any other is pinned to what a read
// before it finds.
func nativeDelete(ctx context.Context, resource dynamic.ResourceInterface, gvr schema.GroupVersionResource, namespaced bool, namespace string, request resourcev2.MutationRequest, representation resourcev2.Representation) (resourcev2.Record, error) {
	grace, err := nativeDeleteGrace(request.Input)
	if err != nil {
		return resourcev2.Record{}, err
	}
	name, incarnation := request.Reference.Address.ID, request.Reference.Incarnation
	var record resourcev2.Record
	var preconditions metav1.Preconditions
	if incarnation != nil && request.ExpectedRevision == nil {
		uid := types.UID(*incarnation)
		preconditions.UID = &uid
		record = resourcev2.Record{
			Reference:      request.Reference,
			Body:           resourcev2.Value{Kind: "map", Map: map[string]resourcev2.Value{}},
			Representation: representation,
			Coverage:       resourcev2.Coverage{Kind: "partial", Paths: []string{}, Reason: deletedUnread},
		}
	} else {
		object, err := resource.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return resourcev2.Record{}, err
		}
		if incarnation != nil && string(object.GetUID()) != *incarnation {
			return resourcev2.Record{}, resourcev2.NewError("RESET_REQUIRED", "Kubernetes object incarnation changed")
		}
		if request.ExpectedRevision != nil && object.GetResourceVersion() != *request.ExpectedRevision {
			return resourcev2.Record{}, resourcev2.NewError("CONFLICT", "Kubernetes object revision changed")
		}
		if record, err = nativeRecord(object, gvr, request.Reference.Address, namespaced, namespace, representation, nil); err != nil {
			return resourcev2.Record{}, err
		}
		uid, revision := object.GetUID(), object.GetResourceVersion()
		if uid == "" || revision == "" {
			return resourcev2.Record{}, resourcev2.NewError("UNAVAILABLE", "Kubernetes delete requires an observed UID and resource version")
		}
		preconditions.UID, preconditions.ResourceVersion = &uid, &revision
	}
	pod := gvr.Group == "" && gvr.Resource == "pods"
	err = deleteWhenServed(ctx, pod, func() error {
		return resource.Delete(ctx, name, metav1.DeleteOptions{Preconditions: &preconditions, GracePeriodSeconds: grace})
	})
	switch {
	case err == nil:
		return record, nil
	case resourcev2.IsWriteRefused(err): // The sends brought the proof, which a mark of an unknown outcome would take away.
	case pod && saysNothingOfPod(err, name) && !untouchedPod(ctx, resource, name, *preconditions.UID):
		err = writeoutcome.Unknown(resourcers.CutWriteError(err))
	default:
		err = writeoutcome.Mark(err, resourcers.CutWriteError(err))
	}
	if incarnation != nil && replacedObject(err) {
		return resourcev2.Record{}, &resourcev2.ResourceOperationError{Err: err, Code: "RESET_REQUIRED", Title: "Object replaced", Message: "The object was replaced: another one has its name now. It was not deleted."}
	}
	return resourcev2.Record{}, refusedDelete(err)
}

// deleteWhenServed sends a delete, and sends it again as long as the API server answers that it is too busy (429) and names a
// time to wait. That answer proves that nothing was deleted; after any other, a lost one or a 503 among them, the delete may
// have been made, so it is never sent again. A webhook can answer 429 too, which proves nothing of a Pod (saysNothingOfPod).
// Where the time named is longer than what is left of the limit, it waits for what is left and tries once more.
//
// A login that the server takes no more (401) proves the same. The gate of the connection has a new one made then, so the
// delete is sent once more, and where there is none the gate refuses it.
//
// None is sent again to a person who no longer expects it: after the limit on the wall, or where that clock was set back.
func deleteWhenServed(ctx context.Context, pod bool, send func() error) error {
	deletes, _ := ctx.Value(deletesKey{}).(*clients.Deletes)
	if deletes == nil {
		deletes = new(clients.Deletes) // It is alone.
	}
	defer deletes.Begin()()
	began, onWall := time.Now(), deleteClock.Now()
	end := began.Add(busyDeleteLimit)
	// What a wait is measured with stands still while the computer sleeps.
	late := func() bool {
		passed := deleteClock.Now().Sub(onWall)
		return passed > busyDeleteLimit+deleteClockSlack || passed < time.Since(began)-deleteClockSlack
	}
	for last, signedIn := false, false; ; {
		unsent := writeoutcome.Unsent(ctx)
		err := send()
		if err == nil {
			return nil
		}
		if !writeoutcome.Refused(err) {
			if unsent() {
				return resourcev2.WriteRefused(err) // Nor did a request before this one delete anything.
			}
			return err
		}
		if apierrors.IsUnauthorized(err) && refusedLogin(err) && !cluster.PathRefused(err) && !signedIn && !unsent() && ctx.Err() == nil && !late() {
			signedIn = true
			continue
		}
		seconds, named := apierrors.SuggestsClientDelay(err)
		left := time.Until(end)
		if last || !named || !apierrors.IsTooManyRequests(err) || pod && saidByWebhook(err) || left <= 0 {
			return err
		}
		wait := time.Duration(max(seconds, 1)) * time.Second
		if last = wait > left; last {
			wait = left - rand.N(min(busyDeleteSpread, left))
		}
		// Each request so far was refused, so nothing was deleted.
		for due := time.Now().Add(wait); ; {
			rest := time.Until(due)
			if rest <= 0 {
				break
			}
			giveUp, again := deletes.Silent(deleteSilence)
			if giveUp {
				return stillBusy(err)
			}
			select {
			case <-ctx.Done():
				return resourcev2.WriteRefused(ctx.Err())
			case <-time.After(min(rest, again)):
			}
		}
		if ctx.Err() != nil {
			return resourcev2.WriteRefused(ctx.Err())
		}
		if late() {
			return stillBusy(err)
		}
	}
}

// stillBusy is the end of a delete that waited, and whose requests were all refused with err.
func stillBusy(err error) error {
	return resourcev2.WriteRefused(&resourcev2.ResourceOperationError{Err: err, Code: "RESOURCE_LIMIT", Title: "Server busy", Message: "The server is busy. Nothing was deleted."})
}

// saysNothingOfPod reports a refusal that does not prove by itself that a Pod was left alone. Where no time is left for it,
// whatever grace was asked, the API server marks it as going away and then asks its webhooks and policies once more, and these
// refuse with nearly any code. What comes before they are asked is proof: a server that is busy, a login that it does not
// take, a right that the person does not have, and another object or version under the name.
func saysNothingOfPod(err error, name string) bool {
	if !writeoutcome.Refused(err) || refusedLogin(err) || replacedObject(err) {
		return false
	}
	if _, hidden := writeoutcome.Said(err); hidden {
		return true
	}
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false // The plugin's own refusal.
	}
	message := status.Status().Message
	switch status.Status().Code {
	case http.StatusNotFound:
		return false
	case http.StatusForbidden: // The words of a policy are not of a user.
		return !strings.HasPrefix(message, `pods "`+name+`" is forbidden: User "`)
	case http.StatusConflict: // It compares the versions before it writes anything.
		return saidByWebhook(err) || !strings.Contains(message, "the ResourceVersion in the precondition (")
	case http.StatusTooManyRequests:
		return saidByWebhook(err)
	}
	return true
}

// untouchedPod reads a Pod once after its delete was refused, and says whether it is the same and not going away.
func untouchedPod(ctx context.Context, resource dynamic.ResourceInterface, name string, uid types.UID) bool {
	ctx, cancel := context.WithTimeout(ctx, untouchedPodLimit)
	defer cancel()
	object, err := resource.Get(ctx, name, metav1.GetOptions{})
	return err == nil && object.GetUID() == uid && object.GetDeletionTimestamp() == nil
}

// refusedLogin reports a 401 of the login itself: the API server's own sentence, also where the connection's gate hides it, or
// a gate that is closed and sent nothing. A webhook and a policy can answer 401 in their own words.
func refusedLogin(err error) bool {
	const unauthorized = "Unauthorized"
	if said, hidden := writeoutcome.Said(err); hidden {
		return said == unauthorized
	}
	var status apierrors.APIStatus
	return apierrors.IsUnauthorized(err) && errors.As(err, &status) && (status.Status().Message == unauthorized || status.Status().Message == kubeauth.LoginExpired)
}

// saidByWebhook reports a refusal in the words of an admission webhook.
func saidByWebhook(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status) && strings.HasPrefix(status.Status().Message, `admission webhook "`)
}

// replacedObject reports the API server's refusal of a delete whose UID is not the one of the object that has the name. It says
// so with the reason of every conflict, and in one of two sentences: of its registry, and of its storage for an object that was
// replaced a moment ago. The second begins with a small letter for a CustomResourceDefinition, since Kubernetes 1.37.
func replacedObject(err error) bool {
	if !apierrors.IsConflict(err) || saidByWebhook(err) {
		return false
	}
	message := err.Error()
	return strings.Contains(message, "the UID in the precondition (") || strings.Contains(message, "recondition failed: UID in precondition: ")
}

func nativeDeleteGrace(input resourcev2.Value) (*int64, error) {
	if input.Kind == "null" {
		return nil, nil
	}
	if input.Kind != "map" {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Delete input must be an options object or null")
	}
	for key := range input.Map {
		if key != "gracePeriodSeconds" {
			return nil, resourcev2.NewError("INVALID_REQUEST", "Unknown Kubernetes delete option")
		}
	}
	value, present := input.Map["gracePeriodSeconds"]
	if !present {
		return nil, nil
	}
	if value.Kind != "int64" {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Delete gracePeriodSeconds must be an exact int64")
	}
	seconds, err := strconv.ParseInt(value.Int, 10, 64)
	if err != nil || seconds < 0 {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Delete gracePeriodSeconds must be nonnegative")
	}
	return &seconds, nil
}
