package kustomize

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// unchecked renders without the checks that refuse an entry by name, so a test reaches what is behind them.
const unchecked confined.Work = "unchecked"

func uncheckedWork(p *confined.Process, input []byte) []byte {
	seal()
	p.Note([]byte("began"))
	if where, ok := strings.CutPrefix(string(input), "probe "); ok {
		var out []string
		_, err := net.DialTimeout("tcp", where, time.Second)
		out = append(out, fmt.Sprint("dial ", err == nil))
		_, err = (&http.Client{}).Get("http://" + where) //nolint:bodyclose,noctx // It has no answer.
		out = append(out, fmt.Sprint("get ", err == nil))
		self, _ := os.Executable()
		out = append(out, fmt.Sprint("run ", exec.Command(self, "-test.run=^$").Run() == nil)) //nolint:gosec // This test.
		_, err = os.ReadFile(self)
		out = append(out, fmt.Sprint("read ", err == nil))
		_, err = os.Create(filepath.Join(filepath.Dir(self), "canary"))
		out = append(out, fmt.Sprint("write ", err == nil))
		return []byte(strings.Join(out, ", "))
	}
	_, err := (&work{files: newFiles(p), known: map[string]*kustomization{}}).render(string(input))
	return fmt.Append(nil, err)
}

func TestARenderHasNoNetworkNoProgramAndNoFile(t *testing.T) {
	var asked atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { asked.Add(1) }))
	defer server.Close()
	ran := filepath.Join(t.TempDir(), "ran")
	if runtime.GOOS != "windows" { // Every program that a build could look for says that it ran.
		programs := t.TempDir()
		for _, name := range []string{"git", "helm", "docker", "sh"} {
			if err := os.WriteFile(filepath.Join(programs, name), []byte("#!/bin/sh\necho ran >> '"+ran+"'\n"), 0o700); err != nil { //nolint:gosec // It has to run.
				t.Fatal(err)
			}
		}
		t.Setenv("PATH", programs)
		if exec.Command("git").Run() != nil || os.Remove(ran) != nil {
			t.Fatal("the programs of the test do not run")
		}
	}
	function := "apiVersion: example.com/v1\nkind: Maker\nmetadata:\n  name: x\n  annotations:\n    config.kubernetes.io/function: |\n      "
	dir := folderOf(t, map[string]string{
		"file/kustomization.yaml":  "resources: ['" + server.URL + "/a.yaml']",
		"clone/kustomization.yaml": "resources: ['" + server.URL + "/a/b.git//c']",
		"patch/kustomization.yaml": "resources: [web.yaml]\npatches: [{path: '" + server.URL + "/p.yaml'}]", "patch/web.yaml": deployment,
		"chart/kustomization.yaml": "helmCharts:\n- {name: redis, repo: '" + server.URL + "'}",
		"exec/kustomization.yaml":  "generators: [f.yaml]", "exec/f.yaml": function + "exec: {path: git}\n",
		"container/kustomization.yaml": "generators: [f.yaml]", "container/f.yaml": function + "container: {image: x, network: true}\n",
	})
	at, err := openFolder(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = at.root.Close() }()
	for name, why := range map[string]refusal{"file": remote, "clone": remote, "patch": remote, "chart": helmChart, "exec": function_, "container": function_} {
		out, err := unchecked.Run(t.Context(), limits, []byte(name), at.answer)
		if err != nil || whyFailed(errors.New(string(out))) != why {
			t.Errorf("%s: %s %v", name, out, err)
		}
	}
	if runtime.GOOS != "windows" {
		out, err := unchecked.Run(t.Context(), limits, []byte("probe "+strings.TrimPrefix(server.URL, "http://")), at.answer)
		if string(out) != "dial false, get false, run false, read false, write false" {
			t.Errorf("%s %v", out, err)
		}
	}
	if _, err := os.Stat(ran); err == nil || asked.Load() != 0 {
		t.Errorf("a program ran: %v, requests: %d", err == nil, asked.Load())
	}
}

const function_ = function

