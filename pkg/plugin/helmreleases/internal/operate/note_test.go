package operate

import (
	"maps"
	"strings"
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
)

const saidNote = "Fix the rounding, ticket 42"

// noted is a plan whose start carries the note.
func noted(t *testing.T, plan map[string]any) map[string]any {
	t.Helper()
	given := maps.Clone(input(t, plan))
	given["note"] = saidNote
	return map[string]any{"checks": plan["checks"], "execute": map[string]any{"input": given}}
}

func TestANoteIsStoredWithTheRevisionThatItIsAbout(t *testing.T) {
	t.Run("install", func(t *testing.T) {
		l := newInstallLab(t, nil)
		run := l.does(noted(t, l.plans(installOptions(), "")))
		expect(t, []any{run["state"], run["options"].(map[string]any)["note"]}, []any{succeeded, saidNote})
		expect(t, l.stored(1).Info.Description, saidNote)
	})
	t.Run("upgrade", func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		plan := l.plans(upgradeOptions(), ofRepository(""))
		former := l.stored(2).Info.Description
		expect(t, l.does(noted(t, plan))["state"], succeeded)
		expect(t, []string{l.stored(3).Info.Description, l.stored(2).Info.Description}, []string{saidNote, former})
		labels := metadataOf(l.get("/api/v1/namespaces/shop/secrets/" + keyOf(shop.Name, 3)))["labels"].(map[string]any)
		expect(t, labels[releases.NoteLabel], any(releases.NoteMark(saidNote)))
	})
	t.Run("an upgrade that is rolled back", func(t *testing.T) {
		l := newUpgradeLab(t, nil)
		o := upgradeOptions()
		o.OnFailure = RollBack
		plan := l.plans(o, ofRepository(""))
		broken(l)
		l.does(noted(t, plan))
		expect(t, l.stored(4).Info.Description, "Rollback to 2")
		if text := l.stored(3).Info.Description; text == saidNote {
			t.Error("a failure hides behind the note")
		}
	})
	t.Run("rollback", func(t *testing.T) {
		l := newLab(t)
		_, err := l.Rollback(t.Context(), l.api, shop, input(t, noted(t, l.planned(options()))))
		if run := l.seen(); err != nil || run["state"] != succeeded {
			t.Fatal(run, err)
		}
		expect(t, l.stored(3).Info.Description, "Rollback to 1: "+saidNote)
	})
}

// A note is all that a start can say beside its plan, and one that cannot be stored uses no plan up.
func TestAStartSaysItsPlanAndANote(t *testing.T) {
	l := newLab(t)
	given := input(t, l.planned(options()))
	start := func(name string, value any, op *operation) (*plan, error) {
		other := maps.Clone(given)
		other[name] = value
		return l.approve(shop, other, op)
	}
	for _, note := range []any{strings.Repeat("ä", 257), "two\nlines", "a\tb", "red \x1b[31m", "turned \u202e round"} {
		if _, err := start("note", note, rollbacks); err == nil || !strings.Contains(err.Error(), "one line") {
			t.Errorf("%q: %v", note, err)
		}
	}
	for _, name := range []string{"summary", "deletesData", "to", "Note"} {
		if _, err := start(name, "another", rollbacks); err == nil || !strings.Contains(err.Error(), "not what the plan says") {
			t.Errorf("%s: %v", name, err)
		}
	}
	for note, want := range map[string]string{"": "", "  Fix the rounding  ": "Fix the rounding", strings.Repeat("ä", 256): strings.Repeat("ä", 256)} {
		p, err := start("note", note, rollbacks)
		if err != nil {
			t.Fatal(err)
		}
		expect(t, p.options.Note, want)
		if _, told := given["note"]; told {
			t.Error("the input of the plan was changed")
		}
		l.giveBack(p)
	}
	p, err := l.approve(shop, given, rollbacks)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, p.options.Note, "") // Nothing is left of a start that did not begin.
	l.giveBack(p)
}
