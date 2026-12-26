package manifests

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func fieldsOf(t *testing.T, text string) map[string]any {
	t.Helper()
	if text == "" {
		return nil
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var out map[string]any
	if err := decoder.Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestThreeStatesTellWhatDiffersAndNoValue(t *testing.T) {
	for name, c := range map[string]struct {
		kind, stored, live, after string
		want                      []string
		drifted                   bool
	}{
		"a default of the cluster is no difference": {
			"Service", `{"spec":{"ports":[{"port":80}]}}`, `{"spec":{"clusterIP":"10.0.0.1","ports":[{"port":80,"protocol":"TCP","targetPort":80}]}}`, `{"spec":{"clusterIP":"10.0.0.1","ports":[{"port":80,"protocol":"TCP","targetPort":80}]}}`,
			nil, false,
		},
		"a probe that goes takes its defaults along": {
			"Pod", `{"spec":{"containers":[{"name":"a","readinessProbe":{"periodSeconds":2}}]}}`, `{"spec":{"containers":[{"name":"a","readinessProbe":{"failureThreshold":3,"periodSeconds":2}}]}}`, `{"spec":{"containers":[{"name":"a"}]}}`,
			[]string{"changes spec.containers[a].readinessProbe.periodSeconds 2 2"}, false,
		},
		"what somebody added to a part that stays, and that goes": {
			"Pod", `{"spec":{"containers":[{"name":"a","readinessProbe":{"periodSeconds":2}}]}}`, `{"spec":{"containers":[{"name":"a","readinessProbe":{"failureThreshold":9,"periodSeconds":2}}]}}`, `{"spec":{"containers":[{"name":"a","readinessProbe":{"periodSeconds":2}}]}}`,
			[]string{"changes spec.containers[a].readinessProbe.failureThreshold 9"}, false,
		},
		"a port that somebody changed": {
			"Service", `{"spec":{"ports":[{"port":80,"targetPort":80}]}}`, `{"spec":{"ports":[{"port":80,"protocol":"TCP","targetPort":81}]}}`, `{"spec":{"ports":[{"port":80,"protocol":"TCP","targetPort":81}]}}`,
			[]string{"drift spec.ports[80/TCP].targetPort 80 81 81"}, true,
		},
		"one that is gone, and comes back": {
			"ConfigMap", `{"data":{"a":"canary"}}`, `{"data":{}}`, `{"data":{"a":"canary"}}`,
			[]string{"changes data.a hidden"}, true,
		},
		"an order alone": {
			"Pod", ``, `{"spec":{"containers":[{"name":"a"},{"name":"b"}]}}`, `{"spec":{"containers":[{"name":"b"},{"name":"a"}]}}`,
			[]string{"order spec.containers"}, false,
		},
		"what no rule knows": {
			"Widget", `{"spec":{"a":"canary"}}`, `{"spec":{"a":"other","b":1}}`, `{"spec":{"a":"canary"}}`,
			[]string{"changes spec.a hidden", "changes spec.b 1"}, true,
		},
	} {
		t.Run(name, func(t *testing.T) {
			left := 100
			out := NewThreeList(100, &left)
			Masker{}.CompareThree(&out, Object{APIVersion: "v1", Kind: c.kind, Name: "x"}, fieldsOf(t, c.stored), fieldsOf(t, c.live), fieldsOf(t, c.after))
			var got []string
			for _, f := range out.Fields {
				said := f.Change + " " + f.Path
				if f.Hidden {
					said += " hidden"
				}
				for _, side := range []*string{f.Stored, f.Live, f.After} {
					if side != nil {
						said += " " + *side
					}
				}
				got = append(got, said)
			}
			if !reflect.DeepEqual(got, c.want) || out.Drifted != c.drifted {
				t.Errorf("%q %v\nwant %q %v", got, out.Drifted, c.want, c.drifted)
			}
		})
	}
}