func TestTheProcessGivesTheSameAnswers(t *testing.T) {
	inProcess(t)
	dir := folderOf(t, shop())
	began := time.Now()
	for _, asked := range []request{{Do: askScan}, {Do: askSteps, Path: "overlays/production"}, {Do: askCompare, Path: "overlays/staging", To: "overlays/eu"}} {
		_, alone := do(t, dir, asked)
		runConfined = withoutProcess
		_, here := do(t, dir, asked)
		runConfined = renders.Run
		if alone != here || strings.Contains(here, `"code"`) {
			t.Errorf("%s\n%s", alone, here)
		}
	}
	t.Log(time.Since(began))
}

// Kustomize keeps its schemas and the engine its reasons, so nothing of one render may be there for the next.
func TestNothingOfOneRenderReachesTheNext(t *testing.T) {
	inProcess(t)
	schema := `{"definitions": {"com.example.v1.Thing": {"type": "object", "x-kubernetes-group-version-kind": [{"group": "example.com", "version": "v1", "kind": "Thing"}],
		"properties": {"spec": {"type": "object", "properties": {"parts": {"type": "array", "x-kubernetes-patch-merge-key": "name", "x-kubernetes-patch-strategy": "merge",
		"items": {"type": "object", "properties": {"name": {"type": "string"}, "size": {"type": "string"}}}}}}}}}}`
	patch := "resources: [../base]\npatches: [{path: p.yaml}]\n"
	thing := func(parts string) string {
		return "apiVersion: example.com/v1\nkind: Thing\nmetadata: {name: x}\nspec: {parts: " + parts + "}\n"
	}
	dir := folderOf(t, map[string]string{
		"base/kustomization.yaml": "resources: [x.yaml]", "base/x.yaml": thing("[{name: a, size: s}, {name: b, size: s}]"),
		"a/kustomization.yaml": patch + "openapi: {path: s.json}\n", "a/s.json": schema, "a/p.yaml": thing("[{name: a, size: l}]"),
		"b/kustomization.yaml": patch, "b/p.yaml": thing("[{name: a, size: l}]"),
		"big/kustomization.yaml": "resources: [x.yaml]", "big/x.yaml": strings.Repeat("#", maxFile+1),
		"bad/kustomization.yaml": "namespace: x\npatches: [{path: p.yaml}]", "bad/p.yaml": thing("[]"),
	})
	for _, r := range []request{{Path: "a", To: "b"}, {Path: "b", To: "a"}} {
		r.Do = askCompare
		if out, text := do(t, dir, r); out.Change == nil || len(out.Change.Changed) != 1 {
			t.Errorf("%+v: %s", r, text)
		}
	}
	// The schema is an entry too, and the ones before it do not have it.
	if out, text := do(t, dir, request{Do: askSteps, Path: "a"}); len(out.Steps) != 3 || out.Steps[2].State != stepChanges {
		t.Error(text)
	}
	out, _ := do(t, dir, request{Do: askCompare, Path: "big", To: "bad"})
	if len(out.Problems) != 2 || out.Problems[0].Code != tooLarge || out.Problems[1].Code != noTarget {
		t.Errorf("%+v", out.Problems)
	}
}

func limitedTo(t *testing.T, to confined.Limits) {
	former := limits
	limits = to
	t.Cleanup(func() { limits = former })
}

// diamonds are folders that each use the two below, so a build doubles its work at each level.
func diamonds(levels int) map[string]string {
	files := map[string]string{"y/kustomization.yaml": "namePrefix: y-\nresources: [web.yaml]\n", "y/web.yaml": service, "z/kustomization.yaml": "resources: [web.yaml]\n", "z/web.yaml": service}
	below := []string{"../y", "../z"}
	for i := range levels {
		for _, side := range []string{"a", "b"} {
			files[fmt.Sprintf("%s%d/kustomization.yaml", side, i)] = fmt.Sprintf("namePrefix: %s-\nresources: [%s, %s]\n", side, below[0], below[1])
		}
		below = []string{fmt.Sprintf("../a%d", i), fmt.Sprintf("../b%d", i)}
	}
	files["app/kustomization.yaml"] = "resources: [" + below[0] + "]\n"
	return files
}

