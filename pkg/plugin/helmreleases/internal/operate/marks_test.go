package operate

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/chart/common"
	"helm.sh/helm/v4/pkg/chart/common/util"
	chart "helm.sh/helm/v4/pkg/chart/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// marksAt holds schemas and texts, and marksToldAt what the plugin tells of each schema and whether Helm takes each text. The page
// has a test that has the editor read the same texts: it may mark no text that Helm takes.
const (
	marksAt     = "testdata/values.json"
	marksToldAt = "testdata/values-told.json"
)

type valueCase struct {
	Schema json.RawMessage
	Values string
	Texts  []string
}

func valueCases(t *testing.T) map[string]valueCase {
	body, err := os.ReadFile(marksAt)
	var all map[string]valueCase
	if err != nil || json.Unmarshal(body, &all) != nil {
		t.Fatal(err)
	}
	return all
}

// Set UPDATE_VALUES to write the file anew.
func TestWhatTheEditorIsToldAndWhatHelmTakes(t *testing.T) {
	out := make(map[string]any)
	for name, c := range valueCases(t) {
		made := &chart.Chart{Metadata: &chart.Metadata{Name: "x", Version: "1.0.0"}, Schema: c.Schema}
		made.Values, _ = common.ReadValues([]byte(c.Values))
		p := &Package{More: map[string]int{}, Texts: map[string]string{"values.yaml": c.Values}}
		p.fields(made)
		fields := make([]any, len(p.Fields))
		for i, f := range p.Fields {
			fields[i] = map[string]any{"path": f.Path, "type": f.Type, "typed": f.Typed, "only": f.Only, "enum": manifests.List(f.Enum), "default": f.Default}
		}
		takes := make(map[string]any)
		for _, text := range c.Texts {
			values, err := common.ReadValues([]byte(text))
			if err == nil {
				_, err = util.ToRenderValues(made, values, common.ReleaseOptions{Name: "x", Namespace: "x"}, nil)
			}
			takes[text] = err == nil
		}
		out[name] = map[string]any{"fields": fields, "closed": manifests.List(p.Closed), "takes": takes}
	}
	var body bytes.Buffer
	to := json.NewEncoder(&body)
	to.SetEscapeHTML(false)
	to.SetIndent("", " ")
	if err := to.Encode(out); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("UPDATE_VALUES") != "" {
		if err := os.WriteFile(marksToldAt, body.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	kept, err := os.ReadFile(marksToldAt)
	var is, was any
	if err != nil || json.Unmarshal(kept, &was) != nil || json.Unmarshal(body.Bytes(), &is) != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(is, was) {
		t.Error("the file that the test of the page reads is old: run this test with UPDATE_VALUES=1")
	}
}

// The clients of Helm take and refuse the same texts. HELM_CLIENTS names them, as a list of paths.
func TestTheClientsOfHelmTakeTheSame(t *testing.T) {
	clients := filepath.SplitList(os.Getenv("HELM_CLIENTS"))
	if len(clients) == 0 {
		t.Skip("set HELM_CLIENTS")
	}
	kept, err := os.ReadFile(marksToldAt)
	var told map[string]struct{ Takes map[string]bool }
	if err != nil || json.Unmarshal(kept, &told) != nil {
		t.Fatal(err)
	}
	for name, c := range valueCases(t) {
		dir := t.TempDir()
		for file, text := range map[string]string{"Chart.yaml": "apiVersion: v2\nname: x\nversion: 1.0.0\n", "values.yaml": c.Values, "values.schema.json": string(c.Schema)} {
			if err := os.WriteFile(filepath.Join(dir, file), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		for _, text := range c.Texts {
			for _, client := range clients {
				run := exec.CommandContext(t.Context(), client, "template", "x", dir, "-f", "-")
				run.Stdin = strings.NewReader(text)
				if said, err := run.CombinedOutput(); (err == nil) != told[name].Takes[text] {
					t.Errorf("%s, %s, %q: %s", client, name, text, said)
				}
			}
		}
	}
}
