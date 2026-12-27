package operate

import (
	"fmt"
	"testing"
	"testing/synctest"
	"time"
)

// longRun is an upgrade of n objects, 50 ms each, and how often one page reads it until it knows the end.
func longRun(t *testing.T, n int) (looks int, late time.Duration) {
	t.Helper()
	o := New()
	p := &plan{id: "p", op: upgrades, key: shop}
	for i := range n {
		p.objects = append(p.objects, &object{id: fmt.Sprintf("apps/Deployment/shop/web-%d", i), action: change})
	}
	r := newRun(o, p)
	changed, leave := o.Watch()
	defer leave()
	var ended time.Time
	go func() {
		for _, it := range p.objects {
			r.begin("apply:"+it.id, apply)
			time.Sleep(50 * time.Millisecond)
			r.end("apply:"+it.id, passed, "changed", "")
		}
		ended = time.Now()
		r.finish(succeeded, "deployed", "Done.")
	}()
	for range changed {
		looks++
		if r.Object()["state"] == succeeded {
			return looks, time.Since(ended)
		}
	}
	return looks, 0
}

// A page reads the whole run at each telling, so many objects that go fast are told together. The end is told at once.
func TestARunIsToldFourTimesASecondAndItsEndAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		looks, late := longRun(t, 500)
		t.Logf("500 objects in 25 s: read %d times", looks)
		if looks > 102 || looks < 90 {
			t.Errorf("read %d times", looks)
		}
		expect(t, late, time.Duration(0))
	})
}

// What changes last before it is quiet is told without another change, and what changes after it was quiet is told at once.
func TestTheLastChangeOfARunIsNeverLost(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		o := New()
		r := newRun(o, &plan{id: "p", op: upgrades, key: shop, objects: []*object{{id: "a"}, {id: "b"}}})
		changed, leave := o.Watch()
		told := func(within time.Duration) bool {
			time.Sleep(within)
			synctest.Wait()
			select {
			case <-changed:
				return true
			default:
				return false
			}
		}
		r.begin("apply:a", apply)
		expect(t, told(0), true)
		r.end("apply:a", passed, "changed", "")
		r.begin("apply:b", apply)
		expect(t, []bool{told(tellEvery - time.Millisecond), told(time.Millisecond), told(time.Hour)}, []bool{false, true, false})
		r.end("apply:b", passed, "changed", "")
		expect(t, told(0), true)
		r.begin("result", atResult)
		leave() // A page that is gone leaves no timer that tells it.
		expect(t, told(time.Hour), false)
	})
}
