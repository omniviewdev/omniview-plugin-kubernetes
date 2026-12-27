package manifests

import (
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/changetest"
)

// Whether a comparison says each change is not shown by examples here: a machine changes one place after the other of every kind that
// Kubernetes has, and of each object of the table of defaults.

// withoutPlace are the changes that are no match and have no row of their own.
var withoutPlace = map[string]string{
	`(?:Role|ClusterRole|FlowSchema) \S*[rR]ules an item gone`: "a rule of the files that has nothing in it",
	`\S+ (?:\S+\.)?template(?:\.spec)? gone`:                   "a template of the files that has nothing in it",
}

func TestEachChangeInAClusterIsSaid(t *testing.T) {
	cases := changetest.EveryKind()
	if len(cases) < 40 {
		t.Fatalf("only %d kinds", len(cases))
	}
	if withRaces { // It takes minutes then and finds none: one place is changed after the other. The run without it has every kind.
		clear(cases)
	}
	maps.Copy(cases, changetest.ServerCases())
	const own = "spec: {a: 1, b: text, c: true, d: {e: f}, g: [a, b], h: [{name: a, i: 1}, {name: b, i: 2}], j: [{k: 1}, {k: 2}], l: {}, m: []}"
	cases["an own kind"] = changetest.Case{APIVersion: "x.test/v1", Kind: "Thing", Name: "it", Stated: own, Live: own}
	if testing.Short() {
		t.Skip()
	}
	var mu sync.Mutex
	tried, used := 0, make(map[string]bool)
	t.Cleanup(func() {
		t.Logf("%d changes of %d objects", tried, len(cases))
		for place, why := range changetest.Reasons {
			if !used[why] && !withRaces {
				t.Errorf("no change is passed over at %s any more", place)
			}
		}
	})
	for _, name := range slices.Sorted(maps.Keys(cases)) {
		of := cases[name]
		c := serverCase{Object{APIVersion: of.APIVersion, Kind: of.Kind, Name: of.Name}, of.Stated, of.Live}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			live := Own(named(yamlOf(t, c.live)))
			stated := copied(live).(map[string]any)
			if c.stated != c.live {
				stated = named(yamlOf(t, c.stated))
			}
			if !Explained(c.object, stated, live, nil) {
				t.Fatal("no match before any change")
			}
			before, _ := WithoutDefaults(c.object, stated, live, nil)
			missed, others, began, count := make(map[string]bool), make(map[string]bool), time.Now(), 0
			changetest.EveryChange(stated, live, "", func(place, what string, value any) {
				count++
				is := value.(map[string]any)
				left := 3000
				if kinds := []string{"a key", "an empty key", "gone", "an item gone", "another", "emptied"}; slices.Contains(kinds, what) || strings.HasSuffix(what, "item at 0") { // Not the order: names decide that there too, and it is said in another way.
					two, helm := NewFieldList(1000, &left), NewThreeList(1000, &left)
					Masker{}.Compare(&two, c.object, []Entry{{Object: c.object, Fields: live}}, []Entry{{Object: c.object, Fields: is}})
					none := func(string) bool { return false }
					Masker{}.CompareLive(&helm, c.object, stated, is, live, nil, none)
					Masker{}.CompareAdded(&helm, &helm, c.object, stated, is, live, nil, none)
					if len(two.Fields) == 0 || len(helm.Fields) == 0 {
						others[fmt.Sprintf("%s: %s (two %v, Helm %v)", place, what, len(two.Fields) != 0, len(helm.Fields) != 0)] = true
					}
				}
				list := NewThreeList(1000, &left)
				Masker{}.CompareThree(&list, c.object, stated, is, is)
				Masker{}.CompareMore(&list, c.object, stated, is, nil, nil, nil)
				said, explained := len(list.Fields) != 0, Explained(c.object, stated, is, nil)
				if !said && !explained { // No match, but only Explained knows it: the page says it without a place.
					if changetest.Deliberate(withoutPlace, c.object.Kind, place, what) == "" {
						missed[place+": "+what+" has no place"] = true
					}
					return
				}
				text, _ := WithoutDefaults(c.object, stated, is, nil)
				if said && !explained && !reflect.DeepEqual(text, before) {
					return
				}
				if why := changetest.Deliberate(changetest.Reasons, c.object.Kind, place, what); why != "" {
					mu.Lock()
					used[why] = true
					mu.Unlock()
					return
				}
				missed[fmt.Sprintf("%s: %s (list %v, text %v)", place, what, said, !reflect.DeepEqual(text, before))] = true
			})
			mu.Lock()
			tried += count
			mu.Unlock()
			if took := time.Since(began); took > 5*time.Second {
				t.Logf("%s: %d in %s", name, count, took)
			}
			if len(others) != 0 {
				all := slices.Sorted(maps.Keys(others))
				t.Errorf("%s, %d not said of two texts or by Helm:\n  %s", name, len(all), strings.Join(all[:min(len(all), 12)], "\n  "))
			}
			if len(missed) != 0 {
				all := slices.Sorted(maps.Keys(missed))
				t.Errorf("%s, %d not said:\n  %s", name, len(all), strings.Join(all[:min(len(all), 12)], "\n  "))
			}
		})
	}
}