// No case depends on how fast the computer is: the first never ends, and the other has all the time it needs.
func TestALimitEndsTheRender(t *testing.T) {
	inProcess(t)
	former := patience
	patience = time.Hour
	t.Cleanup(func() { patience = former })
	for name, c := range map[string]struct {
		files  map[string]string
		limits confined.Limits
		why    refusal
	}{
		"a hang":          {diamonds(40), confined.Limits{Memory: 4 << 30, Time: 500 * time.Millisecond, Output: 32 << 20}, "time"},
		"too much memory": {data(12, 1<<20), confined.Limits{Memory: 32 << 20, Time: time.Hour, Output: 32 << 20}, "memory"},
		"little memory":   {data(12, 4), confined.Limits{Memory: 32 << 20, Time: time.Hour, Output: 32 << 20}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			dir := folderOf(t, c.files)
			limitedTo(t, c.limits)
			out, _ := do(t, dir, request{Do: askResult, Path: "app"})
			if c.why == "" && len(out.Objects) != 1 || c.why != "" && (len(out.Problems) != 1 || out.Problems[0].Code != c.why) {
				t.Errorf("%+v", out)
			}
		})
	}
}

// data is a kustomization with one object of so many files. All of them are read before anything is made of them.
func data(files, size int) map[string]string {
	out := map[string]string{}
	var names []string
	for i := range files {
		name := fmt.Sprintf("%d.txt", i)
		out["app/"+name] = strings.Repeat("x", size)
		names = append(names, name)
	}
	out["app/kustomization.yaml"] = "configMapGenerator:\n- {name: c, files: [" + strings.Join(names, ", ") + "]}\n"
	return out
}

func TestAResultHasALimit(t *testing.T) {
	objects, rendered := maxObjects, maxRendered
	t.Cleanup(func() { maxObjects, maxRendered = objects, rendered })
	dir := folderOf(t, shop())
	for _, c := range []struct {
		objects, size int
		why           refusal
	}{{3, 10_000, ""}, {2, 10_000, manyObjects}, {3, 500, largeOutput}} {
		maxObjects, maxRendered = c.objects, c.size
		out, _ := do(t, dir, request{Do: askResult, Path: "base"})
		if c.why == "" && len(out.Objects) != 3 || c.why != "" && (len(out.Problems) != 1 || out.Problems[0].Code != c.why || len(out.Objects) != 0) {
			t.Errorf("%+v: %+v", c, out)
		}
	}
	// What is read has one too.
	if out, _ := do(t, folderOf(t, map[string]string{"app/kustomization.yaml": "resources: [x.yaml]", "app/x.yaml": strings.Repeat("#", maxFile+1)}), request{Do: askResult, Path: "app"}); len(out.Problems) != 1 || out.Problems[0].Code != tooLarge {
		t.Errorf("%+v", out.Problems)
	}
}

// A disk that does not answer cannot be interrupted, and the person can stop waiting.
func TestAFolderThatDoesNotAnswerIsLeft(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	end := make(chan struct{})
	defer close(end)
	if _, err := within(ctx, func() (int, error) { <-end; return 1, nil }); !errors.Is(err, context.DeadlineExceeded) {
		t.Error(err)
	}
}

// Added and removed would be a guess when nobody knows which object is which.
func TestAComparisonWithoutMarksHasNoVerdict(t *testing.T) {
	dir := folderOf(t, shop())
	for want, end := range map[refusal]func() ([]byte, error){
		outOfTime: func() ([]byte, error) { return nil, &confined.Ended{Why: confined.Time} },
		ambiguous: func() ([]byte, error) { return []byte(`{"Answer":{"problems":[]},"Failed":"build"}`), nil },
	} {
		runConfined = func(ctx context.Context, l confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
			if strings.Contains(string(input), `"Do":"mark","Path":"overlays/production"`) {
				return end()
			}
			return withoutProcess(ctx, l, input, answers)
		}
		out, text := do(t, dir, request{Do: askCompare, Path: "overlays/staging", To: "overlays/production"})
		runConfined = withoutProcess
		if out.Change != nil || len(out.Problems) != 1 || out.Problems[0].Code != want || out.Problems[0].File != "overlays/production/kustomization.yaml" {
			t.Error(text)
		}
	}
}

