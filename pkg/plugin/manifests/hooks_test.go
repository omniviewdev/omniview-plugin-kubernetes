package manifests

import (
	"maps"
	"testing"
)

func TestAHookIsKnownByItsTemplate(t *testing.T) {
	grpc := func(name string) Hook {
		return NewHook("Pod", name, "web/templates/tests/grpc.yaml", []string{"test"}, "metadata: {name: "+name+"}")
	}
	other := func(kind, name, template, event string) Hook {
		return NewHook(kind, name, template, []string{event}, "metadata: {name: "+name+"}")
	}
	for name, c := range map[string]struct {
		older, newer []Hook
		want         map[int]int
	}{
		"another name each time":         {[]Hook{grpc("t-abcde")}, []Hook{grpc("t-fghij")}, map[int]int{0: 0}},
		"the same name":                  {[]Hook{grpc("t")}, []Hook{grpc("t")}, nil},
		"another template":               {[]Hook{grpc("a")}, []Hook{other("Pod", "b", "web/templates/tests/jwt.yaml", "test")}, nil},
		"another event":                  {[]Hook{grpc("a")}, []Hook{other("Pod", "b", "web/templates/tests/grpc.yaml", "pre-upgrade")}, nil},
		"another kind":                   {[]Hook{grpc("a")}, []Hook{other("Job", "b", "web/templates/tests/grpc.yaml", "test")}, nil},
		"a template that nobody knows":   {[]Hook{other("Pod", "a", "", "test")}, []Hook{other("Pod", "b", "", "test")}, nil},
		"two of one template, in order":  {[]Hook{grpc("a"), grpc("b")}, []Hook{grpc("c"), grpc("d")}, map[int]int{0: 0, 1: 1}},
		"one of two kept its name":       {[]Hook{grpc("a"), grpc("b")}, []Hook{grpc("c"), grpc("a")}, map[int]int{0: 1}},
		"a template that makes one more": {[]Hook{grpc("a")}, []Hook{grpc("b"), grpc("c")}, nil},
	} {
		if got := Renamed(c.older, c.newer); !maps.Equal(got, c.want) {
			t.Errorf("%s: %v", name, got)
		}
	}
}

// Only the name itself is no difference. A hook that uses its name for something does something else under another one.
func TestAHookIsTheSameWithoutItsNameAlone(t *testing.T) {
	job := func(name, spec string) Hook {
		return NewHook("Job", name, "web/templates/job.yaml", nil, "# Source: web\napiVersion: batch/v1\nkind: Job\nmetadata: {name: \""+name+"\", labels: {app: web}}\nspec: "+spec)
	}
	for _, c := range []struct {
		older, newer Hook
		same         bool
	}{
		{job("t-abcde", "{image: one}"), job("t-fghij", "{image: one}"), true},
		{job("t-abcde", "{image: one}"), job("t-fghij", "{image: two}"), false},
		{job("orders", "{args: [--drop-table, orders]}"), job("customers", "{args: [--drop-table, customers]}"), false},
		{job("1.4.0", "{image: \"shop/migrate:1.4.0\"}"), job("2.0.0", "{image: \"shop/migrate:2.0.0\"}"), false},
		{NewHook("Job", "a", "x", nil, "{a: a"), NewHook("Job", "b", "x", nil, "{a: b"), false},
	} {
		if same := c.older.Body == c.newer.Body; same != c.same {
			t.Errorf("%s and %s: %v", c.older.Name, c.newer.Name, same)
		}
	}
}
