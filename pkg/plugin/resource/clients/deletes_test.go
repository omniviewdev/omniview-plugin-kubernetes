package clients

import (
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestOneOfTheDeletesThatWaitGivesUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const limit = 8 * time.Second
		var deletes Deletes
		alone := deletes.Begin()
		time.Sleep(time.Minute)
		if giveUp, _ := deletes.Silent(limit); giveUp {
			t.Error("one that is alone gives up")
		}
		for range 7 {
			defer deletes.Begin()()
		}
		if giveUp, again := deletes.Silent(limit); giveUp || again != limit {
			t.Errorf("give up %v, again in %v: the time counts from when they became two", giveUp, again)
		}
		for range 100 {
			time.Sleep(limit)
			var gaveUp atomic.Int32
			var all sync.WaitGroup
			for range 8 {
				all.Go(func() {
					if giveUp, _ := deletes.Silent(limit); giveUp {
						gaveUp.Add(1)
					}
				})
			}
			all.Wait()
			if gaveUp.Load() != 1 {
				t.Fatalf("%d gave up", gaveUp.Load())
			}
		}
		time.Sleep(limit - time.Second)
		alone()
		time.Sleep(time.Second)
		if giveUp, again := deletes.Silent(limit); giveUp || again != limit-time.Second {
			t.Errorf("give up %v, again in %v after an answer", giveUp, again)
		}
	})
}

// The one that comes after others that ended is alone.
func TestADeleteThatIsAloneAgainDoesNotGiveUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var deletes Deletes
		for _, end := range []func(){deletes.Begin(), deletes.Begin(), deletes.Begin()} {
			end()
		}
		defer deletes.Begin()()
		time.Sleep(8 * time.Second)
		if giveUp, _ := deletes.Silent(8 * time.Second); giveUp {
			t.Error("it gives up for others that have ended")
		}
	})
}

// One that waits alone for long and looks while another one begins has kept nobody waiting.
func TestADeleteThatBecomesOneOfTwoDoesNotGiveUpAtOnce(t *testing.T) {
	for range 20000 {
		var deletes Deletes
		alone := deletes.Begin()
		long := time.Now().Add(-time.Hour)
		deletes.answered.Store(&long)
		var over atomic.Bool
		looked := make(chan bool)
		go func() {
			gaveUp := false
			for !over.Load() && !gaveUp {
				gaveUp, _ = deletes.Silent(time.Minute)
			}
			looked <- gaveUp
		}()
		end := deletes.Begin()
		over.Store(true)
		if <-looked {
			t.Fatal("it gave up at once")
		}
		end()
		alone()
	}
}
