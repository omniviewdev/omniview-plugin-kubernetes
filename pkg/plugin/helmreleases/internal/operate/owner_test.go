package operate

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/release/common"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// unmark takes away what Helm wrote on an object, as a person does who wants to keep it.
func unmark(o map[string]any) { delete(metadataOf(o), "annotations") }

func unlabel(o map[string]any) { delete(metadataOf(o), "labels") }

// goesOn is a rollback and an upgrade of the same release: both change a, and delete new.
func goesOn(t *testing.T, change func(lab), yes ...string) map[string]func() (lab, map[string]any, func(map[string]any)) {
	return map[string]func() (lab, map[string]any, func(map[string]any)){
		"rollback": func() (lab, map[string]any, func(map[string]any)) {
			l := newLab(t)
			change(l)
			return l, l.planned(accepting(options(), yes...)), func(plan map[string]any) { _, _ = l.Rollback(t.Context(), l.api, shop, input(t, plan)) }
		},
		"upgrade": func() (lab, map[string]any, func(map[string]any)) {
			l := newUpgradeLab(t, nil)
			change(l.lab)
			return l.lab, l.plans(accepting(upgradeOptions(), yes...), ofRepository("")), func(plan map[string]any) { l.does(plan) }
		},
	}
}

func actionOf(plan map[string]any, name string) string {
	for _, o := range plan["objects"].([]any) {
		if o := o.(map[string]any); o["name"] == name {
			return strings.TrimSpace(o["action"].(string) + " " + o["reason"].(string))
		}
	}
	return "none"
}

// The stored manifest names it, and that proves nothing.
func TestWhatIsNotOursIsNeverDeleted(t *testing.T) {
	for want, change := range map[string]func(map[string]any){
		"notOurs It has no mark of this release.":                 unmark,
		"notOurs It has no label that says that Helm manages it.": unlabel,
		"notOurs It belongs to release web (no namespace).":       func(o map[string]any) { delete(metadataOf(o)["annotations"].(map[string]any), releaseNamespace) },
		"notOurs It belongs to release shop/(no name).":           func(o map[string]any) { delete(metadataOf(o)["annotations"].(map[string]any), releaseName) },
		"notOurs It belongs to release shop/other.":               func(o map[string]any) { metadataOf(o)["annotations"].(map[string]any)[releaseName] = "other" },
	} {
		for op, make := range goesOn(t, func(l lab) { l.put(objectsAt+"new", change) }) {
			t.Run(op+" "+want, func(t *testing.T) {
				l, plan, run := make()
				expect(t, []any{actionOf(plan, "new"), plan["ready"], plan["counts"].(map[string]any)[notOurs], plan["counts"].(map[string]any)[remove]}, []any{want, true, int64(1), int64(0)})
				if !slices.Contains(warned(plan), "notOurs") || !strings.Contains(plan["summary"].(string), "leaves 1") {
					t.Error(warned(plan), plan["summary"])
				}
				run(plan)
				expect(t, []any{l.seen()["state"], l.color("new")}, []any{succeeded, "extra"})
				if !strings.Contains(results(l.seen()), "ConfigMap/new notOurs") {
					t.Error(results(l.seen()))
				}
			})
		}
	}
}

func TestAChangeOfWhatIsNotMarkedNeedsAYes(t *testing.T) {
	for _, change := range []func(map[string]any){unmark, unlabel} {
		of := func(l lab) { l.put(objectsAt+"a", change) }
		for op, make := range goesOn(t, of) {
			_, plan, _ := make()
			it := checkIn(plan, "unmarked")
			expect(t, []any{op, it["state"], it["blocks"], it["accept"], it["objects"], plan["ready"]}, []any{op, fail, true, "unmarked", []any{"/ConfigMap//a"}, false})
		}
		for op, make := range goesOn(t, of, "unmarked") {
			l, plan, run := make()
			if said, _ := input(t, plan)["accepted"].(string); !strings.Contains(said, "ConfigMap/a") {
				t.Error("the question does not name it: ", said)
			}
			run(plan)
			held := l.get(objectsAt + "a")
			expect(t, []any{op, l.seen()["state"], textIn(held, "annotations", releaseName), textIn(held, "labels", managedBy)}, []any{op, succeeded, "web", "Helm"})
		}
	}
}

