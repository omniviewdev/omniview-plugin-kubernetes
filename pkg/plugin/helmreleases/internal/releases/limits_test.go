package releases

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func byName(r *http.Request) bool {
	return payload(r) && strings.Contains(r.URL.RawQuery, "metadata.name")
}
func isWatch(r *http.Request) bool { return r.URL.Query().Get("watch") != "" }
func isPage(r *http.Request) bool  { return payload(r) && r.URL.Query().Get("limit") == "25" }

func TestAChangedRecordIsNotReadInALoop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 3)
		var down, broken atomic.Bool
		var reads atomic.Int32
		broken.Store(true)
		reader := between(t, server, func(r *http.Request) int {
			switch {
			case isWatch(r) && down.Load():
				return 503
			case byName(r) && strings.Contains(r.URL.RawQuery, "app-0001"):
				if broken.Load() {
					return 500
				}
				reads.Add(1)
			}
			return 0
		})
		reader.pause = pauseBefore
		w := followed(t, reader, Scope{})
		eventually(t, "no failure", func() bool {
			for _, row := range w.Rows(w.Stored()) {
				if row.Payload == PayloadFailed {
					return true
				}
			}
			return false
		})
		synctest.Wait() // The watch is open.
		down.Store(true)
		server.CloseWatches()
		time.Sleep(50 * time.Millisecond)
		server.Put(helmtest.Release("team", "app-0001", 1, "superseded", nil)) // Same revision, new resource version.
		broken.Store(false)
		time.Sleep(3 * time.Second)
		if n := reads.Load(); n == 0 || n > 5 {
			t.Errorf("one changed record was read %d times in 3 s while the watch is down", n)
		}
		// An answer that hears of no event takes the newer record as it is.
		rows, err := reader.List(t.Context(), Scope{})
		if err != nil || rows[1].Payload != PayloadRead || rows[1].Status != "superseded" {
			t.Errorf("%+v %v", rows, err)
		}
	})
}

func TestChangedRecordsAreNotPagedInALoop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 200)
		var down, broken atomic.Bool
		var pages, named atomic.Int32
		broken.Store(true)
		reader := between(t, server, func(r *http.Request) int {
			switch {
			case isWatch(r) && down.Load():
				return 503
			case payload(r) && broken.Load():
				return 500
			case isPage(r):
				pages.Add(1)
			case byName(r):
				named.Add(1)
			}
			return 0
		})
		reader.pause = pauseBefore
		followed(t, reader, Scope{})
		synctest.Wait() // The watch is open.
		down.Store(true)
		server.CloseWatches()
		time.Sleep(50 * time.Millisecond)
		for i := range 60 {
			server.Put(helmtest.Release("team", fmt.Sprintf("app-%04d", i), 1, "deployed", nil))
		}
		broken.Store(false)
		time.Sleep(5 * time.Second)
		if pages.Load() > 24 || named.Load() > 240 {
			t.Errorf("200 releases: %d pages and %d named reads in 5 s while the watch is down", pages.Load(), named.Load())
		}
	})
}

func TestALeavingReaderIsNoOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var slow atomic.Bool
		slow.Store(true)
		server := filled(t, 8)
		var open atomic.Int32
		reader := between(t, server, func(r *http.Request) int {
			if payload(r) && slow.Load() {
				open.Add(1)
				defer open.Add(-1)
				select {
				case <-r.Context().Done():
				case <-time.After(5 * time.Second):
				}
			}
			return 0
		})
		reader.pause = pauseBefore
		for range 6 {
			w, err := reader.Follow(t.Context(), []Scope{{}}, true)
			if err != nil {
				t.Fatal(err)
			}
			for i := 0; open.Load() < 8 && i < 100; i++ {
				time.Sleep(5 * time.Millisecond)
			}
			w.Close()
			for i := 0; open.Load() > 0 && i < 100; i++ {
				time.Sleep(5 * time.Millisecond)
			}
			reader.mu.Lock()
			reader.hold.until = time.Time{} // Pretend that the person took longer than the pause.
			reader.mu.Unlock()
		}
		// One more visit that is cut short, then the reader stays and the cluster is fast.
		ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
		_, _ = reader.List(ctx, Scope{})
		cancel()
		slow.Store(false)
		started := time.Now()
		w := followed(t, reader, Scope{})
		for time.Since(started) < 5*time.Second {
			done := 0
			for _, row := range w.Rows(w.Stored()) {
				if row.Payload == PayloadRead {
					done++
				}
			}
			if done == 8 {
				t.Logf("rows are read after %v", time.Since(started))
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		reader.mu.Lock()
		pause := time.Until(reader.hold.until)
		reader.mu.Unlock()
		if time.Since(started) > time.Second {
			t.Errorf("a healthy cluster is not asked: hold for another %v", pause.Round(time.Second))
		}
	})
}

