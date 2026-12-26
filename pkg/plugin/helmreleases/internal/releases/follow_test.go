package releases

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// between puts a hook before the test API server. A hook that answers a code ends the request with it.
func between(t *testing.T, server *kubetest.Server, hook func(*http.Request) int) *Reader {
	t.Helper()
	front := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		code := hook(r)
		if code == 0 {
			server.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		reason := map[int]string{401: "Unauthorized", 403: "Forbidden", 500: "InternalError", 503: "ServiceUnavailable"}[code]
		_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":%q,"code":%d}`, reason, code)
	}))
	from, err := helmtest.Connect(front)
	if err != nil {
		t.Fatal(err)
	}
	reader := New(from, inSecrets)
	reader.pause = func(int) time.Duration { return time.Millisecond }
	return reader
}

func payload(r *http.Request) bool {
	return !strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata")
}

func filled(t *testing.T, n int) *kubetest.Server {
	server := kubetest.Unserved(t)
	for i := range n {
		server.Put(helmtest.Release("team", fmt.Sprintf("app-%04d", i), 1, "deployed", nil))
	}
	return server
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()
	for range 6000 { // A minute. It is a limit for what never comes, not for a slow machine.
		if done() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal(what)
}

// serves waits until the watch of a scope serves its readers. Follow answers before that, and a read of the scope lists it
// by itself until then.
func serves(t *testing.T, reader *Reader, scope Scope) {
	t.Helper()
	eventually(t, "the watch is not open", func() bool { _, open := reader.held(scope); return open })
}

// settled waits until the reader knows every payload, and forgets the changes that told it.
func settled(t *testing.T, w *Watch) []Row {
	t.Helper()
	var rows []Row
	eventually(t, "payloads are missing", func() bool {
		rows = w.Rows(w.Stored())
		for _, row := range rows {
			if row.Payload != PayloadRead {
				return false
			}
		}
		return true
	})
	w.Stored() // A payload that came between the two calls above was told after the first.
	return rows
}

func counted(server *kubetest.Server) map[string]int {
	counts, _ := server.Requests()
	sum := make(map[string]int)
	for words, n := range counts {
		switch {
		case strings.HasPrefix(words, "watch"):
			sum["watches"] += n
		case strings.HasSuffix(words, "metadata"):
			sum["metadata"] += n
		default:
			sum["payloads"] += n
		}
	}
	return sum
}

func TestReadersShareOneWatchThatEndsWithTheLast(t *testing.T) {
	synctest.Test(t, readersShareOneWatch)
}

func readersShareOneWatch(t *testing.T) {
	reader, server := serving(t, fixture("payments", 1, "deployed"), fixture("alpha", 1, "deployed"))
	all := followed(t, reader, Scope{})
	one := followed(t, reader, Scope{"payments", []string{"checkout"}})
	if len(settled(t, all)) != 2 || len(settled(t, one)) != 1 {
		t.Fatal("a reader did not get its own scope")
	}
	// Reads inside of an open watch need no list.
	synctest.Wait()
	if rows, err := reader.List(t.Context(), Scope{Namespace: "payments"}); err != nil || len(rows) != 1 {
		t.Fatalf("%+v %v", rows, err)
	}
	requests(t, server, map[string]int{"list secrets metadata": 1, "watch secrets metadata": 1, "list secrets in payments": 1, "list secrets in alpha": 1})
	// What Helm writes for one upgrade.
	server.Put(fixture("payments", 2, "pending-upgrade"), fixture("payments", 1, "superseded"), fixture("payments", 2, "deployed"))
	if a, b := next(t, all), next(t, one); a != "payments/checkout 2 deployed" || a != b {
		t.Fatalf("%q %q", a, b)
	}
	if rows := all.Rows([]Key{{Namespace: "payments", Name: "checkout"}}); rows[0].Payload != PayloadRead {
		t.Fatalf("a quick change was told without its payload: %+v", rows)
	}
	synctest.Wait()
	requests(t, server, map[string]int{"list secrets in payments": 1})
	server.Delete("payments", "sh.helm.release.v1.checkout.v1")
	server.Delete("payments", "sh.helm.release.v1.checkout.v2")
	if a, b := next(t, all), next(t, one); a != "payments/checkout gone" || b != a {
		t.Fatalf("%q %q", a, b)
	}
	all.Close()
	synctest.Wait()
	if server.Watches() != 1 {
		t.Fatal("the watch ended while a reader was there")
	}
	one.Close()
	eventually(t, "the watch stayed open with no reader", func() bool { return server.Watches() == 0 })
}

func TestAWatchGoesOnAfterItEnds(t *testing.T) {
	reader, server := serving(t, fixture("payments", 1, "deployed"), fixture("alpha", 1, "deployed"))
	w := followed(t, reader, Scope{})
	settled(t, w)
	eventually(t, "the watch is not open", func() bool { return server.Watches() == 1 }) // Only then can it be ended.
	server.CloseWatches()
	server.Put(fixture("payments", 2, "deployed"))
	if got := next(t, w); got != "payments/checkout 2 deployed" {
		t.Fatal(got)
	}
	if got, _ := server.Requests(); got["list secrets metadata"] != 1 || got["watch secrets metadata"] != 2 {
		t.Fatalf("a watch that ended was not resumed: %v", got)
	}
	// Changes that the API server forgot are found by a new list, and only they are news.
	server.Compact()
	server.CloseWatches()
	server.Delete("alpha", "sh.helm.release.v1.checkout.v1")
	server.Compact()
	if got := next(t, w); got != "alpha/checkout gone" {
		t.Fatal(got)
	}
}

func TestFollowSaysWhatIsRefused(t *testing.T) {
	reader, server := serving(t, fixture("payments", 1, "deployed"))
	server.Deny = func(request string) bool {
		return strings.HasPrefix(request, "watch") || strings.Contains(request, "in secret")
	}
	w := followed(t, reader, Scope{Namespace: "payments"})
	if len(w.Stored()) != 1 {
		t.Fatal("the list was permitted and is missing")
	}
	var err error
	for err == nil { // The record can be read before the watch is refused.
		_, err = w.Next(t.Context())
	}
	if !errors.Is(err, ErrNotFollowed) {
		t.Fatalf("%v", err)
	}
	if _, err := reader.Follow(t.Context(), []Scope{{Namespace: "secret"}}, true); !apierrors.IsForbidden(err) {
		t.Fatalf("%v", err)
	}
	w = followed(t, reader, Scope{Namespace: "payments"}, Scope{Namespace: "secret"})
	if len(w.Stored()) != 1 || len(w.Denied) != 1 || w.Denied[0] != "secret" {
		t.Fatalf("%+v", w.Denied)
	}
}

func TestAWideWatchTakesTheNarrowOnesOver(t *testing.T) {
	server := filled(t, 20)
	reader := between(t, server, func(*http.Request) int { return 0 })
	var narrow []*Watch
	for i := range 20 {
		narrow = append(narrow, followed(t, reader, Scope{"team", []string{fmt.Sprintf("app-%04d", i)}}))
	}
	wide := followed(t, reader, Scope{})
	eventually(t, "narrow watches stay", func() bool { return server.Watches() == 1 })
	settled(t, wide)
	settled(t, narrow[7])
	wide.Close()
	server.Put(helmtest.Release("team", "app-0007", 2, "deployed", nil))
	if got := next(t, narrow[7]); got != "team/app-0007 2 deployed" {
		t.Fatalf("a reader was lost on the way: %q", got)
	}
}

// A person can have rights in one namespace and none in the others.
func TestARefusedWideWatchIsNoRefusalOfANarrowOne(t *testing.T) {
	reader, server := serving(t, stored(t, 1, nil))
	hold, entered := make(chan struct{}), make(chan struct{})
	server.Deny = func(words string) bool {
		if words == "list secrets metadata" {
			close(entered)
			<-hold
			return true
		}
		return words == "watch secrets metadata"
	}
	wide := make(chan error, 1)
	go func() { _, err := reader.Follow(t.Context(), []Scope{{}}, true); wide <- err }()
	<-entered
	narrow := make(chan error, 1)
	go func() {
		w, err := reader.Follow(t.Context(), []Scope{{Namespace: "payments"}}, true)
		if err == nil {
			w.Close()
		}
		narrow <- err
	}()
	if err := <-narrow; err != nil {
		t.Errorf("payments may be listed: %v", err)
	}
	close(hold)
	if err := <-wide; !apierrors.IsForbidden(err) {
		t.Errorf("%v", err)
	}
}

func TestAReaderKeepsItsPartWhenTheWideWatchIsWithdrawn(t *testing.T) {
	server := kubetest.InMemory(t)
	server.Put(fixture("payments", 1, "deployed"), fixture("alpha", 1, "deployed"))
	var withdrawn atomic.Bool
	reader := between(t, server, func(r *http.Request) int {
		if withdrawn.Load() && r.URL.Path == "/api/v1/secrets" {
			return 403
		}
		return 0
	})
	wide, narrow := followed(t, reader, Scope{}), followed(t, reader, Scope{Namespace: "payments"})
	settled(t, wide)
	settled(t, narrow)
	// Only then can the wide watch be ended. It serves both readers from here on.
	serves(t, reader, Scope{})
	withdrawn.Store(true)
	server.CloseWatches()
	if _, err := wide.Next(t.Context()); !errors.Is(err, ErrNotFollowed) {
		t.Fatalf("%v", err)
	}
	server.Put(fixture("payments", 2, "deployed"))
	if got := next(t, narrow); got != "payments/checkout 2 deployed" {
		t.Fatal(got)
	}
}

// Between the moment that a changed record is due and the start of its read, the row waits as well.
func TestAChangeIsNotToldBeforeItsPayloadIsRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 1)
		reader := between(t, server, func(*http.Request) int { return 0 })
		w := followed(t, reader, Scope{})
		settled(t, w)
		synctest.Wait()
		reader.filling.stop() // Its work is done by hand below.
		synctest.Wait()
		server.Put(helmtest.Release("team", "app-0000", 2, "deployed", nil))
		time.Sleep(settle)
		synctest.Wait()
		reader.mu.Lock()
		due, _ := reader.changed(time.Now())
		reader.mu.Unlock()
		if keys, _, _, err := w.take(); err != nil || len(due) != 1 || len(keys) != 0 {
			t.Fatalf("%v is due, and %v is told already, %v", due, w.Rows(keys), err)
		}
		reader.named(t.Context(), due, func(k Key) map[int]mark { reader.mu.Lock(); defer reader.mu.Unlock(); return reader.followed(k) })
		if keys, _, _, _ := w.take(); len(keys) != 1 || w.Rows(keys)[0].Payload != PayloadRead {
			t.Errorf("%+v", w.Rows(keys))
		}
	})
}

