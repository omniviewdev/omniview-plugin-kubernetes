package kubeauth

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	// loginLongest bounds a login program, for which client-go has no limit. A person may take minutes to sign in by a code on another device.
	loginLongest = 10 * time.Minute
	// loginEnds is how long a program that was told to end has for it.
	loginEnds = time.Second
	// loginSeen is the age from which on a program is known by its age alone, and loginSlack what the ages of a run and of its process may differ by.
	loginSeen  = 3 * time.Second
	loginSlack = 2 * time.Second
)

// EndLogin ends the login program that a connection to the context waits for, if one runs. A start shares a program that runs, and one that waits for a browser
// window which was closed would never end.
func EndLogin(kubeconfigPath, kubeContext string) {
	loginGates.mu.Lock()
	gate := loginGates.m[[2]string{kubeconfigPath, kubeContext}].gate
	loginGates.mu.Unlock()
	if gate != nil {
		gate.end()
	}
}

// loginRun is a run of a login program, or a look at whether one is needed.
type loginRun struct {
	began time.Time
	over  chan struct{}
}

// loginProgram is a program of the kubeconfig, which client-go runs one at a time for all connections that name it.
type loginProgram struct {
	mu  sync.Mutex
	run atomic.Pointer[loginRun]
}

// begin waits until the program is not running and holds it until done is called.
func (p *loginProgram) begin(provider *clientcmdapi.ExecConfig, longest time.Duration) (done func()) {
	p.mu.Lock()
	run := &loginRun{began: time.Now(), over: make(chan struct{})}
	p.run.Store(run)
	limit := time.AfterFunc(longest, func() { run.end(provider) })
	return func() {
		limit.Stop()
		p.run.Store(nil)
		close(run.over)
		p.mu.Unlock()
	}
}

// end ends the program with all that it started. client-go says of no process that it is that of a login, so it is looked for among those that the plugin started.
func (r *loginRun) end(provider *clientcmdapi.ExecConfig) {
	of := loginProcesses(processes(), os.Getpid(), time.Since(r.began), provider)
	if early := loginSeen - time.Since(r.began); len(of) == 0 && early > 0 {
		if r.isOver(early) {
			return
		}
		of = loginProcesses(processes(), os.Getpid(), time.Since(r.began), provider)
	}
	if len(of) == 0 {
		return
	}
	askToEnd(of[0])
	if r.isOver(loginEnds) {
		return
	}
	for _, pid := range of {
		endNow(pid)
	}
}

func (r *loginRun) isOver(within time.Duration) bool {
	select {
	case <-r.over:
		return true
	case <-time.After(within):
		return false
	}
}

type process struct {
	pid, parent int
	age         time.Duration
	// command is what it runs, with its arguments where the system tells them.
	command string
}

// loginProcesses is the process of a login program that runs for age, and those that it started. A program can be a script, and can put another in its place
// (kubectl does with its plugins), so one that is not known by its command is known by its age. Where several could be it, none is: it may be the login of
// another connection.
func loginProcesses(all []process, self int, age time.Duration, provider *clientcmdapi.ExecConfig) []int {
	whole := strings.Join(append([]string{provider.Command}, provider.Args...), " ")
	short := strings.Join(append([]string{filepath.Base(provider.Command)}, provider.Args...), " ")
	name := strings.TrimSuffix(filepath.Base(provider.Command), filepath.Ext(provider.Command))
	var exact, named, aged []int
	for _, p := range all {
		if p.parent != self || p.age > age+loginSlack || p.age < age-loginSlack {
			continue
		}
		aged = append(aged, p.pid)
		if strings.HasSuffix(p.command, whole) {
			exact = append(exact, p.pid)
		}
		if strings.HasSuffix(p.command, short) || strings.TrimSuffix(p.command, filepath.Ext(p.command)) == name {
			named = append(named, p.pid)
		}
	}
	found := exact
	if len(found) == 0 {
		found = named
	}
	if len(found) == 0 && age >= loginSeen {
		found = aged
	}
	if len(found) != 1 {
		return nil
	}
	for i := 0; i < len(found); i++ {
		for _, p := range all {
			if p.parent == found[i] && p.pid != found[i] {
				found = append(found, p.pid)
			}
		}
	}
	return found
}
