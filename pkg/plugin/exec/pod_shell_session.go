package exec

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/debugwait"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	"github.com/omniview/kubernetes/pkg/pluginid"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"k8s.io/client-go/rest"
)

// A Pod shell starts one command that chooses its shell inside the container: the first of the candidate shells that the PATH of the container has, and sh when it has none
// of them (busybox, Alpine, distroless debug images). exec replaces the wrapper with the shell, so the shell is the process of the exec session and keeps its signals, its exit
// status, and the TERM and the environment that the runtime gave the session. A container with no sh at all (pause, distroless) cannot start the command: the runtime refuses
// it, and classifyExecError says that no shell was found.
//
// The candidates are the arguments of the script ("$@"), never part of its text, so a name in them is never run as shell code. Without arguments the script tries bash, zsh
// and ash: the richest shell first, the most minimal last. bash comes before zsh because a zsh with no .zshrc (the usual case in a container) can start its new-user wizard.
//
// When the script runs as "omniview-shell" ($0), it reports the shell that it chose before it starts it, as the first output of the session: an OSC sequence that the host
// reads and removes (resource_shell_identity.go in the host's backend/pkg/plugin/exec), and that a terminal that does not know it ignores. It says the candidate that
// started, its path, the file that the path resolves to (/bin/sh is often busybox or dash), and the candidates that the container does not have.
const podShellScript = `[ $# -gt 0 ] || set -- bash zsh ash
missing=
for shell in "$@" sh; do
	if path=$(command -v "$shell" 2>/dev/null) && [ -f "$path" ] && [ -x "$path" ]; then
		if [ "$0" = omniview-shell ]; then
			target=$(readlink -f "$path" 2>/dev/null) || target=$path
			printf '\033]6973;omniview-shell;shell=%s;path=%s;target=%s;missing=%s\007' "$shell" "$path" "$target" "$missing"
		fi
		exec "$path"
	fi
	missing=${missing:+$missing,}$shell
done
echo "No shell found. Tried: $missing" >&2
exit 127`

// podShellCommand is the one command of a Pod shell that the host can ask for. The plugin registers it as the default command, which is the command the host sends, and the
// attested shell accepts no other. The plugin runs it with the candidate shells as its arguments (podShellArgv).
func podShellCommand() []string { return []string{"sh", "-c", podShellScript} }

// podShellReportName is the name ($0) with which the script reports the shell that it chose.
const podShellReportName = "omniview-shell"

// podShellArgv is the command that runs in the container: the script, its name, and the candidate shells. Only a script named podShellReportName reports its shell, which
// the host reads from the session's output; a terminal outside the host (the native terminal) gets no report.
func podShellArgv(candidates []string, report bool) []string {
	name := "sh"
	if report {
		name = podShellReportName
	}
	return append(append(podShellCommand(), name), candidates...)
}

// isPodShellCommand says that command is the Pod shell script, with any arguments.
func isPodShellCommand(command []string) bool {
	script := podShellCommand()
	return len(command) >= len(script) && slices.Equal(command[:len(script)], script)
}

// shellCandidatesLabel is the session label in which the host sends the shells to try in a remote terminal, in order, separated by spaces: the host's setting
// terminal.remoteShells. A session without it tries the script's own candidates.
const shellCandidatesLabel = "omniview.shells"

const maxShellCandidates = 8

// shellCandidates reads the shells to try from the session's labels: none when the label is absent. A candidate is a name or an absolute path of letters, digits
// and . _ + - /; anything else is refused, as a list that is empty or longer than maxShellCandidates is.
func shellCandidates(labels map[string]string) ([]string, error) {
	value, present := labels[shellCandidatesLabel]
	if !present {
		return nil, nil
	}
	candidates := strings.Fields(value)
	if len(candidates) == 0 || len(candidates) > maxShellCandidates || slices.ContainsFunc(candidates, func(candidate string) bool { return !validShellCandidate(candidate) }) {
		return nil, resourcev2.NewError("INVALID_REQUEST", "Invalid list of shells to try")
	}
	return candidates, nil
}

func validShellCandidate(candidate string) bool {
	if len(candidate) > 128 || strings.HasPrefix(candidate, "-") || strings.Contains(candidate, "/") && !strings.HasPrefix(candidate, "/") {
		return false
	}
	for _, r := range candidate {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && !strings.ContainsRune("._+-/", r) {
			return false
		}
	}
	return candidate != ""
}

