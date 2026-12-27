package operate

import (
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

func sized(text string) string {
	return "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: large}\n" + text
}

// commented is a ConfigMap of so many bytes that is short as JSON, as a definition with its indents is.
func commented(size int) string {
	return sized("data:\n" + strings.Repeat("  # "+strings.Repeat("x", 1000)+"\n", size/1005) + "  a: b\n")
}

func TestALargeDocumentIsNotOdd(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct{ manifest, says string }{
		"2 MiB of comments":  {commented(2 << 20), ""},
		"2 MiB of a value":   {sized("data: {a: " + strings.Repeat("x", 2<<20) + "}\n"), ""},
		"too much text":      {commented(manifests.MaxDocument + 10_000), "A document has more than 4 MiB of text. Use the Helm client."},
		"too much JSON":      {sized("data: {a: " + strings.Repeat("x", manifests.MaxObject) + "}\n"), "ConfigMap/large has 3.0 MiB as JSON. An API server takes 3 MiB at most."},
		"too many values":    {sized("data: [" + strings.Repeat("0,", 600_000) + "0]\n"), "A document has more values than Omniview reads. Use the Helm client."},
		"JSON that escapes":  {sized("data: {a: " + strings.Repeat("<", 1<<20) + "}\n"), "ConfigMap/large has 6.0 MiB as JSON. An API server takes 3 MiB at most."},
		"the whole manifest": {strings.Repeat("---\n"+commented(3<<20), 3), "The manifest has more than 8 MiB of text. Use the Helm client."},
	} {
		t.Run(name, func(t *testing.T) {
			w := &work{op: upgrades}
			ok := w.plainShapes(&release.Release{Manifest: c.manifest, Info: &release.Info{Status: common.StatusDeployed}})
			var got string
			for _, it := range w.checks {
				got = titles[it.id] + ": " + it.text
			}
			want := ""
			if c.says != "" {
				want = "Object too large: " + c.says
			}
			expect(t, []any{ok, got}, []any{c.says == "", want})
		})
	}
	// An uninstall sends nothing of it, so what no server takes stops no uninstall.
	w := &work{op: uninstalls}
	expect(t, w.plainShapes(&release.Release{Manifest: sized("data: {a: " + strings.Repeat("x", manifests.MaxObject) + "}\n")}), true)
}

func TestAnInstallTakesALargeDocument(t *testing.T) {
	t.Parallel()
	l := newInstallLab(t, map[string]string{"web/templates/large.yaml": commented(5 << 18)})
	plan := l.plans(installOptions(), "")
	expect(t, []any{stateOf(plan, "shape"), actionOf(plan, "large"), plan["ready"]}, []any{pass, "create", true})
}