// Nobody tells a reader that its right was withdrawn while its watch is open. The watch ends after a while for that.
func TestAWatchIsOpenedAgainEveryFewMinutes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := filled(t, 1)
		var withdrawn atomic.Bool
		reader := between(t, server, func(r *http.Request) int {
			seconds, err := strconv.Atoi(r.URL.Query().Get("timeoutSeconds"))
			if isWatch(r) && (err != nil || seconds < 300 || seconds >= 600) || !isWatch(r) && err == nil {
				t.Errorf("%s ends after %d seconds", r.URL, seconds)
			}
			if withdrawn.Load() && isWatch(r) {
				return 403
			}
			return 0
		})
		w := followed(t, reader, Scope{})
		settled(t, w)
		time.Sleep(time.Hour)
		if got := counted(server); got["watches"] < 6 || got["watches"] > 13 || got["metadata"] != 1 {
			t.Errorf("one hour without a change: %v", got)
		}
		withdrawn.Store(true)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Minute)
		defer cancel()
		var err error
		for err == nil {
			_, err = w.Next(ctx)
		}
		if !errors.Is(err, ErrNotFollowed) {
			t.Errorf("a withdrawn right is told as: %v", err)
		}
	})
}

func TestAnExpiredLoginIsTriedAgainAndThenToldAsOne(t *testing.T) {
	server := filled(t, 1)
	var refusals atomic.Int32
	reader := between(t, server, func(*http.Request) int {
		if refusals.Add(-1) >= 0 {
			return 401
		}
		return 0
	})
	w := followed(t, reader, Scope{})
	settled(t, w)
	eventually(t, "the watch is not open", func() bool { return server.Watches() == 1 }) // Only then can it be ended.
	refusals.Store(1)
	server.CloseWatches()
	eventually(t, "one refusal was not survived", func() bool { return server.Watches() == 1 })
	refusals.Store(1000)
	server.CloseWatches()
	var err error
	for err == nil {
		_, err = w.Next(t.Context())
	}
	if !apierrors.IsUnauthorized(err) {
		t.Errorf("a 401 is told as: %v", err)
	}
}

