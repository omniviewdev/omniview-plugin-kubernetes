package exec

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	typedcorev1 "k8s.io/client-go/kubernetes/typed/core/v1"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/activity"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// alerts is where the person is told of a Pod that stays, when no terminal is there to say it. Register sets it.
var alerts interface {
	UpsertAlert(context.Context, activity.AlertRequest) (activity.Record, error)
	ResolveAlert(context.Context, activity.ResolveAlertRequest) (activity.Record, error)
}

// FinishNodeShells waits, until ctx ends, for the deletes of the Node shells' Pods. The process ends with it: main calls it
// when the plugin has been told to stop.
func FinishNodeShells(ctx context.Context) {
	liveShells.Range(func(_, tried any) bool {
		select {
		case <-tried.(chan struct{}):
			return true
		case <-ctx.Done():
			return false
		}
	})
}

// sweeping lets one sweep of the records run at a time.
var sweeping sync.Mutex

// SweepLeftNodeShells removes, in the background, the Node shell Pods of a connection that a shell left behind: a quit, a
// killed plugin or a lost cluster. It is told of every connection that starts, and asks the cluster only for the Pods that
// the store records for it.
func SweepLeftNodeShells(ctx context.Context, connection types.Connection, native *clients.ClientSet) {
	pods := native.KubeClient.CoreV1()
	// The sweep outlives the start of the connection; the clients' own requests end when the connection stops.
	ctx = context.WithoutCancel(ctx)
	go lookForLeft(ctx, connection.ID, pods)
}

// lookForLeft sweeps, and once more when a record is old enough that a Pod that is not there never came. Until then its create may be on
// its way, or the search of the connection before may hold it. A connection that ended meanwhile refuses the request, and the next one looks.
func lookForLeft(ctx context.Context, connection string, pods typedcorev1.PodsGetter) {
	for {
		sweep, cancel := context.WithTimeout(ctx, 30*time.Second)
		if err := sweepLeft(sweep, connection, pods); err != nil {
			logging.Default().Warnw(sweep, "node debug pod left behind was not removed", diag.ClassifyError(err, false).LogFields()...)
		}
		cancel()
		again, ok := nextLook(connection)
		if !ok {
			return
		}
		time.Sleep(time.Until(again))
	}
}

// nextLook is when the first record of the connection whose create was lost can be judged, if that is still to come.
func nextLook(connection string) (first time.Time, ok bool) {
	records, _ := recordedShells() // the sweep reported what cannot be read
	for _, shell := range records {
		at := shell.Created.Add(lostRecordFor + lostRecordFor/20) // a search that still runs has ended by then
		if shell.Connection == connection && shell.UID == "" && time.Now().Before(at) && (!ok || at.Before(first)) {
			first, ok = at, true
		}
	}
	return first, ok
}

// sweepLeft deletes the recorded Pods of a connection whose shell is over. One that cannot be deleted stays recorded, for the next connect.
// A record older than debugPodStale goes, whatever its connection or machine: its deadline has ended the Pod.
func sweepLeft(ctx context.Context, connection string, pods typedcorev1.PodsGetter) error {
	sweeping.Lock()
	defer sweeping.Unlock()
	records, err := recordedShells()
	var failed []error
	if err != nil {
		failed = append(failed, err)
	}
	for _, shell := range records {
		if shell.Connection == connection && shell.over() {
			failed = append(failed, removeLeft(ctx, pods.Pods(shell.Namespace), shell))
		}
		if time.Since(shell.Created) > debugPodStale {
			failed = append(failed, gone(ctx, shell.Name))
		}
	}
	return errors.Join(failed...)
}