// Each open request holds its files, so no more than a few are open, and steps do not keep the others waiting.
func TestRequestsWaitForTheirPlace(t *testing.T) {
	former := queueing
	queueing = 50 * time.Millisecond
	entered, end := make(chan struct{}, 9), make(chan struct{})
	runConfined = func(ctx context.Context, _ confined.Limits, _ []byte, _ func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
		entered <- struct{}{}
		<-end
		return nil, &confined.Ended{Why: confined.Crash}
	}
	var open sync.WaitGroup
	t.Cleanup(func() { queueing, runConfined = former, withoutProcess })
	dir := folderOf(t, shop())
	for _, what := range []string{askSteps, askResult, askResult} {
		open.Go(func() { _, _ = run(context.Background(), dir, request{Do: what, Path: "base"}) })
		<-entered
	}
	for _, what := range []string{askSteps, askScan} {
		if out, _ := do(t, dir, request{Do: what, Path: "base"}); len(out.Problems) != 1 || out.Problems[0].Code != busy {
			t.Errorf("%s: %+v", what, out)
		}
	}
	close(end)
	open.Wait()
}

func TestStepsHaveOneProcessAtATime(t *testing.T) {
	var now, most atomic.Int32
	runConfined = func(ctx context.Context, l confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
		most.Store(max(most.Load(), now.Add(1)))
		defer now.Add(-1)
		return withoutProcess(ctx, l, input, answers)
	}
	defer func() { runConfined = withoutProcess }()
	if out, _ := do(t, folderOf(t, shop()), request{Do: askSteps, Path: "overlays/production"}); len(out.Steps) != 6 || most.Load() != 1 {
		t.Errorf("%d at a time, %+v", most.Load(), out)
	}
}

// An entry that failed can need a later one, so without that one nobody says that it is wrong.
func TestALimitAfterAFailureLeavesItUnknown(t *testing.T) {
	runConfined = func(ctx context.Context, l confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
		if strings.Contains(string(input), `"Do":"render"`) && strings.Contains(string(input), `"Upto":3`) {
			return nil, &confined.Ended{Why: confined.Time}
		}
		return withoutProcess(ctx, l, input, answers)
	}
	defer func() { runConfined = withoutProcess }()
	dir := folderOf(t, map[string]string{"web.yaml": deployment, "p.yaml": service, "kustomization.yaml": "resources: [web.yaml]\npatches: [{path: p.yaml}]\nnamespace: x\n"})
	out, _ := do(t, dir, request{Do: askSteps, Path: "."})
	if len(out.Steps) != 3 || out.Steps[1].State != stepUnknown || out.Steps[2].State != stepUnknown || len(out.Problems) != 1 || out.Problems[0].Code != outOfTime || out.Problems[0].Field != "" {
		t.Errorf("%+v", out)
	}
}

func TestAnEntryThatNobodyProvedSaysSo(t *testing.T) {
	runConfined = func(ctx context.Context, l confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
		if !strings.Contains(string(input), `"Lacks":0`) {
			return nil, &confined.Ended{Why: confined.Time}
		}
		return withoutProcess(ctx, l, input, answers)
	}
	defer func() { runConfined = withoutProcess }()
	dir := folderOf(t, map[string]string{"web.yaml": deployment, "kustomization.yaml": "resources: [web.yaml]\nimages: [{name: gone, newTag: '1'}]\n"})
	if out, _ := do(t, dir, request{Do: askSteps, Path: "."}); len(out.Steps) != 2 || out.Steps[1].State != stepAlone {
		t.Errorf("%+v", out)
	}
}
