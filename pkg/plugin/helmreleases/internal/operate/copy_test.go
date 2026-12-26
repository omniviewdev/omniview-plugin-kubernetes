package operate

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// What a copy merges is what the install gets: numbers keep their digits, and a null still takes a default away.
func TestAnInstallGetsWhatACopyMerged(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/values.yaml": "color: green\npassword: ''\nextra: false\nreplicas: 1\ngroup: {count: 1, size: 2}\n"})
	got, err := ArrangeCopy(t.Context(), l.api, ofRepository("color: blue\ngroup: {size: null}\npassword: typed\n"), Copy{Values: json.RawMessage(`{"color":"PRIVATE","password":"PRIVATE","replicas":1234567890,"group":{"count":7,"size":8}}`)})
	if err != nil {
		t.Fatal(err)
	}
	if got.Open != 0 || got.Merged != `{"color":"blue","group":{"count":7,"size":null},"password":"typed","replicas":1234567890}` {
		t.Errorf("%d open: %s", got.Open, got.Merged)
	}
	plan := l.plans(installOptions(), got.Merged)
	if chart := plan["chart"].(map[string]any); chart["digest"] != got.Digest || got.Digest == "" {
		t.Errorf("%v is not %s", chart["digest"], got.Digest)
	}
	if values := plan["values"].(map[string]any); values["edited"] != int64(5) {
		t.Errorf("%v", values)
	}
}

func TestACopyIsRefusedLikeAnInstall(t *testing.T) {
	l := newInstallLab(t, nil)
	for want, asked := range map[string]Upgrade{
		"no valid YAML": ofRepository("a: [\n"),
		"Choose where":  {Source: Source{Kind: FromRelease}},
		"not what was":  {Source: Source{Kind: FromRepository, ChartRef: ofRepository("").Source.ChartRef}},
	} {
		if want == "not what was" {
			asked.Source.Version = "3.0.0"
		}
		if _, err := ArrangeCopy(t.Context(), l.api, asked, Copy{}); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
}

// Any window can open a run and plan it again. What it was a copy of is all that the run says: no name and no value of its values.
func TestTheRunOfACopySaysWhatItIsACopyOf(t *testing.T) {
	l := newInstallLab(t, nil)
	o := installOptions()
	o.New.CopyOf = &CopySource{Connection: "stg-eu", Namespace: "pay", Name: "web"}
	run := l.does(l.plans(o, "color: PRIVATE\n"))
	want := map[string]any{"connection": "stg-eu", "namespace": "pay", "name": "web"}
	if got := run["options"].(map[string]any)["copyOf"]; !reflect.DeepEqual(got, want) || run["state"] != "succeeded" {
		t.Errorf("%v %v", run["state"], got)
	}
	if text := printed(run); strings.Contains(text, "PRIVATE") {
		t.Errorf("the run tells a value: %s", text)
	}
	l = newInstallLab(t, nil)
	if _, there := l.does(l.plans(installOptions(), ""))["options"].(map[string]any)["copyOf"]; there {
		t.Error("a plain install says that it is a copy")
	}
}
