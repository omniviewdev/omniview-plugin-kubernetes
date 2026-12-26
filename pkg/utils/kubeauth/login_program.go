package kubeauth

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth/launch"
)

// loginLongest bounds a login program, for which client-go has no limit. A person may take minutes to sign in by a code on another device.
const loginLongest = 10 * time.Minute

// errReplaced is a launcher that is not where it was when the plugin started.
var errReplaced = errors.New("getting credentials: exec: Omniview was updated or moved, so it has to be restarted")

// EndLogin ends the login program that runs for a connection to the context, if one does. A start shares a program that runs, and one that waits for a browser
// window which was closed would never end.
func EndLogin(kubeconfigPath, kubeContext string) {
	loginGates.mu.Lock()
	gate := loginGates.m[[2]string{kubeconfigPath, kubeContext}].gate
	loginGates.mu.Unlock()
	if gate != nil {
		gate.end()
	}
}

// MakesLogin says whether a login program runs for a connection to the context.
func MakesLogin(kubeconfigPath, kubeContext string) bool {
	loginGates.mu.Lock()
	gate := loginGates.m[[2]string{kubeconfigPath, kubeContext}].gate
	loginGates.mu.Unlock()
	return gate.stillRuns() != nil
}

// programOf is the login program of one connection, for all of its clients. Two connections that name the same program run one each, so that none ends that of
// the other.
type programOf struct {
	// asked is what the kubeconfig names, and runs what client-go is told: the launcher that runs it.
	asked, runs *clientcmdapi.ExecConfig
	launched    *launch.Program
	// mu has the program run once at a time for the gate, as client-go does, so that what it is asked for is known.
	mu sync.Mutex
}

// newProgramOf has the program run by itself where the launcher cannot run it, as where there is no place for its socket. Neither a stop nor the limit ends it then.
func newProgramOf(asked *clientcmdapi.ExecConfig, longest time.Duration) *programOf {
	p := &programOf{asked: asked, runs: asked}
	launched, err := launch.New()
	if err != nil {
		return p
	}
	command := asked.Command
	if slices.ContainsFunc(asked.Env, func(env clientcmdapi.ExecEnvVar) bool { return env.Name == "PATH" }) {
		// The program is looked for in the path of the plugin, and not in the one that it is given.
		if found, err := exec.LookPath(command); err == nil {
			command = found
		}
	}
	runs := asked.DeepCopy()
	runs.Command, runs.Args = launched.Command(command, asked.Args, longest)
	p.runs, p.launched = runs, launched
	return p
}

func (p *programOf) begin() (done func()) {
	p.mu.Lock()
	if p.launched == nil {
		return p.mu.Unlock
	}
	over := p.launched.Begin()
	return func() {
		over()
		p.mu.Unlock()
	}
}

// words says an error of client-go as it would be without the launcher.
func (p *programOf) words(err error) error {
	if err == nil || p.launched == nil {
		return err
	}
	switch why := p.launched.Failure(); why {
	case nil:
	case launch.ErrNotFound:
		hint := ""
		if p.asked.InstallHint != "" {
			hint = "\n\n" + p.asked.InstallHint
		}
		return fmt.Errorf("getting credentials: exec: executable %s not found%s", p.asked.Command, hint)
	default:
		return fmt.Errorf("getting credentials: exec: executable %s %w", p.asked.Command, why)
	}
	launcher := filepath.Clean(p.runs.Command)
	said := strings.ReplaceAll(err.Error(), "executable "+launcher+" failed", "executable "+p.asked.Command+" failed")
	if !strings.Contains(said, launcher) {
		return errors.New(said)
	}
	if _, err := os.Stat(p.runs.Command); errors.Is(err, fs.ErrNotExist) {
		return errReplaced
	}
	return fmt.Errorf("getting credentials: exec: executable %s could not be started", p.asked.Command)
}
