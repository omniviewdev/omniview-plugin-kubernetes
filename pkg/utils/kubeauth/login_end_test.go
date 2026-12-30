//go:build !windows

package kubeauth

import (
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/diag"
)

// waits has the login program wait for good, as for a browser window that was closed, and write the processes that it is made of.
func (s *signedIn) waits(t *testing.T, how string) (pids func() []int) {
	t.Helper()
	file := filepath.Join(s.dir, "pids")
	_ = os.Remove(file)
	s.program(t, strings.ReplaceAll(how, "PIDS", file))
	return func() []int {
		text, _ := os.ReadFile(file)
		var pids []int
		for _, field := range strings.Fields(string(text)) {
			pid, err := strconv.Atoi(field)
			require.NoError(t, err)
			pids = append(pids, pid)
		}
		return pids
	}
}

func alive(pid int) bool { return syscall.Kill(pid, 0) == nil }

func TestAStopEndsALoginProgramThatNeverEnds(t *testing.T) {
	for name, c := range map[string]struct {
		how  string
		many int
	}{
		"that waits for a child":            {"echo $$ >> PIDS; sleep 300 & echo $! >> PIDS; wait", 2},
		"that does not want to end":         {"trap '' TERM; echo $$ >> PIDS; while :; do sleep 0.1; done", 1},
		"that puts another in its place":    {"echo $$ >> PIDS; exec sleep 300", 1},
		"whose child holds on to its pipes": {"echo $$ >> PIDS; (trap '' TERM; exec sleep 300) & echo $! >> PIDS; wait", 2},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			server := newSignedIn(t)
			pids := server.waits(t, c.how)
			path := server.kubeconfig(t, server.byProgram(), "x")
			opened := start(t, path, "x")
			heard := make(chan error, 1)
			go func() { heard <- list(t.Context(), opened.pages.Clientset) }()
			t.Cleanup(func() {
				for _, pid := range pids() {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			})
			require.Eventually(t, func() bool { return len(pids()) == c.many }, 20*time.Second, 10*time.Millisecond)

			// A page that opens is only a start: it shares the login that a person may be in the middle of.
			opened.gate.start()
			time.Sleep(300 * time.Millisecond)
			for _, pid := range pids() {
				require.True(t, alive(pid))
			}
			require.Equal(t, 1, server.runs(t))

			server.answers(t, "one")
			EndLogin(path, "x")
			opened.gate.start()
			select {
			case err := <-heard:
				require.NoError(t, err)
			case <-time.After(30 * time.Second):
				t.Fatal("the program still runs")
			}
			require.False(t, alive(pids()[0]))
			for _, child := range pids()[1:] {
				require.True(t, alive(child), "what it started is not known, and stays")
			}
			require.Equal(t, 2, server.runs(t))
		})
	}
}

func TestAStopWithoutAStartMakesNoOtherLogin(t *testing.T) {
	server := newSignedIn(t)
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	path := server.kubeconfig(t, server.byProgram(), "x")
	opened := start(t, path, "x")
	heard := make(chan error, 1)
	go func() { heard <- list(t.Context(), opened.pages.Clientset) }()
	require.Eventually(t, func() bool { return len(pids()) == 1 }, 20*time.Second, 10*time.Millisecond)
	EndLogin(path, "x")
	require.True(t, diag.LoginFailed(<-heard))
	opened.gate.at(time.Now().Add(time.Hour))
	require.True(t, diag.LoginFailed(list(t.Context(), opened.pages.Clientset)))
	require.Equal(t, 1, server.runs(t))
	EndLogin(path, "x")
	EndLogin(path, "none")
}

// A program can put away what it holds, such as its port, before it ends.
func TestAStopAsksAProgramToEndFirst(t *testing.T) {
	server := newSignedIn(t)
	asked := filepath.Join(server.dir, "asked")
	pids := server.waits(t, "trap 'echo x > "+asked+"; exit 0' TERM; echo $$ >> PIDS; while :; do sleep 0.05; done")
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	heard := make(chan error, 1)
	go func() { heard <- list(t.Context(), c.pages.Clientset) }()
	require.Eventually(t, func() bool { return len(pids()) == 1 }, 20*time.Second, 10*time.Millisecond)
	EndLogin(path, "x")
	require.Error(t, <-heard)
	require.FileExists(t, asked)
}

