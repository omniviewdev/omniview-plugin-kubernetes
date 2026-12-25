package exec

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"io"
	"os"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	logging "github.com/omniviewdev/plugin-sdk/log"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	pluginutils "github.com/omniviewdev/plugin-sdk/pkg/utils"
	"github.com/omniviewdev/plugin-sdk/settings"
)

// nodeShellOwnerLabel names the installation that made a Node shell's Pod, so that it can remove the ones it left behind.
const nodeShellOwnerLabel = "omniview/node-shell-owner"

// ownerID is this installation's value of nodeShellOwnerLabel, and empty while it has none. Register sets how it is read,
// which is done at the first use: a plugin that is only asked to describe itself writes nothing.
var ownerID = func() string { return "" }

// readInstallationID reads the id that the plugin's store keeps, and makes it when there is none. A store that cannot be
// read or written gives no id: no Pod is then known as this installation's, and none is taken for it.
func readInstallationID() string {
	file, err := pluginutils.GetStore("node-shell-owner", pluginid.ID)
	if err != nil {
		logging.Default().Named("exec").Warnw(context.Background(), "node shell owner id unavailable", diag.ClassifyError(err, false).LogFields()...)
		return ""
	}
	defer func() { _ = file.Close() }()
	return installationID(file)
}

func installationID(file *os.File) string {
	var id [16]byte
	text := make([]byte, hex.EncodedLen(len(id)))
	if _, err := io.ReadFull(file, text); err == nil {
		if _, err = hex.Decode(id[:], text); err == nil {
			return string(text)
		}
	}
	_, _ = rand.Read(id[:])
	hex.Encode(text, id[:])
	if _, err := file.WriteAt(text, 0); err != nil {
		return ""
	}
	return string(text)
}

// owedShells counts the Node shell Pods that this process has asked for and has not yet tried to delete.
var owedShells sync.WaitGroup

// FinishNodeShells waits, until ctx ends, for the deletes of the Node shells' Pods. The process ends with it: main calls it
// when the plugin has been told to stop.
func FinishNodeShells(ctx context.Context) {
	done := make(chan struct{})
	go func() {
		owedShells.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// SweepLeftNodeShells removes, in the background, the Node shell Pods of a connection that this installation made and that no
// shell holds: what a quit, a killed plugin or a lost cluster left behind. It is told of every connection that starts.
func SweepLeftNodeShells(ctx context.Context, config settings.Provider, connection types.Connection, native *clients.ClientSet) {
	_, namespace := nodeShellConfig(&types.PluginContext{PluginConfig: config}, connection.ID)
	if !validNamespace(namespace) {
		return
	}
	pods := native.KubeClient.CoreV1().Pods(namespace)
	// The sweep outlives the start of the connection; the clients' own requests end when the connection stops.
	ctx = context.WithoutCancel(ctx)
	go func() {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		err := sweepLeft(ctx, pods)
		log := logging.Default().Named("exec")
		switch {
		case err == nil:
		case apierrors.IsForbidden(err): // who may not list these Pods made none
			log.Debugw(ctx, "node debug pod sweep not allowed", "namespace", namespace)
		default:
			log.Warnw(ctx, "node debug pod sweep failed", diag.ClassifyError(err, false).LogFields()...)
		}
	}()
}

// leftBehind reports a Pod that this installation made and no shell of this process holds: its shell is over.
func leftBehind(pod *corev1.Pod) bool {
	_, held := liveShells.Load(pod.Name)
	own := ownerID()
	return !held && own != "" && pod.Labels[nodeShellOwnerLabel] == own
}
