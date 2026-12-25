package limit

import (
	"testing"
	"testing/synctest"
	"time"
)

func TestALimitEndsWithTheClockThatIsFirst(t *testing.T) {
	for name, c := range map[string]struct {
		awake, slept, set time.Duration // what passes, and how far a person sets the clock on the wall meanwhile
		left              time.Duration
		late              bool
	}{
		"awake":                     {awake: time.Minute, left: 4 * time.Minute},
		"awake to the end":          {awake: 5 * time.Minute},
		"seen two seconds later":    {awake: 5*time.Minute + 2*time.Second},
		"asleep":                    {awake: time.Minute, slept: 2 * time.Minute, left: 2 * time.Minute},
		"asleep past the end":       {awake: time.Minute, slept: 8 * time.Hour, late: true},
		"corrected forward":         {awake: time.Minute, set: 2 * time.Second, left: 4*time.Minute - 2*time.Second},
		"set forward past the end":  {set: 8 * time.Hour, late: true},
		"set back, still some left": {awake: time.Minute, set: -8 * time.Hour, left: 4 * time.Minute},
		"set back, and over":        {awake: 6 * time.Minute, set: -8 * time.Hour},
	} {
		for system, counts := range map[string]bool{"Windows": true, "others": false} {
			t.Run(name+"/"+system, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					var wall, run time.Duration
					start := time.Now()
					l := Clock{func() time.Time { return time.Now().Add(wall) }, func() time.Time { return time.Now().Add(run) }}.For(5 * time.Minute)
					time.Sleep(c.awake)
					if wall = c.slept + c.set; counts {
						run = c.slept
					}
					if l.Left() != c.left || l.Over() != (c.left == 0) || l.Late() != c.late || !l.Until().Equal(start.Add(5*time.Minute)) {
						t.Errorf("%v left, over %v, late %v, until %v", l.Left(), l.Over(), l.Late(), l.Until())
					}
				})
			})
		}
	}
}

func TestTheRealClockIsOnTheWall(t *testing.T) {
	l := Clock{}.For(time.Minute)
	if l.Until() != l.Until().Round(0) || l.Over() || l.Late() {
		t.Error(l.Until(), l.Left())
	}
}
