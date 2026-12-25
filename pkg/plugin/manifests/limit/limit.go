// Package limit has time limits that count while the computer sleeps.
package limit

import "time"

// Clock has the two clocks of a computer. The zero one has the real ones. A test that sleeps has its own.
type Clock struct {
	// Wall is the time that a person reads. It goes on during a sleep, and can be set.
	Wall func() time.Time
	// Run is what Go measures with. During a sleep it goes on under Windows and stands still elsewhere.
	Run func() time.Time
}

// Now is the time on the wall.
func (c Clock) Now() time.Time {
	if c.Wall == nil {
		return time.Now().Round(0)
	}
	return c.Wall().Round(0)
}

func (c Clock) run() time.Time {
	if c.Run == nil {
		return time.Now()
	}
	return c.Run()
}

// Limit ends when either clock says so. So it is never longer than it was told, whatever a sleep does to one of them or
// a person to the other. A clock that is set forward ends it early, which is the safe end.
type Limit struct {
	clock         Clock
	since, onWall time.Time
	length        time.Duration
}

// For starts a limit now.
func (c Clock) For(d time.Duration) Limit { return Limit{c, c.run(), c.Now(), d} }

// Since and Until are times on the wall.
func (l Limit) Since() time.Time { return l.onWall }
func (l Limit) Until() time.Time { return l.onWall.Add(l.length) }

// Left is how long the limit still is, and nothing when it is over.
func (l Limit) Left() time.Duration {
	return max(0, l.length-max(l.clock.run().Sub(l.since), l.clock.Now().Sub(l.onWall)))
}

func (l Limit) Over() bool { return l.Left() == 0 }

// Lateness is what nobody is who runs: the end of a limit is seen within a second or two. Whoever sees it later did not
// run in between, because the computer slept. No clock tells that itself on every system.
const Lateness = 30 * time.Second

// Late says that the limit is over for longer than anybody who runs needs to see it.
func (l Limit) Late() bool { return l.clock.Now().Sub(l.Until()) > Lateness }