// The marks go between the last check of the plan and the write.
func TestTheMarksAreLookedAtBeforeEachWrite(t *testing.T) {
	for _, change := range []func(map[string]any){unmark, unlabel} {
		for op, make := range goesOn(t, func(lab) {}) {
			l, plan, run := make()
			l.at("patch configmaps a", func() { l.put(objectsAt+"new", change) })
			run(plan)
			expect(t, []any{op, l.seen()["state"], outcomeOf(l.seen())["code"], l.color("new")}, []any{op, failed, "objectTaken", "extra"})
		}
		for op, make := range goesOn(t, func(lab) {}) {
			l, plan, run := make()
			before := l.color("a")
			l.at("create secrets "+keyOf("web", 3), func() { l.put(objectsAt+"a", change) })
			run(plan)
			expect(t, []any{op, l.seen()["state"], outcomeOf(l.seen())["code"], l.color("a")}, []any{op, failed, "objectTaken", before})
		}
		for op, make := range goesOn(t, func(lab) {}) {
			l, plan, run := make()
			l.put(objectsAt+"new", change)
			l.reset()
			run(plan)
			expect(t, []any{op, l.seen()["state"], l.wrote()}, []any{op, refused, []string(nil)})
		}
	}
}

// Whatever a plan says, the gate deletes no object of a manifest that has no marks.
func TestTheGateDeletesOnlyWhatIsMarked(t *testing.T) {
	l := newLab(t)
	l.put(objectsAt+"a", unmark)
	line := newActor(t.Context(), l.changing(), shop.Namespace, nil)
	infos, err := build(line.client, configMap("a", "blue"), false)
	if err != nil {
		t.Fatal(err)
	}
	who := identityOf(l.get(objectsAt + "a"))
	at := sentAs(infos[0], shop, digestOf(infos[0], shop))
	at.ours = true
	attempt := line.begin(&who, at)
	_, errs := line.client.Delete(infos, metav1.DeletePropagationBackground)
	expect(t, []any{len(errs) != 0, attempt.other, l.color("a")}, []any{true, "has no mark of this release", "blue"})
}

// back is an upgrade that fails when it makes extra, and goes back then.
func back(t *testing.T, yes ...string) (*upgradeLab, map[string]any) {
	l := newUpgradeLab(t, nil)
	l.put(objectsAt+"new", unmark)
	o := accepting(upgradeOptions(), yes...)
	o.OnFailure = RollBack
	return l, l.plans(o, ofRepository("extra: true"))
}

// The new chart lacks new, so the upgrade leaves it. The rollback after a failure would write into it.
func TestARollbackAfterAFailureTakesOverOnlyWhatWasNamed(t *testing.T) {
	_, plan := back(t)
	expect(t, []any{actionOf(plan, "new"), checkIn(plan, "unmarked")["objects"], plan["ready"]}, []any{"notOurs It has no mark of this release.", []any{"/ConfigMap//new"}, false})
	fails := func(l *upgradeLab, meanwhile func()) {
		l.on = func(w http.ResponseWriter, _ *http.Request, it call) bool {
			if it.String() != "create configmaps extra" || it.dry {
				return false
			}
			meanwhile()
			answer(w, 403, problem(403, "Forbidden", "PRIVATE"))
			return true
		}
	}
	l, plan := back(t, "unmarked")
	fails(l, func() {})
	expect(t, []any{outcomeOf(l.does(plan))["rolledBack"], l.color("a"), l.color("new")}, []any{succeeded, "blue", "extra"})

	l, plan = back(t, "unmarked")
	fails(l, func() { l.put(objectsAt+"b", unmark) })
	run := l.does(plan)
	expect(t, []any{outcomeOf(run)["rolledBack"], textIn(l.get(objectsAt+"b"), "annotations", releaseName)}, []any{refused, ""})
	if why := outcomeOf(run)["rollbackReason"].(string); !strings.Contains(why, "ConfigMap/b") {
		t.Error(why)
	}

	// Another one of the name is not the one that was accepted.
	l, plan = back(t, "unmarked")
	fails(l, func() { l.put(objectsAt+"new", func(o map[string]any) { metadataOf(o)["uid"] = "another" }) })
	expect(t, outcomeOf(l.does(plan))["rolledBack"], refused)
}