func TestAStopWhileALoginIsRenewed(t *testing.T) {
	for name, starts := range map[string]bool{"and a start": true, "alone": false} {
		t.Run(name, func(t *testing.T) {
			l := newLawful()
			l.gate.start()
			require.NoError(t, l.ask(http.MethodGet, "pods"))
			ticks(time.Hour)(l)
			l.takes, l.makes = "two", ""
			var stopped time.Duration
			l.during = func() {
				stopped = l.clock
				l.gate.mu.Lock()
				l.gate.ended = true // As end does. The run ends as the test says.
				l.gate.mu.Unlock()
				if starts {
					l.gate.start()
					l.makes = "two"
				}
			}
			err := l.ask(http.MethodGet, "pods")
			if starts {
				require.NoError(t, err)
				require.Equal(t, stopped, l.clock, "it does not wait")
				require.Equal(t, 3, l.runs)
				return
			}
			require.True(t, diag.LoginFailed(err), "%v", err)
			for range 3 {
				ticks(loginAgain)(l)
				require.True(t, diag.LoginFailed(l.ask(http.MethodGet, "pods")))
			}
			require.Equal(t, 2, l.runs, "a person ended it, so it is not made once more by itself")
		})
	}
}

// Two connections that start together have programs of one age, and can have the same command. A stop is for one of them alone.
func TestAStopEndsTheLoginOfItsConnectionAlone(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x", "y")
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300") // As kubectl puts its plugin in its own place.
	heard := map[string]chan error{}
	made := map[string]int{}
	for i, name := range []string{"x", "y"} {
		opened := start(t, path, name)
		answer := make(chan error, 1)
		heard[name] = answer
		go func() { answer <- list(t.Context(), opened.pages.Clientset) }()
		require.Eventually(t, func() bool { return len(pids()) == i+1 }, 20*time.Second, 10*time.Millisecond)
		made[name] = pids()[i]
	}
	EndLogin(path, "x")
	require.True(t, diag.LoginFailed(<-heard["x"]))
	require.False(t, alive(made["x"]))
	require.True(t, alive(made["y"]))
	EndLogin(path, "x")
	time.Sleep(2 * time.Second)
	require.True(t, alive(made["y"]), "there is none of x any more")
	EndLogin(path, "y")
	require.True(t, diag.LoginFailed(<-heard["y"]))
}

// A stop that comes as the program ends by itself, beside another child of the plugin that is as old.
func TestAStopAtTheVeryEndOfALoginEndsNothingElse(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x")
	other := exec.Command("sleep", "300")
	require.NoError(t, other.Start())
	t.Cleanup(func() {
		_ = other.Process.Kill()
		_ = other.Wait()
	})
	for i := range 8 {
		c := start(t, path, "x")
		var asks sync.WaitGroup
		asks.Go(func() { _ = list(t.Context(), c.pages.Clientset) })
		time.Sleep(time.Duration(i*10) * time.Millisecond)
		EndLogin(path, "x")
		asks.Wait()
	}
	time.Sleep(2 * time.Second)
	require.True(t, alive(other.Process.Pid))
	require.NoError(t, list(t.Context(), start(t, path, "x").pages.Clientset))
}

func TestALoginProgramHasALimit(t *testing.T) {
	const waits = "echo $$ >> PIDS; exec sleep 300"
	for name, how := range map[string]string{
		"that waits at once": waits,
		// As on a computer under load.
		"that is late the first time": "[ -e PIDS.late ] || { : > PIDS.late; sleep 2; }; " + waits,
	} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			pids := server.waits(t, how)
			by := newProgramOf(&clientcmdapi.ExecConfig{Command: filepath.Join(server.dir, "login")}, 500*time.Millisecond)
			// The limit counts from the start of the launcher. A run that it ended before the program had written its process says nothing of the program.
			for runs := 0; len(pids()) == 0; runs++ {
				require.Less(t, runs, 20, "the program never came to wait")
				began := time.Now()
				require.Error(t, exec.Command(by.runs.Command, by.runs.Args...).Run())
				require.Less(t, time.Since(began), 20*time.Second)
				require.GreaterOrEqual(t, time.Since(began), 500*time.Millisecond, "something else than the limit ended it")
			}
			require.Len(t, pids(), 1)
			require.Eventually(t, func() bool { return !alive(pids()[0]) }, 5*time.Second, 10*time.Millisecond)
		})
	}
}

