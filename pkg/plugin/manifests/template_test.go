package manifests

import (
	"strings"
	"testing"

	kubeyaml "sigs.k8s.io/yaml"
)

func templateFrom(t *testing.T, text string) map[string]any {
	t.Helper()
	var out map[string]any
	if err := kubeyaml.Unmarshal([]byte(text), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAPodIsOfTheOneRevisionThatHasItsTemplate(t *testing.T) {
	const (
		one = "spec: {hostNetwork: false, containers: [{name: app, image: 'web:1', resources: {limits: {cpu: 1000m}}}]}"
		two = "spec: {containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1}}}]}"
	)
	// What Kubernetes answers for a template: with its defaults, its own labels and its way to write an amount.
	live := func(image, inContainer, inSpec string) string {
		return "metadata: {creationTimestamp: null, labels: {pod-template-hash: abc}, annotations: {kubectl.kubernetes.io/restartedAt: now}}\nspec: {restartPolicy: Always, dnsPolicy: ClusterFirst, schedulerName: default-scheduler, securityContext: {}, terminationGracePeriodSeconds: 30, containers: [{name: app, image: '" + image + "', imagePullPolicy: IfNotPresent, terminationMessagePath: /dev/termination-log, terminationMessagePolicy: File, resources: {limits: {cpu: '1'}}" + inContainer + "}]" + inSpec + "}"
	}
	env := func(value string) string {
		return "spec: {containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1}}, env: [{name: MODE, value: " + value + "}]}]}"
	}
	for name, c := range map[string]struct {
		live   string
		stored []string // the newest first, and the oldest is r1
		want   int
	}{
		"the defaults of Kubernetes":                {live("web:1", "", ""), []string{two, one}, 1},
		"a template that states a default":          {live("web:2", "", ""), []string{"spec: {restartPolicy: Always, containers: [{name: app, image: 'web:2', imagePullPolicy: IfNotPresent, resources: {limits: {cpu: 1}}}]}", one}, 2},
		"two revisions with one template":           {live("web:2", "", ""), []string{two, two, one}, 0},
		"two of them that Kubernetes takes for one": {live("web:2", "", ""), []string{two, "spec: {dnsPolicy: ClusterFirst, containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1000m}}}]}"}, 0},
		"a node selector set by hand":               {live("web:2", "", ", nodeSelector: {disk: ssd}"), []string{two, one}, 0},
		"an account and a network set by hand":      {live("web:2", "", ", serviceAccountName: admin, serviceAccount: admin, hostNetwork: true"), []string{two, one}, 0},
		"a grace period set by hand":                {strings.Replace(live("web:2", "", ""), "Seconds: 30", "Seconds: 5", 1), []string{two, one}, 0},
		"an image set by hand":                      {live("web:3", "", ""), []string{two, one}, 0},
		"a text false and a text zero":              {live("web:2", ", env: [{name: MODE, value: 'false'}]", ""), []string{env("'0'"), env("'false'")}, 1},
		"the user that an older one does not state": {live("web:2", "", ""), []string{"spec: {containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1}}, securityContext: {runAsUser: 0}}]}", two}, 1},
		"the user of the newer one":                 {live("web:2", ", securityContext: {runAsUser: 0}", ""), []string{"spec: {containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1}}, securityContext: {runAsUser: 0}}]}", two}, 2},
		"an account under its old name":             {live("web:2", "", ", serviceAccountName: web, serviceAccount: web"), []string{"spec: {serviceAccount: web, containers: [{name: app, image: 'web:2', resources: {limits: {cpu: 1}}}]}", two}, 2},
		"a newer revision that was not read":        {live("web:1", "", ""), []string{"", one}, 0},
		"an older revision that was not read":       {live("web:2", "", ""), []string{two, ""}, 2},
		"no template, as of an object not seen":     {"{}", []string{two}, 0},
	} {
		stored := make([]StoredTemplate, len(c.stored))
		for i, text := range c.stored {
			stored[i] = StoredTemplate{Revision: len(c.stored) - i, Print: printOf(templateFrom(t, text))}
		}
		if got := revisionOf(printOf(templateFrom(t, c.live)), stored); got != c.want {
			t.Errorf("%s: r%d, want r%d", name, got, c.want)
		}
	}
	old := []StoredTemplate{{5, printOf(templateFrom(t, two))}, {3, printOf(templateFrom(t, one))}}
	if got := revisionOf(old[1].Print, old); got != 0 {
		t.Errorf("r%d, and r4 is not stored", got)
	}
}
