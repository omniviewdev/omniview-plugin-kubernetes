package exec

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	sdkexec "github.com/omniviewdev/plugin-sdk/pkg/v1/exec"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/streaming/pkg/httpstream/wsstream"
)

// podShellContainer is the PATH of a container that holds exactly the programs the test names. Each program says its own name and process ID, and leaves with the exit status of the test.
func podShellContainer(t *testing.T, programs ...string) string {
	t.Helper()
	container := t.TempDir()
	for _, name := range programs {
		script := "#!/bin/sh\necho \"" + name + " $$\"\nexit \"$PROGRAM_EXIT_STATUS\"\n"
		require.NoError(t, os.WriteFile(filepath.Join(container, name), []byte(script), 0o700))
	}
	return container
}

// runPodShellCommand runs the command of a Pod shell, with args after it, the way a container runtime runs an exec: the command's own program (sh) comes from this machine, and every program that
// program starts is looked up on the PATH of the container.
func runPodShellCommand(t *testing.T, container string, exitStatus int, args ...string) (output string, pid int, err error) {
	t.Helper()
	command := append(slices.Clone(podExecHandler(nil).DefaultCommand), args...)
	shell, err := osexec.LookPath(command[0])
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := osexec.CommandContext(ctx, shell, command[1:]...)
	cmd.Env = []string{"PATH=" + container, "PROGRAM_EXIT_STATUS=" + strconv.Itoa(exitStatus)}
	var out bytes.Buffer
	cmd.Stdout = &out
	require.NoError(t, cmd.Start())
	pid = cmd.Process.Pid
	err = cmd.Wait()
	return out.String(), pid, err
}

// A Pod shell opens in busybox and Alpine (sh, no bash) as well as in Debian and nginx (bash and sh). Whatever shell opens is the process of the exec session itself, and so keeps its signals; nothing stays
// behind it to run a second shell when the first one exits, or to change its exit status.
func TestPodShellCommandStartsTheBestShellOfTheContainer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the programs of the container are POSIX scripts")
	}
	for _, container := range []struct {
		name     string
		programs []string
		shell    string
	}{
		{"sh and no bash (busybox, Alpine, distroless debug)", []string{"sh"}, "sh"},
		{"bash and sh (Debian, nginx)", []string{"bash", "sh"}, "bash"},
		{"zsh and no bash", []string{"zsh", "ash", "sh"}, "zsh"},
		{"ash and sh (busybox)", []string{"ash", "sh"}, "ash"},
	} {
		for _, exitStatus := range []int{0, 7} {
			t.Run(container.name+" exits "+strconv.Itoa(exitStatus), func(t *testing.T) {
				output, pid, err := runPodShellCommand(t, podShellContainer(t, container.programs...), exitStatus)
				assert.Equal(t, container.shell+" "+strconv.Itoa(pid)+"\n", output, "one shell, and it is the process the command started")
				if exitStatus == 0 {
					require.NoError(t, err)
					return
				}
				var exit *osexec.ExitError
				require.ErrorAs(t, err, &exit)
				assert.Equal(t, exitStatus, exit.ExitCode(), "the exit status of the shell is the exit status of the session")
			})
		}
	}
}

