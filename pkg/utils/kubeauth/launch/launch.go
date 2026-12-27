// Package launch runs a login program of a kubeconfig so that it can be ended. client-go runs such a
// program by itself and says of no process that it is that of a login. So the plugin has it run the plugin's own binary, which runs the program: it hands on
// input, output, environment and exit code, writes nothing of its own, and reports to the plugin by a socket. What is told there is told to that program alone.
package launch

import (
	"bufio"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// marker is the first argument of the binary where it runs a login program. After it come the socket, the id, the limit, and the program with its arguments.
	marker = "omniview-login-program-v1"
	// patience is how long a program that was told to end has for it.
	patience = time.Second
	// notFound and notRun are what the launcher reports of a program that is not there, or that may not be run.
	notFound = 'n'
	notRun   = 'r'
)

// It comes before main, and before most of the libraries that the plugin is made of, since this package needs few of them itself.
func init() {
	if len(os.Args) > 5 && os.Args[1] == marker {
		os.Exit(run(os.Args[2], os.Args[3], os.Args[4], os.Args[5], os.Args[6:]))
	}
}

func run(socket, id, limit, program string, args []string) int {
	longest, err := time.ParseDuration(limit)
	if err != nil {
		return 1
	}
	// The time that the computer sleeps does not count, on macOS and Linux.
	ctx, end := context.WithTimeout(context.Background(), longest)
	defer end()
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	report := func(byte) {}
	// Without the plugin at the other end the program runs all the same, up to the limit.
	if conn, err := net.DialTimeout("unix", socket, 5*time.Second); err == nil {
		if _, err = conn.Write([]byte(id + "\n")); err == nil {
			report = func(what byte) { _, _ = conn.Write([]byte{what}) }
			go func() {
				_, _ = conn.Read(make([]byte, 1)) // It says nothing, and closes when the program is to end or when it is gone itself.
				end()
			}()
		}
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Stdin, cmd.Stderr = os.Stdin, os.Stderr
	// The output is copied and not handed on: client-go reads until nobody holds it any more, and a child can hold it for good after the program ended.
	cmd.Stdout = struct{ io.Writer }{os.Stdout}
	// This one process is ended, and nothing that it started: that can be the browser in which a person reads on, and no list tells it from the login.
	cmd.Cancel = func() error {
		if cmd.Process.Signal(syscall.SIGTERM) != nil {
			return cmd.Process.Kill() // Windows can ask no process to end.
		}
		return nil
	}
	cmd.WaitDelay = patience
	if err := cmd.Start(); err != nil {
		var missing *exec.Error
		switch {
		case ctx.Err() != nil:
		case errors.As(err, &missing), errors.Is(err, fs.ErrNotExist):
			report(notFound)
		default:
			report(notRun)
		}
		return 1
	}
	_ = cmd.Wait()
	if status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return cmd.ProcessState.ExitCode()
}

// ErrNotFound is a program that is not there, and ErrNotRun one that the system does not run.
var (
	ErrNotFound = errors.New("not found")
	ErrNotRun   = errors.New("cannot be run")
)

// Program is a login program of one connection, which client-go runs one at a time.
type Program struct {
	id string

	mu sync.Mutex
	// conn is the launcher that runs it now, and gone is closed once that is over.
	conn net.Conn
	gone chan struct{}
	// came is closed once the launcher of this run reported.
	came chan struct{}
	// begun says that client-go was told to run it, and ending that it was told to end before the launcher reported.
	begun, ending bool
	// why is what the launcher reported of the last run, where it did not start.
	why byte
}

// Command has client-go run the program by the launcher, for longest at most.
func (p *Program) Command(program string, args []string, longest time.Duration) (string, []string) {
	return server.self, append([]string{marker, server.socket, p.id, longest.String(), program}, args...)
}

// Begin says that client-go may run the program now, until done is called.
func (p *Program) Begin() (done func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.begun, p.ending, p.why, p.came, p.gone = true, false, 0, make(chan struct{}), nil
	server.keep()
	return func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.begun, p.ending = false, false
	}
}

