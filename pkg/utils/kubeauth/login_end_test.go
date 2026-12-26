//go:build !windows

package kubeauth

import (
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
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
		"whose child holds on to its pipes": {"(trap '' TERM; sleep 300; :) & echo $! >> PIDS; echo $$ >> PIDS; wait", 2},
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
			for _, pid := range pids() {
				require.Eventually(t, func() bool { return !alive(pid) }, 5*time.Second, 10*time.Millisecond)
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
				l.gate.end()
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

func TestAStopOfAnotherConnectionEndsNoLogin(t *testing.T) {
	server := newSignedIn(t)
	path := server.kubeconfig(t, server.byProgram(), "x", "y")
	other := start(t, path, "y")
	require.NoError(t, list(t.Context(), other.pages.Clientset))
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	opened := start(t, path, "x")
	heard := make(chan error, 1)
	go func() { heard <- list(t.Context(), opened.pages.Clientset) }()
	require.Eventually(t, func() bool { return len(pids()) == 1 }, 20*time.Second, 10*time.Millisecond)
	EndLogin(path, "y")
	// Nor does it while it asks something else of its login.
	of, err := execLogin(other.pages.RestConfig)
	require.NoError(t, err)
	of.end()
	time.Sleep(loginSeen)
	require.True(t, alive(pids()[0]), "y does not wait for it")
	EndLogin(path, "x")
	require.Error(t, <-heard)
}

func TestALoginProgramHasALimit(t *testing.T) {
	server := newSignedIn(t)
	pids := server.waits(t, "echo $$ >> PIDS; exec sleep 300")
	provider := &clientcmdapi.ExecConfig{Command: filepath.Join(server.dir, "login")}
	process, err := os.StartProcess(provider.Command, []string{provider.Command}, &os.ProcAttr{})
	require.NoError(t, err)
	done := new(loginProgram).begin(provider, 10*time.Millisecond)
	_, err = process.Wait()
	done()
	require.NoError(t, err)
	require.Len(t, pids(), 1)
	require.False(t, alive(pids()[0]))
}

func TestTheProcessesOfALogin(t *testing.T) {
	const self = 10
	age := 60 * time.Second
	shell := process{pid: 20, parent: self, age: age, command: "/bin/bash"}
	for name, c := range map[string]struct {
		all  []process
		want []int
	}{
		"by its command":                {[]process{shell, {21, self, age, "/bin/sh /opt/login get token"}, {22, 21, age, "sleep 1"}, {23, 22, 0, "x"}}, []int{21, 22, 23}},
		"of another program":            {[]process{shell, {21, self, age, "/bin/sh /opt/login get other"}}, nil},
		"by its age":                    {[]process{{21, self, age - time.Second, "/opt/kubectl-login get"}, {22, self, 0, "ps"}, {23, self, 2 * age, "helm"}}, []int{21}},
		"by its path":                   {[]process{{21, self, age, "/bin/sh /opt/login get token"}, {22, self, age, "/bin/sh /home/login get token"}}, []int{21}},
		"two of one command":            {[]process{{21, self, age, "/opt/login get token"}, {22, self, age, "/opt/login get token"}}, nil},
		"two of one age":                {[]process{shell, {21, self, age, "/opt/kubectl-login get"}}, nil},
		"not one of the plugin":         {[]process{{21, 1, age, "/bin/sh /opt/login get token"}}, nil},
		"an older one of the same name": {[]process{{21, self, 2 * age, "/opt/login get token"}, {22, self, age, "/opt/login get token"}}, []int{22}},
		"as Windows says it":            {[]process{shell, {21, self, age, "login.exe"}}, []int{21}},
	} {
		t.Run(name, func(t *testing.T) {
			require.Equal(t, c.want, loginProcesses(c.all, self, age, &clientcmdapi.ExecConfig{Command: "/opt/login", Args: []string{"get", "token"}}))
		})
	}
	require.Equal(t, []process{
		{pid: 7, parent: 1, age: 26*time.Hour + 3*time.Minute + 4*time.Second, command: "a b"}, {pid: 8, parent: 7, age: 65 * time.Second, command: "c"},
	}, listed("    7     1 1-02:03:04 a   b\n    8     7       01:05 c\n"))
}