// The shells the host sends are tried in their order, and sh after them. Run as omniview-shell, the command reports the shell it chose, and those it did not find, before the shell's first output; a
// program that is there but that the container may not run is not a shell it has.
func TestPodShellCommandTriesTheShellsItIsGivenAndReportsTheOneThatStarts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the programs of the container are POSIX scripts")
	}
	report := func(container, shell, missing string) string {
		path := filepath.Join(container, shell)
		// The container's PATH has no readlink, so the target is the path itself.
		return "\x1b]6973;omniview-shell;shell=" + shell + ";path=" + path + ";target=" + path + ";missing=" + missing + "\a"
	}

	container := podShellContainer(t, "fish", "bash", "sh")
	output, pid, err := runPodShellCommand(t, container, 0, "omniview-shell", "zsh", "fish", "bash")
	require.NoError(t, err)
	assert.Equal(t, report(container, "fish", "zsh")+"fish "+strconv.Itoa(pid)+"\n", output)

	container = podShellContainer(t, "sh")
	require.NoError(t, os.WriteFile(filepath.Join(container, "bash"), []byte("#!/bin/sh\necho bash\n"), 0o600))
	output, pid, err = runPodShellCommand(t, container, 0, "omniview-shell", "bash", "zsh")
	require.NoError(t, err)
	assert.Equal(t, report(container, "sh", "bash,zsh")+"sh "+strconv.Itoa(pid)+"\n", output, "sh is tried last, and a bash that may not run is not found")

	output, pid, err = runPodShellCommand(t, container, 0, "sh", "bash", "zsh")
	require.NoError(t, err)
	assert.Equal(t, "sh "+strconv.Itoa(pid)+"\n", output, "a command not run as omniview-shell reports nothing")
}

func TestShellCandidatesAreNamesOrAbsolutePaths(t *testing.T) {
	candidates, err := shellCandidates(nil)
	require.NoError(t, err)
	assert.Nil(t, candidates, "no label is the script's own list")
	candidates, err = shellCandidates(map[string]string{shellCandidatesLabel: " zsh  /opt/bin/bash ash+1 "})
	require.NoError(t, err)
	assert.Equal(t, []string{"zsh", "/opt/bin/bash", "ash+1"}, candidates)
	for _, value := range []string{"", "  ", "bash;reboot", "$(reboot)", "-c", "bin/bash", "a b c d e f g h i", strings.Repeat("a", 129)} {
		_, err := shellCandidates(map[string]string{shellCandidatesLabel: value})
		assert.Equal(t, "INVALID_REQUEST", resourcev2.ErrorCode(err), "%q", value)
	}
}

// The runtime of a container that has no programs at all (pause, distroless) refuses to start the first program of the command, and says which one. The runtime of kind (containerd and runc) says so in
// words that the existing classification knows, for a program looked up on the PATH as for one named by its path: a person reads that no shell was found, and which program the plugin looked for, never
// the script that chooses between shells or a shell that the plugin did not look for. Both texts are as kubectl printed them for the runtime of kind, with the ID of the exec replaced.
func TestClassifyExecErrorNamesTheShellOfAPodShellThatIsMissing(t *testing.T) {
	command := podExecHandler(nil).DefaultCommand
	for _, runtimeError := range []struct {
		name       string
		message    string
		suggestion string
	}{
		{
			"containerd and runc: not on the PATH",
			`Internal error occurred: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "secret-exec-id": OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH`,
			`The executable "sh" is not available in this container's PATH.`,
		},
		{
			"containerd and runc: a program named by its path",
			`Internal error occurred: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "secret-exec-id": OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory`,
			`The shell "sh" was not found in this container. It may be a distroless or minimal image.`,
		},
	} {
		t.Run(runtimeError.name, func(t *testing.T) {
			result := classifyExecError(errors.New(runtimeError.message), command)
			var execErr *sdkexec.ExecError
			require.ErrorAs(t, result, &execErr)
			assert.Equal(t, "Shell not found", execErr.Title)
			assert.Equal(t, runtimeError.suggestion, execErr.Suggestion)
			for _, text := range []string{execErr.Error(), execErr.Message, execErr.Title, execErr.Suggestion} {
				assert.NotContains(t, text, "secret-")
			}
		})
	}
}

