package operate

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// asks is how often f asked the API server for each thing.
func (l lab) asks(f func()) map[string]int {
	l.t.Helper()
	l.api.mu.Lock()
	from := len(l.tape)
	l.api.mu.Unlock()
	f()
	l.api.mu.Lock()
	defer l.api.mu.Unlock()
	out := map[string]int{}
	for _, it := range l.tape[from:] {
		what, _, _ := strings.Cut(it.what, "?")
		out[what]++
	}
	return out
}

func total(asked map[string]int) (n int) {
	for _, times := range asked {
		n += times
	}
	return n
}

// What the cluster serves is asked once for a plan, though a plan has two clients.
func TestAPlanAsksOnceWhatTheClusterServes(t *testing.T) {
	l := newUpgradeLab(t, nil)
	asked := l.asks(func() { l.plans(upgradeOptions(), ofRepository("")) })
	t.Logf("%d requests for an upgrade", total(asked))
	for _, what := range slices.Sorted(maps.Keys(asked)) {
		path, isRead := strings.CutPrefix(what, "GET ")
		if isRead && (path == "/api" || path == "/apis" || path == "/version" || path == "/api/v1" || strings.HasPrefix(path, "/apis/") && strings.Count(path, "/") == 3) && asked[what] > 1 {
			t.Errorf("%s was asked %d times", what, asked[what])
		}
	}
}

// The newest record is nearly always the deployed one too, and is read once.
func TestAPlanReadsEachRecordOnce(t *testing.T) {
	record := func(revision int) string { return "GET " + secretsAt + keyOf("web", revision) }
	l := newLab(t)
	asked := l.asks(func() {
		if _, err := l.Plan(t.Context(), l.api, shop, options()); err != nil {
			t.Fatal(err)
		}
	})
	t.Logf("%d requests for a rollback", total(asked))
	expect(t, []int{asked[record(1)], asked[record(2)]}, []int{1, 1})

	o := options()
	o.To = 2 // A repair: all three are one record.
	asked = l.asks(func() {
		if _, err := l.Plan(t.Context(), l.api, shop, o); err != nil {
			t.Fatal(err)
		}
	})
	expect(t, asked[record(2)], 1)
}

// A cluster that is too large to be read is not read again by each plan. Any other failure is.
func TestAClusterThatIsTooLargeIsNotReadForEachPlan(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var pods lent[*runs]
		reads := 0
		plan := func(session string, fails error) error {
			_, _, err := pods.of(t.Context(), session, func() (*runs, error) { reads++; return nil, fails })
			return err
		}
		for range 5 {
			expect(t, plan("one", errTooMany), errTooMany)
			time.Sleep(time.Minute)
		}
		t.Logf("five plans in five minutes: %d reads", reads)
		expect(t, reads, 1)
		expect(t, plan("two", errTooMany), errTooMany) // Another login may see less.
		expect(t, reads, 2)
		time.Sleep(tooManyFor)
		expect(t, plan("two", nil), nil)
		expect(t, reads, 3)

		reads = 0
		time.Sleep(time.Hour)
		away := errors.New("away")
		expect(t, []error{plan("one", away), plan("one", away)}, []error{away, away})
		expect(t, reads, 2)
	})
}

// ofMany is a release of n objects, whose former revision has other values.
func ofMany(t *testing.T, n int, how ...func(*release.Release)) lab {
	t.Helper()
	var former, now strings.Builder
	for i := range n {
		former.WriteString(configMap(fmt.Sprintf("c%d", i), "red"))
		now.WriteString(configMap(fmt.Sprintf("c%d", i), "blue"))
	}
	l := newLab(t)
	l.record(3, common.StatusSuperseded, former.String(), how...)
	l.record(4, common.StatusDeployed, now.String(), how...)
	l.install(now.String())
	return l
}

func onServer(r *release.Release) { r.ApplyMethod = string(release.ApplyMethodServerSideApply) }

// The dry run says which version of an object it is for, so the read before it is not done again by Helm's client.
func TestAPlanReadsEachObjectOnce(t *testing.T) {
	for name, stored := range map[string][]func(*release.Release){"by the client": nil, "on the server": {onServer}} {
		t.Run(name, func(t *testing.T) {
			l, o := ofMany(t, 100, stored...), options()
			o.To = 3
			var plan map[string]any
			asked := l.asks(func() { plan = l.planned(o) })
			objects := map[string]int{}
			for what, times := range asked {
				if method, path, _ := strings.Cut(what, " "); strings.HasPrefix(path, objectsAt) {
					objects[method] += times
				}
			}
			t.Logf("%d requests for 100 objects, of them %v", total(asked), objects)
			expect(t, plan["counts"].(map[string]any)[change], any(int64(100)))
			expect(t, objects["GET"], 100)
			for _, it := range l.tape {
				if strings.HasPrefix(it.what, "PATCH "+objectsAt) && !strings.Contains(it.what, "json") && !bytes.Contains(it.body, []byte("resourceVersion")) {
					t.Fatalf("a dry run does not say which version it is for: %s %s", it.what, it.body)
				}
			}
		})
	}
}

