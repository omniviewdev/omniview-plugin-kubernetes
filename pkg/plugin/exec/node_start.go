package exec

import (
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

// attachGrace is how long a start waits for the tab's first resize, which says that the host has attached: a caller that sends none is not waited for longer.
// debugPodTimeout is how long it waits for the Pod to run, reading it every debugPodPoll. A test shortens them.
var (
	attachGrace     = 2 * time.Second
	debugPodTimeout = 60 * time.Second
	debugPodPoll    = 500 * time.Millisecond
)

// liveShells holds the Pods of the shells this process runs, of any window: the sweep leaves them to their deadline. Each has a
// channel that is closed when its Pod has been deleted or the delete has failed.
var liveShells sync.Map

// A start that fails shows one label, never a sentence. The label is read here from the server's own words and from the Pod's status:
// remoteerr.Sanitize drops the words, and nothing else carries them on.

// createLabel names why the API server did not take the Pod. A 403 is RBAC when the authorizer says it ("cannot create resource"),
// and admission otherwise: PodSecurity, a webhook, a quota.
func createLabel(err error, namespace, image string) string {
	switch {
	case apierrors.IsNotFound(err):
		return "No namespace · " + namespace
	case apierrors.IsForbidden(err) && strings.Contains(err.Error(), "cannot create resource"):
		return "Not allowed · pods in " + namespace
	case apierrors.IsForbidden(err):
		return "Blocked by policy · " + namespace
	}
	return "Did not start · " + image
}

// podStart reads what the Pod says about its start: a label once it cannot start, or the container once that runs. Exit 127 with nsenter
// saying "/bin/bash" is a node without it; the message is the log's tail, which terminationMessagePolicy FallbackToLogsOnError puts there.
func podStart(pod *corev1.Pod, image string) (label string, running *corev1.ContainerStatus) {
	for _, c := range pod.Status.ContainerStatuses {
		switch t, w := c.State.Terminated, c.State.Waiting; {
		case t != nil && t.ExitCode == 127 && strings.Contains(t.Message, "/bin/bash"):
			return "No /bin/bash on node", nil
		case t != nil:
			return "Did not start · " + image, nil
		case w != nil && (w.Reason == "ErrImagePull" || w.Reason == "ImagePullBackOff" || w.Reason == "InvalidImageName"):
			return "Image not pulled · " + image, nil
		case c.State.Running != nil:
			running = &c
		}
	}
	if pod.Status.Phase == corev1.PodFailed { // an eviction or a deadline leaves no container that ended
		return "Did not start · " + image, nil
	}
	return "", running
}

// nodeReady reports the Node's Ready condition; a Node that has not reported one is not ready.
func nodeReady(node *corev1.Node) bool {
	for _, c := range node.Status.Conditions {
		if c.Type == corev1.NodeReady {
			return c.Status == corev1.ConditionTrue
		}
	}
	return false
}