func TestWhatFluxHasNeedsAYesInEveryChange(t *testing.T) {
	flux := func(l lab) {
		l.put(objectsAt+"a", func(o map[string]any) {
			metadataOf(o)["labels"].(map[string]any)["helm.toolkit.fluxcd.io/name"] = "web"
		})
	}
	for op, make := range goesOn(t, flux) {
		_, plan, _ := make()
		it := checkIn(plan, "manager")
		expect(t, []any{op, it["state"], it["blocks"], it["accept"], plan["ready"]}, []any{op, fail, true, "manager", false})
	}
	for op, make := range goesOn(t, flux, "manager") {
		l, plan, run := make()
		expect(t, []any{op, plan["ready"], input(t, plan)["accepted"]}, []any{op, true, "Flux manages ConfigMap/a"})
		run(plan)
		expect(t, l.seen()["state"], succeeded)
	}
}

func TestWhatTemplatesReadElsewhereIsNamed(t *testing.T) {
	for template, want := range map[string][2]string{
		`{{ $x := lookup "v1" "Secret" "shop" "db" }}`:                                                  {"Reads Secrets while rendering", "Secret/shop/db"},
		`{{ $x := lookup "v1" "Secret" "" "" }}`:                                                        {"Reads Secrets while rendering", "Secret in every namespace"},
		`{{ $x := lookup "v1" "ConfigMap" "kube-system" "" }}`:                                          {"Reads other namespaces while rendering", "ConfigMap in kube-system"},
		`{{ $x := lookup "v1" "ConfigMap" "kube-system" "x" }}{{ $y := lookup "v1" "Secret" "a" "b" }}`: {"Reads Secrets while rendering", "Secret/a/b, ConfigMap/kube-system/x"},
		`{{ range list "a" "b" "c" "d" "e" "f" }}{{ $x := lookup "v1" "ConfigMap" "kube-system" . }}{{ $y := lookup "v1" "Secret" "shop" . }}{{ end }}`: {
			"Reads Secrets while rendering",
			"Secret/shop/a, Secret/shop/b, Secret/shop/c, Secret/shop/d, Secret/shop/e, Secret/shop/f, " +
				"ConfigMap/kube-system/a, ConfigMap/kube-system/b, ConfigMap/kube-system/c, ConfigMap/kube-system/d, ConfigMap/kube-system/e, ConfigMap/kube-system/f",
		},
		`{{ $x := lookup "v1" "ConfigMap" "shop" "b" }}`: {},
	} {
		l := newUpgradeLab(t, map[string]string{"web/templates/looks.yaml": template})
		plan := l.plans(upgradeOptions(), ofRepository(""))
		var got [2]string
		for _, w := range plan["warnings"].([]any) {
			if w := w.(map[string]any); w["id"] == "reads" {
				got = [2]string{w["text"].(string), strings.TrimSuffix(w["detail"].(string), ". A chart can copy what it reads into its own objects.")}
			}
		}
		expect(t, got, want)
	}
}

// What the person says yes to is named to the last one, however many there are.
func TestAYesNamesEveryObject(t *testing.T) {
	var manifest, all []string
	for _, name := range []string{"c", "d", "e", "f", "g", "h"} {
		manifest, all = append(manifest, configMap(name, "red")), append(all, "ConfigMap/"+name)
	}
	for id, change := range map[string]func(map[string]any){
		"unmarked": unmark,
		"manager": func(o map[string]any) {
			metadataOf(o)["labels"].(map[string]any)["helm.toolkit.fluxcd.io/name"] = "web"
		},
	} {
		l := newLab(t)
		first := strings.Join(manifest, "")
		l.record(3, common.StatusSuperseded, first)
		l.record(4, common.StatusDeployed, strings.ReplaceAll(first, "red", "blue"))
		l.install(strings.ReplaceAll(first, "red", "blue"))
		for _, name := range []string{"c", "d", "e", "f", "g", "h"} {
			l.put(objectsAt+name, change)
		}
		o := accepting(options(), id)
		o.To = 3
		plan := l.planned(o)
		said, _ := input(t, plan)["accepted"].(string)
		if !strings.HasSuffix(said, strings.Join(all, ", ")) {
			t.Error(id, said)
		}
		expect(t, len(checkIn(plan, id)["objects"].([]any)), 6)
	}
}
