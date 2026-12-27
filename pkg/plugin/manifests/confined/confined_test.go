package confined

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

const some Work = "test"

var kept [][]byte

// work does what its input names.
func work(p *Process, input []byte) []byte {
	name, rest, _ := strings.Cut(string(input), " ")
	p.Note([]byte(name))
	switch name {
	case "echo":
		return []byte(rest)
	case "environment":
		return []byte(strings.Join(append(os.Environ(), os.Args[1:]...), "\n"))
	case "pid":
		return p.Ask([]byte(strconv.Itoa(os.Getpid())))
	case "endless":
		p.Ask([]byte(strconv.Itoa(os.Getpid())))
		for n := 0; ; n++ {
			_ = n
		}
	case "steps":
		for {
			block := make([]byte, 1<<20)
			for i := range block {
				block[i] = 1
			}
			kept = append(kept, block)
		}
	case "block":
		kept = append(kept, make([]byte, 16<<30))
		for i := range kept[0] {
			kept[0][i] = 1
		}
	case "deep":
		var down func(int) int
		down = func(n int) int { return down(n+1) + 1 }
		return []byte(strconv.Itoa(down(0)))
	case "output":
		return make([]byte, 2<<20)
	case "asks":
		for {
			p.Ask(make([]byte, 1000))
		}
	case "prints":
		log.Print("canary-log")
		slog.Error("canary-slog")
		fmt.Println("canary-stdout")
		fmt.Fprintln(os.Stderr, "canary-stderr")
		println("canary-println")
		panic("canary-panic")
	}
	return nil
}

func TestMain(m *testing.M) {
	if some.Main(work) {
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "holder" { // A program that is killed while its process works.
		_, _ = some.Run(context.Background(), small, []byte("endless"), func(_ context.Context, pid []byte) ([]byte, error) { fmt.Println(string(pid)); return nil, nil })
		return
	}
	if len(os.Args) == 2 && strings.HasPrefix(os.Args[1], "unwatched-") {
		unwatched(os.Args[1])
		return
	}
	os.Exit(m.Run())
}

var small = Limits{Memory: 128 << 20, Time: 20 * time.Second, Output: 1 << 20}

func nothing(context.Context, []byte) ([]byte, error) { return nil, nil }

func TestAProcessHasNothingOfTheProgram(t *testing.T) {
	t.Setenv("KUBECONFIG", "canary")
	t.Setenv("OMNIVIEW_TOKEN", "canary")
	out, err := some.Run(t.Context(), small, []byte("environment"), nothing)
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.Lines(string(out)) {
		switch name, _, _ := strings.Cut(strings.TrimSpace(line), "="); name {
		case "GOTRACEBACK", "GOMAXPROCS", "GORACE", "SYSTEMROOT", some.argument():
		default:
			t.Errorf("the process has %s", line)
		}
	}
}

func TestALimitEndsTheProcessAlone(t *testing.T) {
	quick := small
	quick.Time = time.Second
	for name, c := range map[string]struct {
		limits Limits
		why    string
	}{
		"steps": {small, Memory}, "block": {small, Memory}, "deep": {small, Memory}, "output": {small, Output}, "asks": {small, Output}, "endless": {quick, Time}, "prints": {small, Crash},
	} {
		start := time.Now()
		_, err := some.Run(t.Context(), c.limits, []byte(name), nothing)
		var ended *Ended
		if !errors.As(err, &ended) || ended.Why != c.why || string(ended.Note) != name || strings.Contains(err.Error(), "canary") {
			t.Errorf("%s: %v %+v", name, err, ended)
		}
		t.Log(name, time.Since(start).Round(time.Millisecond))
	}
	if out, err := some.Run(t.Context(), small, []byte("echo here"), nothing); err != nil || string(out) != "here" {
		t.Errorf("%s %v", out, err)
	}
}

func TestNothingOfItIsPrinted(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = w, w
	_, err = some.Run(t.Context(), small, []byte("prints"), nothing)
	os.Stdout, os.Stderr = stdout, stderr
	_ = w.Close()
	printed, _ := io.ReadAll(r)
	if err == nil || len(printed) != 0 || strings.Contains(err.Error(), "canary") {
		t.Errorf("%v, printed %q", err, printed)
	}
}

func TestACancelEndsTheProcess(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var pid int
	start := time.Now()
	_, err := some.Run(ctx, small, []byte("endless"), func(_ context.Context, body []byte) ([]byte, error) {
		pid, _ = strconv.Atoi(string(body))
		time.AfterFunc(200*time.Millisecond, cancel)
		return nil, nil
	})
	if took := time.Since(start); !errors.Is(err, context.Canceled) || pid == 0 || alive(pid) || took > 10*time.Second { // It ends itself after 25 seconds.
		t.Errorf("%v after %v, process %d is there: %v", err, took, pid, alive(pid))
	}
}

func TestAnErrorOfAnAnswerEndsTheProcess(t *testing.T) {
	mine := errors.New("mine")
	if _, err := some.Run(t.Context(), small, []byte("pid"), func(context.Context, []byte) ([]byte, error) { return nil, mine }); !errors.Is(err, mine) {
		t.Error(err)
	}
}

// Nothing of the program runs any more when it is killed, so the process has to notice by itself.
func TestAProcessEndsWithTheProgram(t *testing.T) {
	holder := exec.Command(os.Args[0], "holder")
	out, err := holder.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	line, _ := bufio.NewReader(out).ReadString('\n')
	pid, _ := strconv.Atoi(strings.TrimSpace(line))
	if pid == 0 || !alive(pid) {
		t.Fatalf("no process: %q", line)
	}
	_ = holder.Process.Kill()
	_ = holder.Wait()
	for range 100 {
		if !alive(pid) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("process %d outlived the program", pid)
}

func TestAProgramThatDoesNotCallMainStartsNothing(t *testing.T) {
	if _, err := Work("unknown").Run(t.Context(), small, nil, nothing); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
}

// An update can put another binary where the program came from. It gets nothing to work on.
func TestAProcessOfAnotherBinaryGetsNothing(t *testing.T) {
	var sent, from bytes.Buffer
	_ = send(&from, hello, []byte("another build"))
	var last []byte
	_, err := converse(t.Context(), &sent, &from, small, []byte("canary"), nothing, &last)
	if !errors.Is(err, ErrReplaced) || strings.Contains(sent.String(), "canary") {
		t.Errorf("%v, sent %q", err, sent.String())
	}
}

func TestAFrameThatOnlyClaimsToBeLarge(t *testing.T) {
	if _, _, err := receive(bytes.NewReader([]byte{result, 0xff, 0xff, 0xff, 0xff}), 100); !errors.Is(err, errTooLong) {
		t.Error(err)
	}
}
