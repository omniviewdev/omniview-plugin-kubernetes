package writeoutcome

import (
	"context"
	"errors"
	"testing"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var errAway = errors.New("away")

func sending(t *testing.T, ctx context.Context) (back func()) {
	t.Helper()
	back, err := Sending(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return back
}

func TestARunIsProvenOnlyWhereItSentNothing(t *testing.T) {
	for name, c := range map[string]struct {
		run    func(*testing.T, context.Context) error
		reads  bool
		proven bool
	}{
		"nothing":                 {func(*testing.T, context.Context) error { return errAway }, false, true},
		"a write":                 {func(t *testing.T, ctx context.Context) error { sending(t, ctx); return errAway }, false, false},
		"a write that never left": {func(t *testing.T, ctx context.Context) error { sending(t, ctx)(); return errAway }, false, true},
		"one that left, one that not": {func(t *testing.T, ctx context.Context) error {
			sending(t, ctx)
			back := sending(t, ctx)
			back()
			back()
			return errAway
		}, false, false},
		"a write without the run":       {func(t *testing.T, _ context.Context) error { sending(t, context.Background()); return errAway }, false, false},
		"a read beside another's write": {func(*testing.T, context.Context) error { Elsewhere(); return errAway }, true, true},
		"a read that writes":            {func(t *testing.T, ctx context.Context) error { sending(t, ctx); return errAway }, true, false},
		"nobody knows, and it says so":  {func(*testing.T, context.Context) error { return Unknown(errAway) }, false, false},
		"a read that nobody knows of":   {func(*testing.T, context.Context) error { return Unknown(errAway) }, true, false},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, sent := Watch(t.Context())
			err := sent.Prove(c.run(t, ctx), c.reads)
			if !errors.Is(err, errAway) || sdk.IsWriteRefused(err) != c.proven {
				t.Errorf("%v, proven %v, want %v", err, sdk.IsWriteRefused(err), c.proven)
			}
		})
	}
	if _, sent := Watch(t.Context()); sent.Prove(nil, false) != nil {
		t.Error("a success became an error")
	}
}

// Two actions share a client. What one sent says nothing of the other.
func TestTheCountIsOfTheRun(t *testing.T) {
	first, writes := Watch(t.Context())
	_, idle := Watch(t.Context())
	sending(t, first)
	if sdk.IsWriteRefused(writes.Prove(errAway, false)) || !sdk.IsWriteRefused(idle.Prove(errAway, false)) {
		t.Error("the runs share a count")
	}
}

// An end that nobody knows is no proof, so work that goes on may still write.
func TestAnUnknownEndStopsNothing(t *testing.T) {
	ctx, sent := Watch(t.Context())
	if err := sent.Prove(Unknown(errAway), false); sdk.IsWriteRefused(err) {
		t.Fatal(err)
	}
	sending(t, ctx)
}

// What an action left behind cannot make the proof untrue afterwards.
func TestAProofIsKept(t *testing.T) {
	ctx, sent := Watch(t.Context())
	late := context.WithoutCancel(ctx)
	if !sdk.IsWriteRefused(sent.Prove(errAway, false)) {
		t.Fatal("it is not proven")
	}
	if _, err := Sending(late); !errors.Is(err, ErrOver) {
		t.Errorf("a late write got %v", err)
	}
}

func TestAPartOfARunIsProvenByWhatWasSentSince(t *testing.T) {
	ctx, _ := Watch(t.Context())
	sending(t, ctx)
	unsent := Unsent(ctx)
	if sending(t, ctx)(); !unsent() {
		t.Error("a write before it, or one that never left, counts for it")
	}
	Elsewhere()
	if unsent() {
		t.Error("what no context tells of is taken for nothing")
	}
	unsent = Unsent(ctx)
	if sending(t, ctx); unsent() {
		t.Error("a write that left does not count")
	}
	if Unsent(t.Context())() {
		t.Error("it is proven without a run")
	}
}

// The server refused this request, which says nothing of one before it whose answer was lost.
func TestAnAnswerIsProofOfItsOwnRequestAlone(t *testing.T) {
	err := Answered(errAway, "no")
	if said, hidden := Said(Unknown(err)); said != "no" || !hidden {
		t.Errorf("the server said %q", said)
	}
	if err.Error() != errAway.Error() || !errors.Is(err, errAway) {
		t.Errorf("it says %v", err)
	}
	if !sdk.IsWriteRefused(Mark(err, err)) {
		t.Error("the only write of a run is not proven")
	}
	ctx, sent := Watch(t.Context())
	sending(t, ctx) // Its answer is lost.
	sending(t, ctx)
	if sdk.IsWriteRefused(sent.Prove(err, false)) {
		t.Error("the refusal of the second write proves the first")
	}
}