// What the person gets from the whole session of a Pod shell in a container with no shell: the runtime's refusal, as it reaches the plugin on the stream of the exec, comes out as Shell not found. The refusal may
// come before the second observation of the Pod admits the session, and then it is the error of the handler; it may come after, and then it ends the session. Either way it is the same error.
func TestPodShellInAContainerWithoutAnyShellFailsAsShellNotFound(t *testing.T) {
	sink := captureExecLogsAtDefaultLevel(t)
	const path = "/api/v1/namespaces/debug-test/pods/app"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case path:
			w.Header().Set("Content-Type", "application/json")
			if err := json.NewEncoder(w).Encode(shellTargetFixture()); err != nil {
				t.Errorf("write Pod: %v", err)
			}
		case path + "/exec":
			command := r.URL.Query()["command"]
			if len(command) == 0 {
				t.Error("the exec carries no command")
				http.Error(w, "no command", http.StatusBadRequest)
				return
			}
			conn := wsstream.NewConn(map[string]wsstream.ChannelProtocolConfig{"v5.channel.k8s.io": {Binary: true, Channels: []wsstream.ChannelType{
				wsstream.ReadChannel, wsstream.WriteChannel, wsstream.IgnoreChannel, wsstream.WriteChannel, wsstream.ReadChannel,
			}}})
			_, streams, err := conn.Open(w, r)
			if err != nil {
				t.Errorf("open remotecommand streams: %v", err)
				return
			}
			defer func() { _ = conn.Close() }() // The client may already have gone.
			refusal, err := json.Marshal(metav1.Status{
				Status: metav1.StatusFailure, Reason: metav1.StatusReasonInternalError, Code: http.StatusInternalServerError,
				Message: fmt.Sprintf(`Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "secret-exec-id": OCI runtime exec failed: exec failed: unable to start container process: exec: %q: executable file not found in $PATH`, command[0]),
			})
			if err != nil {
				t.Errorf("encode the refusal: %v", err)
				return
			}
			if _, err := streams[3].Write(refusal); err != nil {
				t.Errorf("write the refusal: %v", err)
			}
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	cfg := &rest.Config{Host: srv.URL, QPS: -1}
	kube, err := kubernetes.NewForConfig(cfg)
	require.NoError(t, err)
	borrow := func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, *clients.ClientSet) error) error {
		return use(ctx, &clients.ClientSet{Clientset: kube, StreamingClientset: kube, RESTConfig: cfg})
	}
	terminal, err := os.CreateTemp(t.TempDir(), "terminal")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, terminal.Close()) })
	pc := testPluginContext()
	pc.Context = t.Context()
	stop := make(chan error, 1)

	err = podExecHandler(borrow).TTYHandler(pc, podShellOptionsFixture(), terminal, stop, nil)
	if err == nil {
		select {
		case err = <-stop:
		case <-time.After(5 * time.Second):
			t.Fatal("the refusal of the runtime did not end the session")
		}
	}

	var execErr *sdkexec.ExecError
	require.ErrorAs(t, err, &execErr)
	assert.Equal(t, "Shell not found", execErr.Title)
	assert.Contains(t, execErr.Suggestion, `"sh"`, "the shell that was looked for")
	for _, text := range []string{execErr.Error(), execErr.Message, execErr.Title, execErr.Suggestion} {
		assert.NotContains(t, text, "bash", "bash is optional: a container with no shell at all lacks sh, and the text names no other")
		assert.NotContains(t, text, "secret-")
	}

	// What the plugin's own log says, at the level it runs at by default: one line that the exec failed and how the plugin classified it (its title, a fixed text), and no word of the runtime's. At that level the log
	// said nothing of it: the stream's own end is a debug line, classified by the transport (a refusal of the runtime is "other"), before the plugin classifies it.
	var lines []string
	for _, line := range strings.Split(strings.TrimSpace(execRecordText(sink)), "\n") {
		if strings.Contains(line, "Shell not found") {
			lines = append(lines, line)
		}
	}
	require.Len(t, lines, 1, "one line says how the failed exec was classified")
	assert.Contains(t, lines[0], "error_title=Shell not found")
	assert.Contains(t, lines[0], "resource_id=app")
	assert.Contains(t, lines[0], "resource_namespace=debug-test")
	assert.NotContains(t, execRecordText(sink), "secret-exec-id", "the runtime's text stays out of the log")
	assert.NotContains(t, execRecordText(sink), "executable file not found")
}