func podSessionHandler(borrow clients.Borrower) sdkexec.TTYHandlerFunc {
	return func(pc *types.PluginContext, opts sdkexec.SessionOptions, tty *os.File, stop chan error, resize <-chan sdkexec.SessionResizeInput) error {
		_, hasID := opts.Params["containerID"]
		_, hasRestart := opts.Params["containerRestart"]
		if !hasID && !hasRestart {
			// Ordinary exec and debug attach do not claim this attested origin.
			if pc != nil && pc.Connection != nil {
				if err := borrow.RefuseMoved(pc.Context, pc.Connection.ID); err != nil {
					return err
				}
			}
			return podHandlerWithProvider(askedAgain(borrow), pc, opts, tty, stop, resize)
		}
		if pc == nil || pc.Context == nil || tty == nil || opts.Reference == nil || opts.Reference.Incarnation == nil || opts.Route == nil || opts.ResourceData != nil ||
			opts.ResourcePlugin != pluginid.ResourceProvider || opts.ResourceKey != "k8s:/pods" ||
			!opts.TTY || !slices.Equal(opts.Command, podShellCommand()) || len(opts.Params) != 3 || !hasID || !hasRestart || opts.Params["container"] == "" {
			return resourcev2.NewError("INVALID_REQUEST", "Invalid resource-bound Pod shell target")
		}
		pod, namespace, err := nativeExecTarget(pc, opts, "k8s:/pods", true)
		if err != nil {
			return err
		}
		candidates, err := shellCandidates(opts.Labels)
		if err != nil {
			return err
		}
		if borrow == nil {
			return resourcev2.NewError("UNAVAILABLE", "The admitted Pod connection is unavailable")
		}
		target := podShellTarget{namespace: namespace, name: pod, uid: *opts.Reference.Incarnation, container: opts.Params["container"], id: opts.Params["containerID"], restart: opts.Params["containerRestart"],
			command: podShellArgv(candidates, true)}
		ready := make(chan error, 1)
		route := *opts.Route
		// A shell in a debug container that is about to be added is established now, and says in the terminal what it waits for.
		var refused <-chan string
		release := func() {}
		if target.id == debugPending {
			refused, release = debugwait.Expect(debugwait.Key{Connection: route.Connection, Namespace: namespace, Pod: pod, Container: target.container})
		}
		go func() {
			defer release()
			accepted := false
			accept := func() {
				accepted = true
				ready <- nil
			}
			err := borrow(pc.Context, route, func(ctx context.Context, native *clients.ClientSet) error {
				var err error
				if refused == nil {
					err = target.stream(ctx, native, tty, resize, accept)
				} else {
					accept()
					err = target.streamWhenRunning(ctx, native, tty, resize, refused)
				}
				// The end of the connection, under the shell or the wait for it, is no failure of the shell: the terminal says it in words.
				if accepted && ctx.Err() != nil && pc.Context.Err() == nil {
					_, _ = tty.WriteString("\r\nThe connection ended.\r\n")
					return nil
				}
				return err
			})
			if !accepted {
				if err == nil {
					err = resourcev2.NewError("UNAVAILABLE", "Pod shell was not established")
				}
				ready <- err
				return
			}
			// A lease that ended under the shell answers that it was cancelled, which the terminal was told: the host has no error to print.
			if pc.Context.Err() == nil && (errors.Is(err, context.Canceled) || resourcev2.ErrorCode(err) == "CANCELLED") {
				err = nil
			}
			select {
			case stop <- err:
			case <-pc.Context.Done():
			}
		}()
		select {
		case err := <-ready:
			return err
		case <-pc.Context.Done():
			return pc.Context.Err()
		}
	}
}

// podShellTarget is the exact container a shell starts in, and the command (podShellArgv) that starts it.
type podShellTarget struct {
	namespace, name, uid, container, id, restart string
	command                                      []string
}