func TestAListDuringTheFillReadsNoPageAgain(t *testing.T) {
	server := filled(t, 1000)
	var pages atomic.Int32
	reader := between(t, server, func(r *http.Request) int {
		if isPage(r) {
			pages.Add(1)
			time.Sleep(10 * time.Millisecond)
		}
		return 0
	})
	followed(t, reader, Scope{})
	for pages.Load() < 5 {
		time.Sleep(time.Millisecond)
	}
	if _, err := reader.List(t.Context(), Scope{}); err != nil {
		t.Fatal(err)
	}
	if pages.Load() > 45 {
		t.Errorf("%d pages for 40 pages of records (list during fill)", pages.Load())
	}
	pages.Store(0)
	fresh := between(t, server, func(r *http.Request) int {
		if isPage(r) {
			pages.Add(1)
		}
		return 0
	})
	var both sync.WaitGroup
	for range 3 {
		both.Go(func() { _, _ = fresh.List(t.Context(), Scope{}) })
	}
	both.Wait()
	if pages.Load() > 45 {
		t.Errorf("%d pages for 40 pages of records (three lists at once)", pages.Load())
	}
}

func TestAShortFaultDoesNotTurnPagesIntoSingleReads(t *testing.T) {
	server := filled(t, 1000)
	var pages, named atomic.Int32
	reader := between(t, server, func(r *http.Request) int {
		if isPage(r) {
			if n := pages.Add(1); n == 3 || n == 4 {
				return 503
			}
		}
		if byName(r) {
			named.Add(1)
		}
		return 0
	})
	settled(t, followed(t, reader, Scope{}))
	if named.Load() > 100 {
		t.Errorf("%d single reads after 2 failed pages (%d pages)", named.Load(), pages.Load())
	}
}

func TestBadRecordsDoNotHoldBackAnUpgrade(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 30)
		reader := between(t, server, func(r *http.Request) int {
			if byName(r) && strings.Contains(r.URL.RawQuery, "app-000") {
				return 500
			}
			if isPage(r) {
				return 500
			}
			return 0
		})
		reader.pause = func(n int) time.Duration { return pauseBefore(n) / 5 } // 6 s for 30 s.
		w := followed(t, reader, Scope{})
		time.Sleep(8 * time.Second)
		reader.mu.Lock()
		t.Logf("outages %d, hold %v", reader.hold.tries, time.Until(reader.hold.until))
		reader.mu.Unlock()
		var worst time.Duration
		for rev := 2; rev < 7; rev++ {
			server.Put(helmtest.Release("team", "app-0020", rev, "deployed", nil))
			started := time.Now()
			for {
				if rows := w.Rows([]Key{{Namespace: "team", Name: "app-0020"}}); rows[0].Revision == rev && rows[0].Payload == PayloadRead || time.Since(started) > 8*time.Second {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			worst = max(worst, time.Since(started))
		}
		if worst > 2*time.Second {
			t.Errorf("10 bad records delay the payload of another release by %v (pauses are 1/5)", worst)
		}
	})
}

func TestRowsDoNotWaitForTheWatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 3)
		reader := between(t, server, func(r *http.Request) int {
			if isWatch(r) {
				<-r.Context().Done()
			}
			return 0
		})
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		w, err := reader.Follow(ctx, []Scope{{}}, true)
		if err != nil {
			counts := counted(server)
			t.Fatalf("the metadata was read (%v), and no row is shown: %v", counts, err)
		}
		w.Close()
	})
}

func noted(template, rendered string) string {
	text, _ := notes(rendered, []byte(`{"chart":{"templates":[{"name":"templates/NOTES.txt","data":"`+base64.StdEncoding.EncodeToString([]byte(template))+`"}]}}`))
	return text
}

func TestNotesTellNeitherTheEndNorTheLengthOfAValue(t *testing.T) {
	template := "Your password:\n{{ .Values.password }}\nSee {{ .Values.host }}\n{{ .Release.Name }}2x\n"
	want := noted(template, "Your password:\nother\nSee h\n")
	for _, value := range []string{"hunter2x", "a\nb\nc", "a\n\nb2x"} {
		if got := noted(template, "Your password:\n"+value+"\nSee h\n"); got != want {
			t.Errorf("%q:\n%s\n--\n%s", value, got, want)
		}
	}
	if want != "Your password:\n<hidden>\nSee <hidden>" {
		t.Errorf("%q", want)
	}
}