func TestAnOutageIsToldAndEndsByItself(t *testing.T) {
	server := filled(t, 2)
	var down atomic.Bool
	reader := between(t, server, func(*http.Request) int {
		if down.Load() {
			return 503
		}
		return 0
	})
	reader.pause = func(int) time.Duration { return 20 * time.Millisecond }
	w := followed(t, reader, Scope{})
	settled(t, w)
	eventually(t, "the watch is not open", func() bool { return server.Watches() == 1 }) // Only then can it be ended.
	down.Store(true)
	server.CloseWatches()
	for w.Stale().IsZero() {
		if _, err := w.Next(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	server.Delete("team", "sh.helm.release.v1.app-0000.v1")
	// A new reader hears that what it gets is old, and an answer that must be new is an error.
	late := followed(t, reader, Scope{Namespace: "team"})
	if late.Stale().IsZero() || len(late.Stored()) != 2 {
		t.Fatalf("stale since %v", late.Stale())
	}
	if _, err := reader.List(t.Context(), Scope{}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("%v", err)
	}
	time.Sleep(200 * time.Millisecond) // Many more tries than the reader once had.
	down.Store(false)
	gone := false
	for !gone || !w.Stale().IsZero() {
		if _, err := w.Next(t.Context()); err != nil {
			t.Fatal(err)
		}
		gone = len(w.Stored()) == 1
	}
}

func TestOneFailedPayloadMarksOneRowAndIsReadAgain(t *testing.T) {
	var broken atomic.Bool
	broken.Store(true)
	server := filled(t, 60)
	reader := between(t, server, func(r *http.Request) int {
		// Neither its page nor its name answers.
		if broken.Load() && payload(r) && (strings.Contains(r.URL.RawQuery, "app-0007") || strings.Contains(r.URL.RawQuery, "limit=25") && r.URL.Query().Get("continue") == "") {
			return 500
		}
		return 0
	})
	rows, err := reader.List(t.Context(), Scope{})
	if err != nil || len(rows) != 60 {
		t.Fatalf("%d rows, %v", len(rows), err)
	}
	for i, row := range rows {
		if want := i != 7; (row.Payload == PayloadRead) != want {
			t.Errorf("%+v", row)
		}
	}
	if row := rows[7]; row.Payload != PayloadFailed || row.Status != "deployed" || row.Problem != problemFailed {
		t.Errorf("%+v", row)
	}
	if _, told := rows[7].Object()["chart"]; told {
		t.Error("a chart that nobody read is told as empty")
	}
	w := followed(t, reader, Scope{})
	broken.Store(false)
	settled(t, w)
}

func TestTheFirstRowsWaitForNoPayload(t *testing.T) {
	server := filled(t, 200)
	for i := range 3 {
		server.Put(helmtest.Release("team", fmt.Sprintf("app-%04d", 190+i), 2, "failed", nil))
	}
	gate := make(chan struct{})
	var first atomic.Value
	reader := between(t, server, func(r *http.Request) int {
		if payload(r) {
			first.CompareAndSwap(nil, r.URL.RawQuery)
			<-gate
		}
		return 0
	})
	w := followed(t, reader, Scope{})
	rows := w.Rows(w.Stored())
	if len(rows) != 200 || rows[0].Payload != PayloadPending || rows[0].Status != "deployed" || rows[190].Status != "failed" {
		t.Fatalf("%d rows: %+v", len(rows), rows[0])
	}
	eventually(t, "no payload is read", func() bool { return first.Load() != nil })
	if !strings.Contains(first.Load().(string), "app-019") {
		t.Errorf("problems do not come first: %s", first.Load())
	}
	// Names need no payload at all.
	if index, err := reader.Index(t.Context(), Scope{}); err != nil || len(index) != 200 || index[0].Payload != PayloadSkipped {
		t.Fatalf("%v", err)
	}
	close(gate)
	settled(t, w)
}

func TestPayloadReadsHaveOneBoundPerConnection(t *testing.T) {
	server := kubetest.InMemory(t)
	for i := range 6 {
		for j := range 20 {
			server.Put(helmtest.Release(fmt.Sprintf("n%d", i), fmt.Sprintf("a%d", j), 1, "deployed", nil))
		}
	}
	var now, peak atomic.Int32
	reader := between(t, server, func(r *http.Request) int {
		if payload(r) {
			for n := now.Add(1); ; {
				if most := peak.Load(); n <= most || peak.CompareAndSwap(most, n) {
					break
				}
			}
			time.Sleep(20 * time.Millisecond)
			now.Add(-1)
		}
		return 0
	})
	var all sync.WaitGroup
	for i := range 6 {
		all.Go(func() { _, _ = reader.List(t.Context(), Scope{Namespace: fmt.Sprintf("n%d", i)}) })
	}
	all.Wait()
	if peak.Load() > maxReads {
		t.Errorf("%d payload reads at the same time", peak.Load())
	}
}

// 1,000 releases with 10 revisions. 10 of them lost their newest record, so an older, superseded one is the newest.
func TestAThousandReleases(t *testing.T) {
	t.Parallel()
	server := kubetest.InMemory(t)
	for i := range 1000 {
		for revision := range 10 {
			state := "superseded"
			if revision == 9 && i%100 != 0 {
				state = "deployed"
			}
			server.Put(helmtest.Release("team", fmt.Sprintf("app-%04d", i), revision+1, state, map[string]any{"manifest": strings.Repeat("a", 256)}))
		}
	}
	reader := between(t, server, func(*http.Request) int { return 0 })
	if rows, err := reader.Index(t.Context(), Scope{}); err != nil || len(rows) != 1000 {
		t.Fatal(err)
	}
	if got := counted(server); got["metadata"] != 20 || len(got) != 1 {
		t.Fatalf("a search of names: %v", got)
	}
	w := followed(t, reader, Scope{})
	rows := settled(t, w)
	if len(rows) != 1000 || rows[0].Revision != 10 || rows[0].Status != "superseded" || rows[1].Status != "deployed" {
		t.Fatalf("%d rows: %+v", len(rows), rows[0])
	}
	serves(t, reader, Scope{})
	counts, sent := server.Requests()
	total := 0
	for _, n := range counts {
		total += n
	}
	t.Logf("first list: %d requests, %d KB", total, sent>>10)
	if counts["list secrets metadata"] != 20 || counts["watch secrets metadata"] != 1 || counts["list secrets"] != 40 || counts["list secrets in team"] != 10 || len(counts) != 4 {
		t.Fatalf("%v", counts)
	}
	for range 100 {
		if rows, err := reader.List(t.Context(), Scope{}); err != nil || len(rows) != 1000 {
			t.Fatal(err)
		}
	}
	requests(t, server, map[string]int{})
	server.Put(helmtest.Release("team", "app-0007", 11, "deployed", nil))
	if got := next(t, w); got != "team/app-0007 11 deployed" {
		t.Fatal(got)
	}
	requests(t, server, map[string]int{"list secrets in team": 1})
}

// Random writes, slow and failing payloads, watches that end: each reader ends on the stored state, and nothing stays behind.
func TestReadersEndOnTheStoredState(t *testing.T) {
	server := kubetest.InMemory(t)
	var calm atomic.Bool
	reader := between(t, server, func(r *http.Request) int {
		if payload(r) && !calm.Load() {
			time.Sleep(time.Duration(rand.Intn(8)) * time.Millisecond)
			if rand.Intn(10) == 0 {
				return 500
			}
		}
		return 0
	})
	const n = 12
	var newest [n]int
	for i := range n {
		newest[i] = 1
		server.Put(helmtest.Release("team", fmt.Sprintf("app-%04d", i), 1, "s", nil))
	}
	var views []*Watch
	for _, scope := range []Scope{{"team", []string{"app-0003", "app-0004"}}, {Namespace: "team"}, {}} {
		views = append(views, followed(t, reader, scope))
	}
	ctx, cancel := context.WithCancel(t.Context())
	have := make([]map[Key]Release, len(views))
	var mu sync.Mutex
	var readers sync.WaitGroup
	for v, w := range views {
		have[v] = make(map[Key]Release)
		for _, row := range w.Rows(w.Stored()) {
			have[v][Key{Namespace: row.Namespace, Name: row.Name}] = row.Release
		}
		readers.Go(func() {
			for {
				keys, err := w.Next(ctx)
				if err != nil {
					return
				}
				rows := w.Rows(keys)
				mu.Lock()
				for _, k := range keys {
					delete(have[v], k)
				}
				for _, row := range rows {
					have[v][Key{Namespace: row.Namespace, Name: row.Name}] = row.Release
				}
				mu.Unlock()
			}
		})
	}
	for step := range 600 {
		i := rand.Intn(n)
		name := fmt.Sprintf("app-%04d", i)
		if newest[i] > 0 && rand.Intn(4) == 0 {
			server.Delete("team", fmt.Sprintf("sh.helm.release.v1.%s.v%d", name, newest[i]))
			newest[i]--
		} else {
			if rand.Intn(2) == 0 || newest[i] == 0 {
				newest[i]++
			}
			server.Put(helmtest.Release("team", name, newest[i], fmt.Sprintf("s%d", step), nil))
		}
		switch step {
		case 100, 300:
			server.CloseWatches()
		case 200:
			server.Compact()
			server.CloseWatches()
		}
		time.Sleep(time.Millisecond)
	}
	calm.Store(true)
	truth, err := between(t, server, func(*http.Request) int { return 0 }).List(t.Context(), Scope{})
	if err != nil {
		t.Fatal(err)
	}
	for v, w := range views {
		eventually(t, fmt.Sprintf("reader %d did not end on the stored state", v), func() bool {
			mu.Lock()
			defer mu.Unlock()
			want := 0
			for _, row := range truth {
				if k := (Key{Namespace: row.Namespace, Name: row.Name}); w.scopes[0].has(k) {
					if want++; have[v][k] != row.Release {
						return false
					}
				}
			}
			return len(have[v]) == want
		})
	}
	cancel()
	readers.Wait()
	for _, w := range views {
		w.Close()
	}
	eventually(t, "work is left behind", func() bool {
		reader.mu.Lock()
		defer reader.mu.Unlock()
		return len(reader.follows)+len(reader.loading)+len(reader.opening)+len(reader.reads)+server.Watches() == 0 && reader.filling == nil
	})
}

func TestAnOpenReleaseReadsOnlyWhatChanged(t *testing.T) {
	var items []int
	server := kubetest.InMemory(t)
	for revision := range 10 {
		items = append(items, revision+1)
		server.Put(fixture("payments", revision+1, "superseded"))
	}
	reader := between(t, server, func(*http.Request) int { return 0 })
	described := func() Detail {
		t.Helper()
		got, err := reader.Describe(t.Context(), "payments", "checkout")
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	described()
	server.Requests()
	server.Put(fixture("payments", 11, "pending-upgrade"))
	if got := described(); got.Status != "pending-upgrade" || len(got.History) != 11 || got.History[0].Change.Against != 10 || !got.History[0].Change.ValuesKnown {
		t.Fatalf("%+v", got.History[0])
	}
	server.Put(fixture("payments", 10, "failed"), fixture("payments", 11, "deployed"))
	got := described()
	if got.Status != "deployed" || got.History[1].Status != "failed" || got.Omitted != 0 {
		t.Fatalf("%s", revisions(got.History))
	}
	if counts := counted(server); counts["payloads"] != 3 {
		t.Fatalf("3 changed records: %v", counts)
	}
	server.Delete("payments", "sh.helm.release.v1.checkout.v11")
	if got := described(); got.Revision != 10 || len(got.History) != len(items) {
		t.Fatalf("%s", revisions(got.History))
	}
}
