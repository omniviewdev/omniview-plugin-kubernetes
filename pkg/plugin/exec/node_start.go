package exec

import (
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/diag"
)

// attachGrace is how long a start waits for the tab's first resize, which says that the host has attached: a caller that sends none is not waited for longer.
// debugPodTimeout is how long it waits for the Pod to run, reading it every debugPodPoll. A test shortens them.
var (
	attachGrace     = 2 * time.Second
	debugPodTimeout = 60 * time.Second
	debugPodPoll    = 500 * time.Millisecond
	// A create whose answer was lost can still be on its way: its Pod is looked for, first after lostPodPause and then ever more seldom. After
	// lostPodFor the person is told.
	lostPodFor   = 2 * time.Minute
	lostPodPause = 500 * time.Millisecond
	// lostRecordFor is how long a Pod that is not there is no proof that its create came to nothing, and so how long it is looked for.
	lostRecordFor = 10 * time.Minute
)

// liveShells holds the Pods of the shells this process runs, of any window: the sweep leaves them to their deadline. Each has a
// channel that is closed when its Pod has been deleted or the delete has failed.
var liveShells sync.Map

// A start that fails shows one line: a label of this plugin's, or, where the API server refused the Pod, why, by the rule of every refusal (diag/sentence.go), which repeats
// no free text of the server's. The line is made here from the server's answer and from the Pod's status: remoteerr.Sanitize drops the words, and nothing else carries
// them on.

// createLine says why the API server did not take the Pod. A 403 is a missing right when the authorizer says so, and a rule's refusal otherwise: PodSecurity, a webhook,
// a quota.
func createLine(err error, namespace, image string) string {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return "Did not start · " + image
	}
	said := status.Status()
	if denial, denied := diag.Refuser(said.Message); denied && (said.Code == 400 || said.Code == 403 || said.Code == 422) {
		return denial
	}
	switch {
	case apierrors.IsNotFound(err):
		return "No namespace · " + namespace
	case said.Code == 422:
		return diag.InvalidSentence(said.Details)
	case said.Code == 403 && diag.RuleRefusal(said.Message):
		return diag.OwnSentence(said.Message, diag.RefusedRequest, diag.KnownForbidden, diag.PodSecurityForm)
	case said.Code == 403:
		return "Not allowed · pods in " + namespace
	}
	return "Did not start · " + image
}

// statusReason is a reason of a Pod's status that is a word, and not a text.
var statusReason = regexp.MustCompile(`^[A-Za-z0-9.]{1,63}$`)

// podStart reads what the Pod says about its start: a label once it cannot start, or the container once that runs. Exit 127 with nsenter
// saying "/bin/bash" is a node without it; the message is the log's tail, which terminationMessagePolicy FallbackToLogsOnError puts there.
func podStart(pod *corev1.Pod, image string) (label string, running *corev1.ContainerStatus) {
	// A Pod that the node did not take, or took back, says why in one word of the kubelet's (OutOfcpu, NodeAffinity, Evicted). The message beside it is free text.
	if pod.Status.Phase == corev1.PodFailed && statusReason.MatchString(pod.Status.Reason) {
		return "Did not start · " + pod.Status.Reason, nil
	}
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