// What client-go says of a program is what it says without the launcher.
func TestTheLauncherIsNotSeen(t *testing.T) {
	server := newSignedIn(t)
	heard := func(user map[string]any) error {
		return list(t.Context(), start(t, server.kubeconfig(t, map[string]any{"exec": user}, "x"), "x").pages.Clientset)
	}
	program := func(command string) map[string]any {
		return map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "command": command, "interactiveMode": "Never", "installHint": "Get it there."}
	}
	command := filepath.Join(server.dir, "login")
	server.program(t, "echo a secret of the program >&2; exit 255")
	err := heard(program(command))
	require.ErrorContains(t, err, "getting credentials: exec: executable "+command+" failed with exit code 255")
	require.True(t, diag.LoginFailed(err))
	err = heard(program("no-such-program"))
	require.ErrorContains(t, err, "getting credentials: exec: executable no-such-program not found")
	require.ErrorContains(t, err, "Get it there.")
	require.NotContains(t, err.Error(), "omniview-login")
	missing := filepath.Join(server.dir, "missing")
	require.ErrorContains(t, heard(program(missing)), "exec: executable "+missing+" not found")
	require.NoError(t, os.WriteFile(missing, []byte("#!/bin/sh"), 0o600))
	err = heard(program(missing))
	require.ErrorContains(t, err, "exec: executable "+missing+" cannot be run")
	require.True(t, diag.LoginFailed(err))

	// It has the arguments, the environment and the directory that it has without.
	said := filepath.Join(server.dir, "said")
	server.program(t, `{ echo "$1|$2|$GIVEN|$HOME"; pwd; echo "$KUBERNETES_EXEC_INFO"; } > `+said+`; echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'`)
	user := program(command)
	user["args"], user["env"] = []string{"a b", "--c=*"}, []any{map[string]any{"name": "GIVEN", "value": "x y"}}
	require.NoError(t, heard(user))
	here, err := os.Getwd()
	require.NoError(t, err)
	lines := strings.Split(readFile(t, said), "\n")
	require.Equal(t, []string{"a b|--c=*|x y|" + os.Getenv("HOME"), here}, lines[:2])
	require.Contains(t, lines[2], `"kind":"ExecCredential"`)
}

func TestALoginProgramEndsWithThePlugin(t *testing.T) {
	server := newSignedIn(t)
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	path := server.kubeconfig(t, server.byProgram(), "x")
	plugin := exec.Command(os.Args[0], "-test.run=^TestAPluginThatIsKilled$")
	plugin.Env = append(os.Environ(), "PLUGIN_OF="+path)
	require.NoError(t, plugin.Start())
	require.Eventually(t, func() bool { return len(pids()) == 1 }, 20*time.Second, 10*time.Millisecond)
	require.NoError(t, plugin.Process.Kill())
	_ = plugin.Wait()
	require.Eventually(t, func() bool { return !alive(pids()[0]) }, 10*time.Second, 10*time.Millisecond)
}

// TestAPluginThatIsKilled is the plugin of the test above.
func TestAPluginThatIsKilled(t *testing.T) {
	path := os.Getenv("PLUGIN_OF")
	if path == "" {
		t.Skip("it is run by another test")
	}
	_ = list(t.Context(), start(t, path, "x").pages.Clientset)
}

func TestALauncherThatIsGoneIsNoProgramThatIsMissing(t *testing.T) {
	by := newProgramOf(&clientcmdapi.ExecConfig{Command: "login"}, time.Minute)
	by.runs.Command = filepath.Join(t.TempDir(), "gone")
	runs := by.runs.DeepCopy()
	runs.APIVersion, runs.InteractiveMode = "client.authentication.k8s.io/v1", clientcmdapi.NeverExecInteractiveMode
	config := &rest.Config{Host: "https://api", ExecProvider: runs}
	signs, err := execLogin(config, by)
	require.NoError(t, err)
	_, _, err = signs.ready()
	require.ErrorIs(t, err, errReplaced)
	require.True(t, diag.LoginFailed(err))
}

// A stop can come before the launcher has reported, and is not lost.
func TestAStopRightAfterTheProgramWasStarted(t *testing.T) {
	server := newSignedIn(t)
	server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	heard := make(chan error, 1)
	go func() { heard <- list(t.Context(), c.pages.Clientset) }()
	for !c.gate.program.launched.End() {
		runtime.Gosched()
	}
	select {
	case err := <-heard:
		require.True(t, diag.LoginFailed(err), "%v", err)
	case <-time.After(30 * time.Second):
		t.Fatal("the program still runs")
	}
}