// Kubernetes provides no pods/exec UID precondition. Bracket the actual HTTP
// upgrade with two authenticated observations of the exact Pod and container.
// Never register an interactive session from executor construction alone.
// This does not make starting the remote shell atomic with either GET.
func (t podShellTarget) stream(ctx context.Context, native *clients.ClientSet, tty *os.File, resize <-chan sdkexec.SessionResizeInput, accept func()) error {
	// A custom base dialer or RoundTripper cannot be reproduced by client-go's
	// upgrade transport. Do not silently bypass it for an attested session.
	if native == nil || native.Clientset == nil || native.StreamingClientset == nil || native.RESTConfig == nil ||
		native.RESTConfig.Transport != nil || native.RESTConfig.Dial != nil {
		return resourcev2.NewError("UNAVAILABLE", "The admitted Pod connection is unavailable")
	}
	// A shell changes whatever it is told to, on a stream that is not sent by the client that asks before each write.
	if err := native.RefuseWrite(); err != nil {
		return err
	}
	setup, endSetup := context.WithTimeout(ctx, 5*time.Second)
	defer endSetup()
	verify := func() error {
		return verifyPodShellTarget(setup, native.Clientset, t.namespace, t.name, t.uid, t.container, t.id, t.restart)
	}
	if err := verify(); err != nil {
		return err
	}
	config := rest.CopyConfig(native.RESTConfig) // retain this generation's endpoint, TLS, identity and auth wrappers
	config.Wrap(func(rt http.RoundTripper) http.RoundTripper { return podUpgradeTransport{rt} })
	stream, cancel := native.StreamContext(ctx) // it ends with the credential that this generation signs in with, if it has one
	defer cancel()
	gate := &podShellIO{ctx: stream, tty: tty, opened: make(chan struct{}), admitted: make(chan struct{})}
	run, err := preparePodStream(stream, native.StreamingClientset, config, t.namespace, t.name, t.container, t.command, false, gate, resize)
	if err != nil {
		return err
	}
	finished := make(chan struct{})
	var streamErr error
	go func() {
		streamErr = run()
		close(finished)
	}()
	abort := func(err error) error {
		cancel()
		<-finished // Finish the transport before releasing the native client lease.
		return err
	}
	select {
	case <-gate.opened:
	case <-finished:
		return podShellNotStarted(streamErr)
	case <-setup.Done():
		return abort(setup.Err())
	}
	if err := verify(); err != nil {
		return abort(err)
	}
	select {
	case <-finished:
		return podShellNotStarted(streamErr)
	case <-setup.Done():
		return abort(setup.Err())
	default:
	}
	endSetup()
	accept()
	close(gate.admitted)
	<-finished
	return streamErr
}

// streamWhenRunning waits for the debug container of an established session and starts its shell. What stops it is what the
// session ends with, in words, which the terminal prints. The
// script reports no shell (`podShellReportName`): the host reads that report only at the start of a session's output.
func (t podShellTarget) streamWhenRunning(ctx context.Context, native *clients.ClientSet, tty *os.File, resize <-chan sdkexec.SessionResizeInput, refused <-chan string) error {
	if native == nil || native.Clientset == nil {
		return resourcev2.NewError("UNAVAILABLE", "The admitted Pod connection is unavailable")
	}
	_, _ = fmt.Fprintf(tty, "Waiting for the debug container %s to run...\r\n", t.container)
	status, err := waitForDebugShell(ctx, native.Clientset, t.namespace, t.name, t.uid, t.container, refused, func(image string) {
		_, _ = fmt.Fprintf(tty, "Its image is %q, which may need downloading first.\r\n", image)
	})
	var refusal debugRefusal
	if errors.As(err, &refusal) {
		// No container was added, so there is no shell: nothing failed.
		_, _ = fmt.Fprintf(tty, "%s\r\n", refusal)
		return nil
	}
	if err != nil {
		// The words the session ends with: the terminal prints them.
		return err
	}
	t.id, t.restart = status.ContainerID, strconv.Itoa(int(status.RestartCount))
	t.command = append([]string{}, t.command...)
	t.command[len(podShellCommand())] = "sh"
	_, _ = fmt.Fprintf(tty, "It is running. It stays in the Pod until the Pod ends.\r\n")
	return t.stream(ctx, native, tty, resize, func() {})
}

func podShellNotStarted(err error) error {
	if err == nil {
		return resourcev2.NewError("UNAVAILABLE", "The Pod shell ended before admission")
	}
	return err
}

// All client-go remotecommand protocols create their streams before starting
// to copy stdin/stdout. Wait for that demand, then hold both directions until
// the post-upgrade observation admits the exact incarnation. No user input or
// remote output can cross the PTY while the name-only upgrade is unverified.
type podShellIO struct {
	ctx      context.Context
	tty      *os.File
	once     sync.Once
	opened   chan struct{}
	admitted chan struct{}
}

func (g *podShellIO) wait() error {
	g.once.Do(func() { close(g.opened) })
	select {
	case <-g.admitted:
		return g.ctx.Err()
	case <-g.ctx.Done():
		return g.ctx.Err()
	}
}

func (g *podShellIO) Read(p []byte) (int, error) {
	if err := g.wait(); err != nil {
		return 0, err
	}
	return g.tty.Read(p)
}

func (g *podShellIO) Write(p []byte) (int, error) {
	if err := g.wait(); err != nil {
		return 0, err
	}
	return g.tty.Write(p)
}

type podUpgradeTransport struct{ next http.RoundTripper }

func (t podUpgradeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := t.next.RoundTrip(req)
	if err == nil && res.StatusCode >= 300 && res.StatusCode < 400 {
		_ = res.Body.Close() // Return the redirect refusal, not a transport diagnostic.
		return nil, resourcev2.NewError("UNAVAILABLE", "The Pod exec upgrade was redirected")
	}
	return res, err
}