// Runs says whether the program may be running.
func (p *Program) Runs() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.begun || p.conn != nil
}

// End ends the program that runs now, and says whether there is one that may run. It does not wait.
func (p *Program) End() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn != nil {
		_ = p.conn.Close()
		return true
	}
	p.ending = p.begun
	return p.begun
}

// Failure is why the program of the run that just ended did not start, and nil where it did.
func (p *Program) Failure() error {
	// The launcher can be gone before it was listened to.
	late := time.After(patience)
	p.mu.Lock()
	came := p.came
	p.mu.Unlock()
	select {
	case <-came:
	case <-late:
	}
	p.mu.Lock()
	gone := p.gone
	p.mu.Unlock()
	if gone != nil {
		select {
		case <-gone:
		case <-late:
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch p.why {
	case notFound:
		return ErrNotFound
	case notRun:
		return ErrNotRun
	}
	return nil
}

func (p *Program) serve(conn net.Conn, from *bufio.Reader) {
	gone := make(chan struct{})
	p.mu.Lock()
	p.conn, p.gone = conn, gone
	if p.came != nil && !isClosed(p.came) {
		close(p.came)
	}
	if p.ending {
		_ = conn.Close()
	}
	p.mu.Unlock()
	what, err := from.ReadByte()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.conn == conn {
		p.conn = nil
	}
	if err == nil {
		p.why = what
	}
	close(gone)
}

func isClosed(c chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

// server is where the launchers of this process report.
var server listening

type listening struct {
	once         sync.Once
	err          error
	self, socket string
	programs     sync.Map // by id
}

// keep has what cleans the directory of temporary files take the socket for one that is in use.
func (l *listening) keep() {
	now := time.Now()
	_ = os.Chtimes(filepath.Dir(l.socket), now, now)
	_ = os.Chtimes(l.socket, now, now)
}

// New is a program that can be ended. Where that is not possible, as with a directory for temporary files that is too deep for a socket, it is an error.
func New() (*Program, error) {
	server.once.Do(func() { server.err = serve() })
	if server.err != nil {
		return nil, server.err
	}
	if _, err := os.Stat(server.self); err != nil {
		return nil, err
	}
	p := &Program{id: rand.Text()}
	server.programs.Store(p.id, p)
	return p, nil
}

const place = "omniview-login-"

func serve() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	sweep(os.TempDir())
	dir, err := os.MkdirTemp("", place) // Nobody else may open it.
	if err != nil {
		return err
	}
	socket := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	server.self, server.socket = self, socket
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go greet(conn)
		}
	}()
	return nil
}

func greet(conn net.Conn) {
	defer func() { _ = conn.Close() }()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	from := bufio.NewReaderSize(conn, 64)
	id, err := from.ReadSlice('\n')
	if err != nil {
		return
	}
	known, ok := server.programs.Load(strings.TrimSpace(string(id)))
	if !ok {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	known.(*Program).serve(conn, from)
}

// sweep removes what plugins left that were killed. One that lives keeps its own, and so does whatever only has such a name.
func sweep(temp string) {
	old, _ := filepath.Glob(filepath.Join(temp, place+"*"))
	for _, dir := range old {
		if left(dir) {
			_ = os.Remove(filepath.Join(dir, "s"))
			_ = os.Remove(dir) // Not with what is in it: there is nothing else of ours.
		}
	}
}

// left says whether dir is of a plugin that is gone.
func left(dir string) bool {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || !mine(info) || time.Since(info.ModTime()) < time.Minute { // One that starts has it before it listens.
		return false
	}
	if strings.Trim(strings.TrimPrefix(filepath.Base(dir), place), "0123456789") != "" { // As os.MkdirTemp names it.
		return false
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) > 1 || len(files) == 1 && files[0].Name() != "s" {
		return false
	}
	if len(files) == 0 {
		return true
	}
	conn, err := net.DialTimeout("unix", filepath.Join(dir, "s"), time.Second)
	if err == nil {
		_ = conn.Close()
	}
	return errors.Is(err, errNobody) // Any other error, as a timeout, says nothing of it.
}
