package resourcers

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

// The patches of the native actions that are one patch of the object they act on.
//
// The write of such an action and its dry run send the bytes one of these functions
// builds, so a preview cannot describe a change the write does not make. A new
// action that is one patch builds it here, and the write and the preview call it.
// The body of a patch is a JSON object that sets what the action changes and has no
// metadata member of its own: what the patch is conditional on is added to the
// metadata when it is sent (pinnedPatch).

// nativePatch is the patch of an action: the JSON object that sets what the action
// changes, and the incarnation and resource version the request pins the patch to.
type nativePatch struct {
	body        string
	incarnation *string
	revision    *string
}

func newNativePatch(request resource.ActionRequest, body string) nativePatch {
	return nativePatch{body: body, incarnation: request.Reference.Incarnation, revision: request.ExpectedRevision}
}

// write is the patch a run sends: the body, pinned to the incarnation the request
// names and, when the request brings the revision of a preview, to that resource
// version, which the cluster checks as part of the write. A run that brings none
// makes the change that was asked on the object as it is.
func (p nativePatch) write() []byte {
	version := ""
	if p.revision != nil {
		version = *p.revision
	}
	return pinnedPatch(p.incarnation, version, p.body)
}

// refusedAsConflict says that the cluster answered a conflict, which is true of an
// object that moved and of a webhook that answers one of its own.
const refusedAsConflict = "The cluster refused the change as a conflict. Nothing was written."

// unconfirmedWriteMessage is what a run says when its patch may have been stored and
// no answer said so.
const unconfirmedWriteMessage = "The cluster may have accepted the change, but did not confirm it."

// pinnedWriteError is the error of the write of a patch. One that was pinned to a
// revision and is refused as a conflict wrote nothing: that is said in the plugin's
// words, with no version and none of the cluster's, and the cause is kept for logs
// and spans. Any other failure that does not prove the cluster rejected the patch
// leaves the outcome unknown, which unconfirmed says (classifyKubeWriteError).
func pinnedWriteError(input resource.ActionRequest, attempt *kubeauth.ResourceWriteAttempt, err error, unconfirmed string) error {
	if input.ExpectedRevision != nil && apierrors.IsConflict(err) {
		return writeoutcome.Mark(err, &resource.ResourceOperationError{Code: "CONFLICT", Message: refusedAsConflict, Err: err})
	}
	return classifyKubeWriteError(attempt, err, unconfirmed)
}

// dryRun is the patch a preview sends: the patch of a run, and the resource version
// of the object the preview read. The cluster refuses it as a conflict when the object
// has changed since the read, so what it answers is always the result of this patch on
// the object that was read, and a preview never describes a change to an object that
// is no longer the one the change is made to. A version that is empty is no condition.
func (p nativePatch) dryRun(resourceVersion string) []byte {
	return pinnedPatch(p.incarnation, resourceVersion, p.body)
}

// paths are the paths of the object that the patch sets, as JSON Pointers. The
// incarnation and the version a patch is pinned to are conditions of it, and are not
// among them.
func (p nativePatch) paths() ([]string, error) {
	return patchedPaths([]byte(p.body))
}

// pinnedPatch is the body of a patch with the conditions it carries in its metadata:
// the UID of the incarnation it is for, and the resource version it is for. A cluster
// that finds a condition false refuses the patch, and a patch with no condition is its
// body.
func pinnedPatch(incarnation *string, resourceVersion, body string) []byte {
	if incarnation == nil && resourceVersion == "" {
		return []byte(body)
	}
	var pins []string
	if incarnation != nil {
		uid, _ := json.Marshal(*incarnation)
		pins = append(pins, `"uid":`+string(uid))
	}
	if resourceVersion != "" {
		version, _ := json.Marshal(resourceVersion)
		pins = append(pins, `"resourceVersion":`+string(version))
	}
	return []byte(`{"metadata":{` + strings.Join(pins, ",") + `},` + body[1:])
}

// patchedPaths are the paths, as JSON Pointers and in order, of what a patch sets: the
// leaves of its JSON object. A list is one leaf, as it is one value of the object.
func patchedPaths(patch []byte) ([]string, error) {
	var document any
	if err := json.NewDecoder(bytes.NewReader(patch)).Decode(&document); err != nil {
		return nil, fmt.Errorf("failed to read the paths a patch sets: %w", err)
	}
	object, isObject := document.(map[string]any)
	if !isObject {
		return nil, errors.New("a patch is a JSON object")
	}
	var paths []string
	for name, value := range object {
		paths = appendSetPaths(paths, "/"+pointerEscaper.Replace(name), value)
	}
	slices.Sort(paths)
	return paths, nil
}

func appendSetPaths(paths []string, path string, value any) []string {
	object, isObject := value.(map[string]any)
	if !isObject || len(object) == 0 {
		return append(paths, path)
	}
	for name, member := range object {
		paths = appendSetPaths(paths, path+"/"+pointerEscaper.Replace(name), member)
	}
	return paths
}

// scalePatch is the patch of a scale action, and the replicas the request asks for.
func scalePatch(input resource.ActionRequest) (nativePatch, int32, error) {
	params, err := nativeActionParams(input.Input)
	if err != nil {
		return nativePatch{}, 0, err
	}
	replicas, err := nativeActionInteger(params["replicas"], 0, 2147483647)
	if err != nil {
		return nativePatch{}, 0, fmt.Errorf("replicas: %w", err)
	}
	count := int32(replicas)
	return newNativePatch(input, fmt.Sprintf(`{"spec":{"replicas":%d}}`, count)), count, nil
}

// pausePatch is the patch of the pause and resume actions of a Deployment.
func pausePatch(input resource.ActionRequest, paused bool) nativePatch {
	return newNativePatch(input, fmt.Sprintf(`{"spec":{"paused":%t}}`, paused))
}

// suspendPatch is the patch of the suspend and resume actions of a CronJob.
func suspendPatch(input resource.ActionRequest, suspend bool) nativePatch {
	return newNativePatch(input, fmt.Sprintf(`{"spec":{"suspend":%t}}`, suspend))
}

// cordonPatch is the patch of the cordon and uncordon actions of a Node.
func cordonPatch(input resource.ActionRequest, unschedulable bool) nativePatch {
	return newNativePatch(input, fmt.Sprintf(`{"spec":{"unschedulable":%t}}`, unschedulable))
}

// restartedAtMarker is what a preview says a restart sets the annotation to. A restart
// sets the time it runs at, which no preview knows: a preview that carried the time it
// was made at would differ from the preview made a moment later, and from the run, and
// a host that compares one preview with another could not tell the passing of time from
// a change of the cluster. The marker is the same on every preview, and it is no time.
const restartedAtMarker = "set when the restart runs"

// rolloutRestartPatch is the patch of a rollout restart: the annotation kubectl sets
// on the pod template, with the time of the restart. A changed template starts the
// rollout. The run passes the time it runs at, and a preview passes restartedAtMarker.
func rolloutRestartPatch(input resource.ActionRequest, restartedAt string) nativePatch {
	value, _ := json.Marshal(restartedAt)
	return newNativePatch(input, `{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":`+string(value)+`}}}}}`)
}