func TestAPlaceTellsNotHowAHiddenNameSorts(t *testing.T) {
	document := func(key, value string) string {
		return "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\ndata: {alpha: '" + value + "', omega: '" + value + "', " + key + ": '" + value + "'}"
	}
	words := func(key string) string {
		config := func(value string) map[string]any { return map[string]any{"alpha": value, "omega": value, key: value} }
		got := compared(t, map[string]any{"manifest": manifestOf(document(key, "1")), "config": config("1")}, map[string]any{"manifest": manifestOf(document(key, "2")), "config": config("2")})
		return fieldWords(got.Objects[0].FieldList) + "\n" + fieldWords(got.Values)
	}
	if a, b := words("beta77x"), words("zeta77x"); a != b || !strings.Contains(a, "data.* differs hidden") {
		t.Errorf("%s\n--\n%s", a, b)
	}
}

func TestALongHistoryHidesNothingOfTheNewestRevision(t *testing.T) {
	t.Parallel()
	server := kubetest.InMemory(t)
	for n := 1; n <= 20; n++ {
		script := fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: dash}\ndata:\n  a.sh: 'echo %d && ls *%s'", n, strings.Repeat("x", 100<<10))
		server.Put(stored(t, n, map[string]any{"manifest": manifestOf(script, configMap("other", "1"))}))
	}
	// Even when older revisions use up what they may.
	for n := 21; n <= 24; n++ {
		server.Put(stored(t, n, map[string]any{"manifest": manifestOf(aliased(7000+n, 1000), configMap("other", "1"))}))
	}
	reader := between(t, server, func(*http.Request) int { return 0 })
	got, err := reader.Describe(t.Context(), "payments", "checkout")
	if err != nil || got.Skipped != 0 || len(got.Objects) != 2 {
		t.Fatalf("%d skipped, %v, %v", got.Skipped, got.Objects, err)
	}
	for _, row := range got.History {
		if c := row.Change; c.ObjectsKnown && c.Removed+c.Added != 0 && row.Revision != 21 {
			t.Errorf("revision %d claims %+v", row.Revision, c)
		}
	}
}

// The client of Kubernetes reads anything with items as a list, and sends what is in it. So such a document is no object
// of its own, whatever its kind says, and a kind that only ends in List is one.
func TestAnythingWithItemsIsNoObjectOfItsOwn(t *testing.T) {
	own := "apiVersion: net.example.com/v1\nkind: AllowList\nmetadata: {name: a}\nspec: {}\n---\napiVersion: net.example.com/v1\nkind: AllowList\nmetadata: {name: c}\nitems: []"
	list := "apiVersion: apps/v1\nkind: DeploymentList\nitems: [{apiVersion: apps/v1, kind: Deployment, metadata: {name: b}}]"
	got, err := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(own, list)})).Describe(t.Context(), "payments", "checkout")
	if err != nil || len(got.Objects) != 2 || got.Skipped != 1 {
		t.Errorf("objects %v, %d skipped, %v", got.Objects, got.Skipped, err)
	}
}

func TestAManifestOfManySmallValuesIsBounded(t *testing.T) {
	var documents []string
	for i := range 8 {
		documents = append(documents, fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a%d}\ny: [%s]", i, strings.TrimSuffix(strings.Repeat("{},", 340_000), ",")))
	}
	reader := serve(t, stored(t, 1, map[string]any{"manifest": manifestOf(documents...)}))
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	got, err := reader.Manifest(t.Context(), "payments", "checkout", 1, manifests.Object{APIVersion: "v1", Kind: "ConfigMap", Name: "a0", Namespace: ""}, false)
	runtime.ReadMemStats(&after)
	if grown := (after.TotalAlloc - before.TotalAlloc) >> 20; err != nil || got.Withheld == "" || grown > 500 {
		t.Errorf("allocated %d MB in total, withheld %q, %v", grown, got.Withheld, err)
	}
}

func TestPartsThatWereNotJudgedCloseBothAnswers(t *testing.T) {
	image := fmt.Sprintf(webText, "web", "r/app:1.2")
	for name, extra := range map[string]map[string]any{
		"plain text": {"manifest": manifestOf(image, "just text")},
		"bad item":   {"manifest": manifestOf(image, "apiVersion: v1\nkind: List\nitems: [5]")},
		"bad hook":   {"manifest": manifestOf(image), "hooks": []any{map[string]any{"name": "h", "kind": "Job", "manifest": "a: ["}}},
	} {
		answer, err := serve(t, stored(t, 1, extra)).Manifest(t.Context(), "payments", "checkout", 1, manifests.Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", Namespace: ""}, false)
		if err != nil || answer.Withheld == "" || strings.Contains(answer.Text, "1.2") {
			t.Errorf("%s: %+v %v", name, answer, err)
		}
		if got := compared(t, map[string]any{"manifest": manifestOf(fmt.Sprintf(webText, "web", "r/app:1.1"))}, extra); got.Withheld == "" || strings.Contains(fmt.Sprint(got.Object()), "r/app") {
			t.Errorf("%s: %+v", name, got)
		}
	}
}
