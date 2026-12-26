package networker

import (
	"context"
	"errors"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/tools/portforward"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/utils"
	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	logging "github.com/omniviewdev/plugin-sdk/log"
	plugintypes "github.com/omniviewdev/plugin-sdk/pkg/types"
)

// podGoneError ends the tunnel to a pod that is gone. It is a lost connection too, so a workload goes on to its next pod.
type podGoneError struct{ why string }

func (e *podGoneError) Error() string { return e.why }
func (e *podGoneError) Unwrap() error { return portforward.ErrLostConnectionToPod }

var (
	errPodDeleted  = &podGoneError{why: "Pod deleted"}
	errPodFinished = &podGoneError{why: "Pod finished"}
)

// errNoPodAnswered is an answer that says yes and holds no pod, as of something in front of the API server. It says nothing of the pod.
var errNoPodAnswered = errors.New("the answer holds no pod")

// maxLoginBackoff is the longest pause between two logins that fail, for a forward that is used all the while. Each may open a browser.
const maxLoginBackoff = 10 * time.Minute

// podLife follows one pod. client-go opens no stream while nobody connects to the local port, so a tunnel to a pod that is gone looks
// like one that is idle: only the pod itself says it.
type podLife struct {
	pods  corev1client.PodInterface
	name  string
	clock reconnectClock
	// allowed says whether the connection may still run as the identity its clients were built under.
	allowed func() error
	// used tells that somebody connected to the local port.
	used <-chan struct{}
}

// lifeOf is the pod's life as the clients of its forward see it.
func lifeOf(clients *kubeauth.KubeClientBundle, connection *plugintypes.Connection, namespace, name string, used <-chan struct{}) podLife {
	return podLife{
		pods: clients.Clientset.CoreV1().Pods(namespace), name: name, clock: realClock{},
		allowed: func() error { return utils.RequireFileIdentity(connection) }, used: used,
	}
}

// whilePodLives runs a tunnel and ends it when its pod is gone, which is then the error. The pod is followed no longer than the tunnel runs.
func whilePodLives(ctx context.Context, log logging.Logger, life podLife, tunnel func(ctx context.Context) error) error {
	tunnelCtx, end := context.WithCancelCause(ctx)
	defer end(nil)
	go func() {
		if gone := safeCall(ctx, log, "port-forward pod watch", func() error { return life.end(tunnelCtx) }); errors.As(gone, new(*podGoneError)) {
			end(gone)
		}
	}()
	err := tunnel(tunnelCtx)
	var gone *podGoneError
	if errors.As(context.Cause(tunnelCtx), &gone) {
		log.Infow(ctx, "port-forward: the pod is gone", "reason", gone.why)
		return gone
	}
	return err
}

// end blocks until the pod is gone and says how, or answers nil when ctx ends or the pod may not be read. It reads the pod once and watches it from there.
// A watch that breaks is no end of the pod: it is read again, and only an API server that has no such pod, or another one of its name, says so.
func (l podLife) end(ctx context.Context) error {
	var uid types.UID
	delay, loginDelay := time.Second, time.Second
	for {
		if l.allowed() != nil {
			return nil
		}
		opened := l.clock.Now()
		err := l.follow(ctx, &uid)
		if errors.As(err, new(*podGoneError)) {
			return err
		}
		if ctx.Err() != nil || apierrors.IsForbidden(err) || pathRefused(err) {
			return nil
		}
		if loginFailed(err) {
			// Each request may run the login command of the kubeconfig, which may open a browser. Nobody is asked to sign in for a forward that nobody uses,
			// nor on each connection to one that is in use.
			select {
			case <-l.used:
			default:
			}
			select {
			case <-ctx.Done():
				return nil
			case <-l.used:
			}
			select {
			case <-ctx.Done():
				return nil
			case <-l.clock.After(loginDelay):
			}
			loginDelay = min(2*loginDelay, maxLoginBackoff)
			continue
		}
		if err == nil {
			loginDelay = time.Second
		}
		if l.clock.Now().Sub(opened) >= healthyTunnelThreshold {
			delay = time.Second
			continue
		}
		select {
		case <-ctx.Done():
			return nil
		case <-l.clock.After(delay):
		}
		delay = min(2*delay, maxReconnectBackoff)
	}
}

// follow reads the pod and watches it until the watch ends. uid is the pod that is followed, from the first read on.
func (l podLife) follow(ctx context.Context, uid *types.UID) error {
	pod, err := l.pods.Get(ctx, l.name, metav1.GetOptions{})
	if missing(err, corev1.Resource("pods"), l.name) {
		return errPodDeleted
	}
	if err != nil {
		return err
	}
	if pod.UID == "" {
		return errNoPodAnswered
	}
	if *uid == "" {
		*uid = pod.UID
	}
	if gone := goneBy(pod, *uid); gone != nil {
		return gone
	}
	stream, err := l.pods.Watch(ctx, metav1.ListOptions{
		FieldSelector:   fields.OneTermEqualSelector(metav1.ObjectNameField, l.name).String(),
		ResourceVersion: pod.ResourceVersion,
	})
	if err != nil {
		return err
	}
	defer stream.Stop()
	for event := range stream.ResultChan() {
		seen, ok := event.Object.(*corev1.Pod)
		if !ok {
			return apierrors.FromObject(event.Object)
		}
		if event.Type == watch.Deleted {
			if seen.UID == *uid {
				return errPodDeleted
			}
			continue
		}
		if gone := goneBy(seen, *uid); gone != nil {
			return gone
		}
	}
	return nil
}

// loginFailed says that a request had no login, or one that was refused. A good login that one path refuses is no such failure.
func loginFailed(err error) bool {
	return err != nil && !pathRefused(err) && (apierrors.IsUnauthorized(err) || diag.LoginFailed(err))
}

// pathRefused says that the cluster takes the login, and refuses it what was asked for: as a missing right does, though the answer is 401. client-go hands on
// the text alone of a tunnel that was refused, with its address before the refusal.
func pathRefused(err error) bool {
	if err == nil {
		return false
	}
	text := err.Error()
	return diag.ClassifyError(err, false).PathRefused || strings.HasPrefix(text, "error upgrading connection: ") && strings.HasSuffix(text, ": "+diag.PathRefused)
}

// missing says whether the API server answered that it has no such object. A proxy in front of it answers 404 too, for a path or a cluster it does not know.
func missing(err error, resource schema.GroupResource, name string) bool {
	var answer apierrors.APIStatus
	if !apierrors.IsNotFound(err) || apierrors.IsUnexpectedServerError(err) || !errors.As(err, &answer) {
		return false
	}
	details := answer.Status().Details
	return details != nil && details.Kind == resource.Resource && details.Group == resource.Group && details.Name == name
}

// goneBy says how the pod uid is gone, by what the API server has under its name.
func goneBy(pod *corev1.Pod, uid types.UID) error {
	switch {
	case pod.UID != uid:
		return errPodDeleted
	case pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed:
		return errPodFinished
	default:
		return nil
	}
}