// An object that both revisions have is one object. What is still too much says how much it is.
func TestAnObjectOfBothRevisionsCountsOnce(t *testing.T) {
	const many = manifests.MaxObjects/2 + 10
	l, o := ofMany(t, many), options()
	o.To = 3
	expect(t, l.planned(o)["counts"].(map[string]any)[change], any(int64(many)))

	var others strings.Builder
	for i := range many {
		others.WriteString(configMap(fmt.Sprintf("d%d", i), "red"))
	}
	l.record(5, common.StatusDeployed, others.String())
	_, err := l.Plan(t.Context(), l.api, shop, o)
	if err == nil || !strings.Contains(err.Error(), "This change has 1020 objects, and Omniview takes at most 1000.") {
		t.Errorf("the refusal says %v", err)
	}
}

// What changes between the read and the dry run is read anew: the plan says what it becomes from what is there now.
func TestAPlanReadsAnewWhatChangedSince(t *testing.T) {
	for name, stored := range map[string][]func(*release.Release){"by the client": nil, "on the server": {onServer}} {
		t.Run(name, func(t *testing.T) {
			l, o := ofMany(t, 2, stored...), options()
			o.To = 3
			var once sync.Once
			l.on = func(_ http.ResponseWriter, _ *http.Request, c call) bool {
				if c.verb == "patch" && c.name == "c0" {
					once.Do(func() {
						l.put(objectsAt+"c0", func(o map[string]any) { o["data"].(map[string]any)["theirs"] = "yes" })
					})
				}
				return false
			}
			var plan map[string]any
			asked := l.asks(func() { plan = l.planned(o) })
			if asked["GET "+objectsAt+"c0"] < 2 {
				t.Errorf("it was not read anew: %v", asked)
			}
			expect(t, asked["GET "+objectsAt+"c1"], 1)
			var seen []string
			for _, it := range plan["objects"].([]any) {
				object := it.(map[string]any)
				seen = append(seen, fmt.Sprint(object["name"], " ", object["action"], " ", object["after"], " ", object["reason"]))
			}
			expect(t, seen, []string{"c0 change dryRun ", "c1 change dryRun "})
		})
	}
}

// An object that is refused is asked about the old way too, and the plan says why.
func TestAPlanSaysOfARefusalWhatItSaidBefore(t *testing.T) {
	l := newLab(t)
	l.record(3, common.StatusSuperseded, deployment("web:1", "other", 1))
	l.record(4, common.StatusDeployed, deployment("web:2", "web", 1))
	l.install(deployment("web:2", "web", 1))
	o := options()
	o.To = 3
	plan := l.planned(o)
	expect(t, checked(plan, "immutable"), fail)
}

// oneObject is an API server of one object.
type oneObject func(*http.Request) (int, string)

func (f oneObject) RoundTrip(req *http.Request) (*http.Response, error) {
	code, body := f(req)
	return &http.Response{StatusCode: code, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
}

func TestAReadIsUsedAgainOnlyForTheVersionThatItSaw(t *testing.T) {
	version, reads := "7", 0
	var sent []string
	g := &gate{ends: t.Context(), dry: true, base: oneObject(func(req *http.Request) (int, string) {
		object := `{"metadata":{"resourceVersion":"` + version + `"}}`
		if req.Method == http.MethodGet {
			reads++
			return 200, object
		}
		body, _ := io.ReadAll(req.Body)
		if sent = append(sent, string(body)); strings.Contains(string(body), "resourceVersion") && !strings.Contains(string(body), `"`+version+`"`) {
			return 409, `{"kind":"Status","reason":"Conflict"}`
		}
		return 200, object
	})}
	ask := func(method, path, body string) string {
		req, _ := http.NewRequestWithContext(t.Context(), method, "https://cluster"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/merge-patch+json")
		response, err := g.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := peek(response)
		return fmt.Sprint(response.StatusCode, " ", versionOf(got))
	}
	const it, other = "/api/v1/namespaces/shop/secrets/it", "/api/v1/namespaces/shop/secrets/other"
	for range 3 {
		expect(t, ask("GET", it, ""), "200 7") // Nobody asked for it to be held.
	}
	expect(t, reads, 3)
	g.holds(it)
	for range 3 {
		expect(t, []string{ask("GET", it, ""), ask("GET", other, "")}, []string{"200 7", "200 7"})
	}
	expect(t, reads, 7) // One of it, and each of the other.
	expect(t, ask("PATCH", it, `{"data":{"a":null}}`), "200 7")
	expect(t, ask("PATCH", other, `{"data":{}}`), "200 7")
	expect(t, sent, []string{`{"data":{"a":null},"metadata":{"resourceVersion":"7"}}`, `{"data":{}}`})

	version = "8"
	expect(t, []string{ask("GET", it, ""), ask("PATCH", it, `{}`), ask("GET", it, ""), ask("PATCH", it, `{}`)}, []string{"200 7", "409 ", "200 8", "200 8"})
	expect(t, sent[len(sent)-1], `{}`) // The old way: what is read is read anew.

	g.holds(it)
	ask("GET", it, "")
	g.lets(it)
	expect(t, len(g.first), 0)
	version = "9"
	expect(t, ask("GET", it, ""), "200 9")
}
