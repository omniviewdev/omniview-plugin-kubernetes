package operate

import (
	"testing"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
)

// The part of an address that can be a token comes masked, with a hash that names the source.
func TestAReferenceCanBeMasked(t *testing.T) {
	for text, good := range map[string]bool{
		"oci://ghcr.test/org/web": true, "oci://ghcr.test/***/charts~0123456789ab/web": true, "oci://ghcr.test/***~0123456789ab/web": true,
		"oci://ghcr.test/**/web": false, "oci://ghcr.test/a***/web": false, "oci://ghcr.test/charts~0123/web": false, "oci://***/web": false,
	} {
		if referenceText.MatchString(text) != good {
			t.Error(text)
		}
	}
}

func TestAPackageOfARegistryIsTheChartThatWasAskedFor(t *testing.T) {
	for reference, want := range map[string]string{"oci://ghcr.test/team/web": pass, "oci://ghcr.test/***/charts~0123456789ab/web": pass, "oci://ghcr.test/team/other": fail, "oci://ghcr.test/web/other": fail} {
		l := newUpgradeLab(t, nil)
		asked := Upgrade{Source: Source{Kind: FromRegistry, ChartRef: host.ChartRef{Reference: reference, Version: "2.0.0"}}}
		if plan := l.plans(upgradeOptions(), asked); stateOf(plan, "chart") != want || want == fail && plan["ready"] != false {
			t.Errorf("%s: %v", reference, checkIn(plan, "chart"))
		}
	}
}
