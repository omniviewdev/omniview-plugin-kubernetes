package operate

import (
	"encoding/json"
	"maps"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	release "helm.sh/helm/v4/pkg/release/v1"
)

// answersOfDefinitions is what the pages are tested with, as the plans here gave it. HELM_UPDATE_ANSWERS=1 writes it again.
const answersOfDefinitions = "../../../../../ui/src/helm/answers/definitions.json"

// settled is an answer with a word for each thing that is drawn anew for every plan: one basis stays one, and another another.
func settled(answer any, basis map[string]string) any {
	switch it := answer.(type) {
	case []any:
		for i, one := range it {
			it[i] = settled(one, basis)
		}
	case map[string]any:
		for name, one := range it {
			text, _ := one.(string)
			switch {
			case name == "basis":
				if basis[text] == "" {
					basis[text] = "basis-" + strconv.Itoa(len(basis)+1)
				}
				it[name] = basis[text]
			case strings.HasPrefix(text, "sha256:"): // The files of the package are packed in any order.
				it[name] = "sha256:" + strings.Repeat("0", 64)
			case text != "" && (name == "plan" || name == "digest"):
				it[name] = strings.ToUpper(name) + "-1"
			case text != "" && name == "accept":
				id, _, _ := strings.Cut(text, "@")
				it[name] = id + "@1"
			case text != "" && (name == "made" || name == "updated"):
				it[name] = "2026-12-24T17:00:00Z"
			case name == "expires":
				it[name] = "2026-12-24T17:15:00Z"
			case name == "accept":
				yeses, _ := one.([]any)
				for i, yes := range yeses {
					id, _, _ := strings.Cut(yes.(string), "@")
					yeses[i] = id + "@1"
				}
			default:
				it[name] = settled(one, basis)
			}
		}
	}
	return answer
}

// The API server deletes every object of a kind with its definition. An uninstall and an install never delete one. A rollback
// and an upgrade do, where the target has none, and so does the rollback after a failure with one that the upgrade made.
func TestDefinitionsThatGo(t *testing.T) {
	const defined = "---\n" + widgets
	fated := func(answer map[string]any) (action, defines any) {
		for _, o := range answer["objects"].([]any) {
			if o := o.(map[string]any); o["kind"] == definition {
				return o["action"], o["defines"]
			}
		}
		return nil, nil
	}
	accepted := func(o Options) Options { o.Accept = []string{"deletesData"}; return o }
	plans := make(map[string]any)

	l := newLab(t)
	l.record(3, "deployed", second+defined)
	l.install(defined)
	plans["rollback"], plans["rollbackAccepted"] = l.planned(options()), l.planned(accepted(options()))

	both := defined + strings.NewReplacer("widgets", "gears", "Widget", "Gear").Replace(defined)
	two := newLab(t)
	two.record(3, "deployed", second+both)
	two.install(both)
	plans["rollbackOfTwo"] = two.planned(accepted(options()))

	u := newUpgradeLab(t, nil)
	u.record(3, "deployed", second+defined)
	u.install(defined)
	plans["upgrade"], plans["upgradeAccepted"] = u.plans(upgradeOptions(), ofRepository("")), u.plans(accepted(upgradeOptions()), ofRepository(""))

	back := upgradeOptions()
	back.OnFailure = RollBack
	plans["upgradeMakesOne"] = newUpgradeLab(t, map[string]string{"web/templates/crd.yaml": widgets}).plans(accepted(back), ofRepository(""))

	for name, want := range map[string]string{"rollback": remove, "rollbackAccepted": remove, "rollbackOfTwo": remove, "upgrade": remove, "upgradeAccepted": remove, "upgradeMakesOne": create} {
		answer := plans[name].(map[string]any)
		action, defines := fated(answer)
		expect(t, []any{name, action, defines, answer["ready"]}, []any{name, want, "Widget", name != "rollback" && name != "upgrade"})
	}
	a := newAwayLab(t, func(r *release.Release) { r.Manifest += defined })
	a.install(defined)
	action, _ := fated(a.plansAway(awayOptions()))
	expect(t, action, keep)

	body, err := json.Marshal(plans)
	if err != nil {
		t.Fatal(err)
	}
	var now map[string]any
	if err = json.Unmarshal(body, &now); err != nil {
		t.Fatal(err)
	}
	basis := make(map[string]string)
	for _, name := range slices.Sorted(maps.Keys(now)) {
		settled(now[name], basis)
	}
	if os.Getenv("HELM_UPDATE_ANSWERS") != "" {
		if body, err = json.MarshalIndent(now, "", " "); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(answersOfDefinitions, append(body, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	held, err := os.ReadFile(answersOfDefinitions)
	if err != nil {
		t.Fatal(err)
	}
	var was map[string]any
	if err = json.Unmarshal(held, &was); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(was, now) {
		t.Error("the plugin answers something else than the pages are tested with: write the file again")
	}
}
