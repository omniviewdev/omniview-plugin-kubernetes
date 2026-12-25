package exec

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// debugPending stands in a Pod shell's `containerID` for a debug container that the page is about to add: the terminal is
// opened first, in the person's press, and the shell starts when the container runs. A runtime's ID is `scheme://value`.
const debugPending = "pending"

// debugAddLimit is the longest the host lets an addition take once a page asks for it: its question to the person
// (`confirmationTimeout`, 2 minutes, the line of questions included), its check of the person's access (`actionAccessDeadline`,
// 5 s) and the run itself (the deadline `debug-start` declares, 30 s). A Pod that has no such container by then gets none.
var debugAddLimit = 2*time.Minute + 5*time.Second + 30*time.Second

// debugRefusal are the words for an addition that was not made: the person said no, or may not, or it was never asked for.
type debugRefusal string

func (r debugRefusal) Error() string { return string(r) }

// waitForDebugShell waits until the debug container runs in the original Pod and answers its status. A container that is in the Pod is
// waited for with no bound: it ends with what the cluster says, with a refusal of the addition, or when the person closes the terminal. Its errors
// are the words the terminal says, which hold no text of the cluster's but a reason code.
func waitForDebugShell(ctx context.Context, client kubernetes.Interface, namespace, name, uid, container string, refused <-chan string, listed func(image string)) (corev1.ContainerStatus, error) {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	var none corev1.ContainerStatus
	absent := time.After(debugAddLimit)
	for {
		pod, err := client.CoreV1().Pods(namespace).Get(ctx, name, metav1.GetOptions{})
		switch {
		case ctx.Err() != nil:
			return none, ctx.Err()
		case apierrors.IsNotFound(err):
			return none, errors.New("The Pod no longer exists.") //nolint:staticcheck // A person reads this sentence in the terminal.
		case err != nil:
			return none, errors.New("The Pod could not be read, so no shell was opened.") //nolint:staticcheck // A person reads this sentence in the terminal.
		case string(pod.UID) != uid:
			return none, errors.New("The Pod was replaced. The debug container belonged to the Pod that is gone.") //nolint:staticcheck // A person reads this sentence in the terminal.
		case pod.DeletionTimestamp != nil || pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed:
			return none, errors.New("The Pod is ending, so no shell can open.") //nolint:staticcheck // A person reads this sentence in the terminal.
		}
		if slices.ContainsFunc(pod.Spec.EphemeralContainers, func(c corev1.EphemeralContainer) bool { return c.Name == container }) {
			if absent != nil && listed != nil {
				listed(debugImage(pod, container))
			}
			absent = nil
		}
		if status, err := debugShellStatus(pod, container); status != nil || err != nil {
			if err != nil {
				return none, err
			}
			return *status, nil
		}
		select {
		case <-ctx.Done():
			return none, ctx.Err()
		case words := <-refused:
			return none, debugRefusal(words)
		case <-absent:
			return none, debugRefusal("No debug container was added, so no shell was opened.")
		case <-ticker.C:
		}
	}
}

// debugShellStatus answers the status of the debug container once it runs, the words for one that cannot, and neither while
// it is on its way.
func debugShellStatus(pod *corev1.Pod, container string) (*corev1.ContainerStatus, error) {
	for i := range pod.Status.EphemeralContainerStatuses {
		status := &pod.Status.EphemeralContainerStatuses[i]
		if status.Name != container {
			continue
		}
		if ended := status.State.Terminated; ended != nil {
			return nil, fmt.Errorf("The debug container ended before a shell could open (%s, exit %d). The image may have no sh.", safeContainerReason(ended.Reason), ended.ExitCode) //nolint:staticcheck // A person reads this sentence in the terminal.
		}
		if status.State.Running != nil && status.ContainerID != "" {
			return status, nil
		}
		if waiting := status.State.Waiting; waiting != nil {
			switch waiting.Reason {
			case "", "ContainerCreating", "PodInitializing":
			case "ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ImageInspectError", "RegistryUnavailable":
				return nil, fmt.Errorf("The image %q could not be pulled. Check its name, and that the cluster can reach the registry.", debugImage(pod, container)) //nolint:staticcheck // A person reads this sentence in the terminal.
			default:
				return nil, fmt.Errorf("The debug container could not start (%s). The image may have no sh.", safeContainerReason(waiting.Reason)) //nolint:staticcheck // A person reads this sentence in the terminal.
			}
		}
	}
	return nil, nil
}

func debugImage(pod *corev1.Pod, container string) string {
	for i := range pod.Spec.EphemeralContainers {
		if pod.Spec.EphemeralContainers[i].Name == container {
			return pod.Spec.EphemeralContainers[i].Image
		}
	}
	return ""
}