// client-go looks for the program in the path of the plugin, whatever path the kubeconfig gives to the program.
func TestAProgramIsLookedForInThePathOfThePlugin(t *testing.T) {
	server := newSignedIn(t)
	t.Setenv("PATH", server.dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	user := map[string]any{"apiVersion": "client.authentication.k8s.io/v1", "command": "login", "interactiveMode": "Never", "env": []any{map[string]any{"name": "PATH", "value": "/usr/bin:/bin"}}}
	require.NoError(t, list(t.Context(), start(t, server.kubeconfig(t, map[string]any{"exec": user}, "x"), "x").pages.Clientset))
}

// A person reads on in the browser that the login opened, whichever way it was opened and whatever it is called.
func TestTheEndOfALoginClosesNoBrowser(t *testing.T) {
	stays := "sleep 300 & echo $! > PAGE"
	for name, c := range map[string]struct{ script, lines string }{
		"by an opener that waits for it": {"xdg-open", stays + "; wait"},
		"by an opener that goes":         {"open", stays},
		"by its path":                    {"Google Chrome", "echo $$ > PAGE; while :; do sleep 0.2; done"},
		"that nobody has heard of":       {"zen", "echo $$ > PAGE; while :; do sleep 0.2; done"},
	} {
		t.Run(name, func(t *testing.T) {
			server := newSignedIn(t)
			page := filepath.Join(server.dir, "page")
			script := filepath.Join(server.dir, c.script)
			require.NoError(t, os.WriteFile(script, []byte("#!/bin/sh\n"+strings.ReplaceAll(c.lines, "PAGE", page)+"\n"), 0o700))
			browser := func() int {
				text, _ := os.ReadFile(page)
				pid, _ := strconv.Atoi(strings.TrimSpace(string(text)))
				return pid
			}
			t.Cleanup(func() {
				if pid := browser(); pid > 0 {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			})
			pids := server.waits(t, "'"+script+"' https://login & echo $$ >> PIDS; wait")
			path := server.kubeconfig(t, server.byProgram(), "x")
			c := start(t, path, "x")
			heard := make(chan error, 1)
			go func() { heard <- list(t.Context(), c.pages.Clientset) }()
			require.Eventually(t, func() bool { return len(pids()) == 1 && browser() > 0 }, 20*time.Second, 10*time.Millisecond)
			EndLogin(path, "x")
			require.True(t, diag.LoginFailed(<-heard))
			require.False(t, alive(pids()[0]))
			time.Sleep(1500 * time.Millisecond)
			require.True(t, alive(browser()))
		})
	}
}

// The login is over with its program, whoever holds its output on.
func TestALoginWhoseChildHoldsItsOutput(t *testing.T) {
	server := newSignedIn(t)
	pids := server.waits(t, `sleep 300 & echo $! >> PIDS; echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"one"}}'`)
	c := start(t, server.kubeconfig(t, server.byProgram(), "x"), "x")
	t.Cleanup(func() { _ = syscall.Kill(pids()[0], syscall.SIGKILL) })
	began := time.Now()
	require.NoError(t, list(t.Context(), c.pages.Clientset))
	require.Less(t, time.Since(began), 30*time.Second)
	require.True(t, alive(pids()[0]), "what it left behind goes on")
	require.Equal(t, 1, server.runs(t))
}

func TestAStopAfterTheKubeconfigGotAnotherLogin(t *testing.T) {
	server := newSignedIn(t)
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	path := server.kubeconfig(t, server.byProgram(), "x")
	c := start(t, path, "x")
	heard := make(chan error, 1)
	go func() { heard <- list(t.Context(), c.pages.Clientset) }()
	require.Eventually(t, func() bool { return len(pids()) == 1 }, 20*time.Second, 10*time.Millisecond)
	require.NoError(t, os.WriteFile(path, []byte(strings.ReplaceAll(readFile(t, path), `"Never"`, `"Never","args":["other"]`)), 0o600))
	_, err := LoadKubeClients(t.Context(), path, "x")
	require.NoError(t, err)
	require.False(t, MakesLogin(path, "x"), "the program of the login before says nothing of this one")
	EndLogin(path, "x")
	require.True(t, diag.LoginFailed(<-heard))
	require.False(t, alive(pids()[0]))

	// None is kept that has nothing to end, however often the login changes.
	require.Eventually(t, func() bool { return c.gate.stillRuns() == nil }, 5*time.Second, 10*time.Millisecond)
	for i := range 3 {
		require.NoError(t, os.WriteFile(path, []byte(strings.ReplaceAll(readFile(t, path), `"other`, fmt.Sprintf(`"other%d`, i))), 0o600))
		_, err := LoadKubeClients(t.Context(), path, "x")
		require.NoError(t, err)
		require.Nil(t, start(t, path, "x").gate.before)
	}
}
