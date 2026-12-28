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
	"unicode"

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

// NotStarted is a login program that could not be started, so that no person could sign in by it. Its text is that of client-go, which names the path.
type NotStarted struct {
	// Name is what a person may be shown of it: no path, and nothing that is not a plain character.
	Name    string
	Missing bool
	said    string
}

func (e *NotStarted) Error() string { return e.said }

// nameLongest is the most characters of a program's name that are shown.
const nameLongest = 31

// nameOfProgram is the name of the program without its path, which may be one of Windows: it comes from a file, so it is short and of plain characters.
func nameOfProgram(command string) string {
	name := []rune(strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) {
			return r
		}
		return -1
	}, command[strings.LastIndexAny(command, `/\`)+1:]))
	switch {
	case len(name) == 0:
		return "The login command"
	case len(name) > nameLongest:
		return string(name[:nameLongest-1]) + "…"
	}
	return string(name)
}

// MakesLogin says whether the login program of a connection to the context runs. One of a login that the kubeconfig had before says nothing of it.
func MakesLogin(kubeconfigPath, kubeContext string) bool {
	loginGates.mu.Lock()
	gate := loginGates.m[[2]string{kubeconfigPath, kubeContext}].gate
	loginGates.mu.Unlock()
	return gate != nil && gate.program != nil && gate.program.launched != nil && gate.program.launched.Runs()
}

// LooksForCluster says whether requests for a connection to the context wait until it is seen whether the cluster answers, as after a login that failed.
func LooksForCluster(kubeconfigPath, kubeContext string) bool {
	loginGates.mu.Lock()
	gate := loginGates.m[[2]string{kubeconfigPath, kubeContext}].gate
	loginGates.mu.Unlock()
	if gate == nil {
		return false
	}
	gate.mu.Lock()
	defer gate.mu.Unlock()
	return gate.looks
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
		return &NotStarted{
			Name: nameOfProgram(p.asked.Command), Missing: true,
			said: fmt.Sprintf("getting credentials: exec: executable %s not found%s", p.asked.Command, hint),
		}
	default:
		return &NotStarted{
			Name: nameOfProgram(p.asked.Command),
			said: fmt.Sprintf("getting credentials: exec: executable %s %v", p.asked.Command, why),
		}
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
