package operate

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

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
