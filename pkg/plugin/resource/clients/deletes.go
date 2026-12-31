package clients

import (
	"sync/atomic"
	"time"
)

// Deletes is what the deletes of one connection that are under way know of each other: whether whoever asked for them still
// hears something. Its zero value is ready.
type Deletes struct {
	underWay atomic.Int32
	// answered is when one of them ended last, or when they became two.
	answered atomic.Pointer[time.Time]
}

// Begin says that a delete is under way until the returned function is called, with its answer.
func (d *Deletes) Begin() (end func()) {
	// One that was alone has kept nobody else waiting. The time is noted first: once there are two, it may be asked for.
	if d.underWay.Load() < 2 {
		d.hear()
	}
	d.underWay.Add(1)
	return func() {
		d.hear()
		d.underWay.Add(-1)
	}
}

func (d *Deletes) hear() {
	now := time.Now()
	d.answered.Store(&now)
}

// Silent says to one of them that waits that it is the one to give up: there are others, and none of them was answered for the
// limit. It says so to one of them alone, whose end is an answer. Else it says when to ask again.
func (d *Deletes) Silent(limit time.Duration) (giveUp bool, again time.Duration) {
	last, now := d.answered.Load(), time.Now()
	if rest := limit - now.Sub(*last); rest > 0 {
		return false, rest
	}
	return d.underWay.Load() > 1 && d.answered.CompareAndSwap(last, &now), limit
}
