package operate

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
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