// removeLeft deletes one recorded Pod, pinned to its UID, so that another of the same name is never taken. A record without a
// UID is of a create whose answer was lost: the Pod is read, and must be a Node shell's by its labels.
func removeLeft(ctx context.Context, pods typedcorev1.PodInterface, shell shellRecord) error {
	uid := shell.UID
	if uid == "" {
		pod, err := pods.Get(ctx, shell.Name, metav1.GetOptions{})
		switch {
		case apierrors.IsNotFound(err) && time.Since(shell.Created) < lostRecordFor:
			return nil // Its create may be on its way yet. A later connect looks again.
		case apierrors.IsNotFound(err):
			return gone(ctx, shell.Name)
		case apierrors.IsForbidden(err) && time.Since(shell.Created) >= lostRecordFor:
			// Nobody here can learn more, and a Pod that no shell came to has ended itself. The alert ends with that.
			mayStay(ctx, shell, "Not known whether a Pod is left on node "+shell.Node)
			return gone(ctx, shell.Name)
		case err != nil:
			return err // Nobody saw a Pod, so none is called left.
		case pod.Labels["app.kubernetes.io/managed-by"] != "omniview" || pod.Labels[nodeShellLabel] != "true":
			return gone(ctx, shell.Name)
		}
		uid = string(pod.UID)
	}
	switch err := pods.Delete(ctx, shell.Name, deletePinned(uid)); {
	case err == nil:
		logging.Default().Info(ctx, "removed a node debug pod that was left behind",
			logging.String("pod", shell.Name), logging.String("node", shell.Node))
		return gone(ctx, shell.Name)
	case apierrors.IsNotFound(err), apierrors.IsConflict(err): // the Pod is gone, or another has its name
		return gone(ctx, shell.Name)
	case apierrors.IsForbidden(err) && goneAlready(ctx, pods, shell.Name, uid):
		return gone(ctx, shell.Name)
	default:
		return stays(ctx, shell, err)
	}
}

// goneAlready reports that the Pod of this UID is not there, for a delete that was forbidden: the API server refuses one
// before it looks for the Pod.
func goneAlready(ctx context.Context, pods typedcorev1.PodInterface, name, uid string) bool {
	pod, err := pods.Get(ctx, name, metav1.GetOptions{})
	return apierrors.IsNotFound(err) || err == nil && string(pod.UID) != uid
}

// deletePinned deletes at once, and only the Pod of this UID when it is known.
func deletePinned(uid string) metav1.DeleteOptions {
	options := metav1.DeleteOptions{GracePeriodSeconds: new(int64)}
	if uid != "" {
		options.Preconditions = &metav1.Preconditions{UID: (*k8stypes.UID)(&uid)}
	}
	return options
}

// gone drops the record of a Pod that is not there any more.
func gone(ctx context.Context, name string) error {
	err := forgetShell(name)
	if alerts != nil {
		_, _ = alerts.ResolveAlert(ctx, activity.ResolveAlertRequest{Key: alertKey(name), ObservedAt: time.Now().UTC().Format(time.RFC3339Nano)})
	}
	return err
}

// stays reports a Pod that could not be removed. A refusal does not pass by itself, so the person is told.
func stays(ctx context.Context, shell shellRecord, err error) error {
	if apierrors.IsForbidden(err) && alerts != nil {
		_, alertErr := alerts.UpsertAlert(ctx, activity.AlertRequest{
			Spec: activity.Spec{Severity: "warning", Presentation: resourcev2.ActivityPresentation{
				Title: "Privileged Pod left on node " + shell.Node,
				Message: "Omniview made this node shell Pod and is not allowed to delete it. Remove it with: " +
					shell.removal(),
			}},
			Key:        alertKey(shell.Name),
			ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
		})
		return errors.Join(err, alertErr)
	}
	return err
}

// mayStay tells of a Pod that nobody saw.
func mayStay(ctx context.Context, shell shellRecord, title string) {
	if alerts == nil {
		return
	}
	_, _ = alerts.UpsertAlert(ctx, activity.AlertRequest{
		Spec: activity.Spec{Severity: "warning", Presentation: resourcev2.ActivityPresentation{
			Title:   title,
			Message: "Remove it with: " + shell.removal(),
		}},
		Key:        alertKey(shell.Name),
		ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
	})
}

func alertKey(name string) string { return "node-shell-left/" + name }

// removal is the command that removes the Pod, for a terminal of any context.
func (s shellRecord) removal() string {
	command := "kubectl"
	if s.Context != "" {
		command += " --context '" + strings.ReplaceAll(s.Context, "'", `'\''`) + "'"
	}
	return command + " delete pod " + s.Name + " -n " + s.Namespace
}
