package resourcers

import (
	"fmt"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// The patches of the native actions that are one patch of the object they act on.
//
// The write of such an action and its dry run send the bytes one of these functions
// builds, so a preview cannot describe a change the write does not make. A new
// action that is one patch builds it here, and the write and the preview call it.
// Each patch is pinned to the incarnation the request names (nativeActionPatch).

// scalePatch is the patch of a scale action, and the replicas the request asks for.
func scalePatch(input resource.ActionRequest) ([]byte, int32, error) {
	params, err := nativeActionParams(input.Input)
	if err != nil {
		return nil, 0, err
	}
	replicas, err := nativeActionInteger(params["replicas"], 0, 2147483647)
	if err != nil {
		return nil, 0, fmt.Errorf("replicas: %w", err)
	}
	count := int32(replicas)
	return nativeActionPatch(input, fmt.Sprintf(`{"spec":{"replicas":%d}}`, count)), count, nil
}

// pausePatch is the patch of the pause and resume actions of a Deployment.
func pausePatch(input resource.ActionRequest, paused bool) []byte {
	return nativeActionPatch(input, fmt.Sprintf(`{"spec":{"paused":%t}}`, paused))
}

// suspendPatch is the patch of the suspend and resume actions of a CronJob.
func suspendPatch(input resource.ActionRequest, suspend bool) []byte {
	return nativeActionPatch(input, fmt.Sprintf(`{"spec":{"suspend":%t}}`, suspend))
}

// cordonPatch is the patch of the cordon and uncordon actions of a Node.
func cordonPatch(input resource.ActionRequest, unschedulable bool) []byte {
	return nativeActionPatch(input, fmt.Sprintf(`{"spec":{"unschedulable":%t}}`, unschedulable))
}

// rolloutRestartPatch is the patch of a rollout restart: the annotation kubectl sets
// on the pod template, with the time of the restart. A changed template starts the
// rollout.
func rolloutRestartPatch(input resource.ActionRequest, at time.Time) []byte {
	return nativeActionPatch(input, fmt.Sprintf(
		`{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"%s"}}}}}`,
		at.Format(time.RFC3339Nano),
	))
}
