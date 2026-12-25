package helmreleases

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

const realNamespace = "payments"

// real is what Helm itself stored in a cluster: `one` with HELM_DRIVER=configmap and two revisions, `plain` without
// it, and `both` first with it and then without. Only the namespace was renamed.
func real(t *testing.T, server *kubetest.Server) {
	t.Helper()
	raw, err := os.ReadFile("testdata/helm-storage.json")
	if err != nil {
		t.Fatal(err)
	}
	var stored []json.RawMessage
	if err := json.Unmarshal(raw, &stored); err != nil {
		t.Fatal(err)
	}
	for _, item := range stored {
		var kind metav1.TypeMeta
		if err := json.Unmarshal(item, &kind); err != nil {
			t.Fatal(err)
		}
		if kind.Kind == "Secret" {
			var secret v1.Secret
			if err := json.Unmarshal(item, &secret); err != nil {
				t.Fatal(err)
			}
			secret.Namespace = realNamespace
			server.Put(secret)
			continue
		}
		var body map[string]any
		if err := json.Unmarshal(item, &body); err != nil {
			t.Fatal(err)
		}
		server.Object("/api/v1/namespaces/"+realNamespace+"/configmaps/"+body["metadata"].(map[string]any)["name"].(string), body)
	}
}

func realCluster(t *testing.T) (*kubetest.Server, *provider, context.Context, resource.ReadTarget) {
	t.Helper()
	server := kubetest.InMemory(t)
	real(t, server)
	p := testProviderOn(t, server.Config)
	ctx, target := start(t, p)
	server.Requests()
	return server, p, ctx, target
}

// putConfigMap stores a release as Helm does with HELM_DRIVER=configmap.
func putConfigMap(server *kubetest.Server, secret v1.Secret) {
	server.Object("/api/v1/namespaces/"+secret.Namespace+"/configmaps/"+secret.Name, map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]any{"name": secret.Name, "uid": "cm-" + secret.Name, "labels": labelsOf(secret)},
		"data": map[string]any{"release": string(secret.Data["release"])},
	})
}

func labelsOf(secret v1.Secret) map[string]any {
	out := make(map[string]any)
	for name, value := range secret.Labels {
		out[name] = value
	}
	return out
}

func keyOf(name string) releases.Key { return releases.Key{Namespace: realNamespace, Name: name} }

func answered(t *testing.T, value resource.Value) (map[string]any, string) {
	t.Helper()
	native, err := resource.NativeFromValue(value)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(native)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "hunter") {
		t.Errorf("a value of the chart is told: %s", raw)
	}
	return native.(map[string]any), string(raw)
}

func TestReleasesOfBothStoragesAreListedAndToldApart(t *testing.T) {
	for driver, both := range map[string]string{
		// Helm finds the one in the storage that it is set to.
		"":          `"also":{"revision":1,"status":"deployed","storage":"configmap"},"appVersion":"4.5"`,
		"configmap": `"also":{"revision":2,"status":"deployed","storage":"secret"},"appVersion":"4.5"`,
	} {
		t.Run("driver "+driver, func(t *testing.T) {
			t.Setenv("HELM_DRIVER", driver)
			_, p, ctx, target := realCluster(t)
			page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
			if err != nil || page.Coverage.Kind != "complete" {
				t.Fatalf("%+v %v", page.Coverage, err)
			}
			found := map[string]string{}
			for _, record := range page.Records {
				body, raw := answered(t, record.Body)
				found[record.Reference.Address.ID] = body["storage"].(string) + " " + body["status"].(string) + " " + body["chart"].(string)
				if record.Reference.Address.ID == "both" && !strings.Contains(raw, both) {
					t.Errorf("%s, want %s", raw, both)
				}
				if record.SourceRevision == nil {
					t.Errorf("%s names no revision to act on", record.Reference.Address.ID)
				}
			}
			want := map[string]string{"one": "configmap deployed notes", "plain": "secret deployed notes", "both": "secret deployed notes"}
			if driver == "configmap" {
				want["both"] = "configmap deployed notes"
			}
			for name, says := range want {
				if found[name] != says {
					t.Errorf("%s: %q, want %q", name, found[name], says)
				}
			}
		})
	}
}

func TestARecordInAConfigMapIsReadAndMaskedAsOneInASecret(t *testing.T) {
	_, p, ctx, target := realCluster(t)
	reference := p.from(target).reference(keyOf("one"))
	for _, format := range []string{detailFormat.ID, liveFormat.ID} {
		record, err := p.Get(ctx, resource.GetRequest{Route: target.Route, Reference: reference, Representation: format})
		if err != nil {
			t.Fatal(err)
		}
		body, _ := answered(t, record.Body)
		if body["storage"] != "configmap" || format == detailFormat.ID && len(body["history"].([]any)) != 2 {
			t.Errorf("%s: %v", format, body)
		}
	}
	act := func(name, action string, input map[string]any) (map[string]any, string, error) {
		value, err := resource.ValueFromNative(input)
		if err != nil {
			t.Fatal(err)
		}
		out, err := p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: p.from(target).reference(keyOf(name)), Action: action, Input: value})
		if err != nil {
			return nil, "", err
		}
		body, raw := answered(t, out)
		return body, raw, nil
	}
	compared, raw, err := act("one", compareAction, map[string]any{"from": 1, "to": 2})
	if err != nil || compared["manifest"].(map[string]any)["state"] != "known" || !strings.Contains(raw, `"differs":1`) {
		t.Errorf("%s %v", raw, err)
	}
	object := map[string]any{"revision": 1, "apiVersion": "v1", "kind": "ConfigMap", "name": "one-cfg"}
	if text, _, err := act("one", manifestAction, object); err != nil || text["hidden"] == int64(0) && text["withheld"] == "" {
		t.Errorf("%v %v", text, err)
	}
}

func TestARevisionIsNeverOneOfTheOtherStorage(t *testing.T) {
	server, p, ctx, target := realCluster(t)
	server.Delete(realNamespace, "sh.helm.release.v1.both.v1") // Its ConfigMap has a revision 1 too.
	input, err := resource.ValueFromNative(map[string]any{"from": 1, "to": 2})
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.Action(ctx, resource.ActionRequest{Route: target.Route, Reference: p.from(target).reference(keyOf("both")), Action: compareAction, Input: input})
	if resource.ErrorCode(err) != "NOT_FOUND" {
		t.Errorf("%v", err)
	}
}

func TestReleasesInConfigMapsAreFollowed(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1))
	putConfigMap(server, helmtest.Release("shop", "web", 1, "deployed", nil))
	list := open(t, p, ctx, target)
	arrive(t, list, "payments/checkout 1", "shop/web 1")
	until(t, func() bool { return server.Watches() == 2 }, func() string { return "not both storages are followed" })
	// The look, and then the list and the watch of what is there.
	asked(t, server, map[string]int{
		"list secrets metadata": 1, "watch secrets metadata": 1, "list secrets in payments": 1,
		"list configmaps metadata": 2, "watch configmaps metadata": 1, "list configmaps in shop": 1,
	})
	putConfigMap(server, helmtest.Release("shop", "web", 2, "deployed", nil))
	expect(t, list, "changed shop/web 2 read")
	putConfigMap(server, helmtest.Release("payments", "checkout", 7, "failed", nil))
	expect(t, list, "changed payments/checkout 1 read") // It says now that there is another one.
	server.Delete("payments", "sh.helm.release.v1.checkout.v1")
	expect(t, list, "changed payments/checkout 7 read")
	for _, name := range []string{"web.v1", "web.v2"} {
		server.Object("/api/v1/namespaces/shop/configmaps/sh.helm.release.v1."+name, nil)
	}
	expect(t, list, "removed web")
}

func TestAClusterWithoutConfigMapReleasesPaysOneLook(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1))
		for i := range 40 { // What is no storage of Helm is not even answered.
			server.Object("/api/v1/namespaces/payments/configmaps/settings-"+string(rune('a'+i%26))+string(rune('a'+i/26)), map[string]any{"metadata": map[string]any{"name": "x"}})
		}
		arrive(t, open(t, p, ctx, target), "payments/checkout 1")
		health := target
		health.Representation = healthFormat.ID
		open(t, p, ctx, health)
		one := target
		one.Representation, one.Scope = detailFormat.ID, resource.QueryScope{oneOf("namespace", "payments"), oneOf("name", "checkout")}
		open(t, p, ctx, one)
		for range 3 {
			if _, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target}); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(time.Minute)
		counts, _ := server.Requests()
		looks := 0
		for words, n := range counts {
			if strings.Contains(words, "configmaps") {
				looks += n
			}
		}
		if looks != 1 || server.Watches() != 1 {
			t.Errorf("%d reads of ConfigMaps and %d watches: %v", looks, server.Watches(), counts)
		}
	})
}

func TestConfigMapsThatMayNotBeReadAreSaid(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1))
	server.Deny = func(words string) bool { return strings.Contains(words, "configmaps") }
	page, err := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	if err != nil || len(page.Records) != 1 || page.Coverage.Kind != "partial" || !strings.Contains(page.Coverage.Reason, "reading ConfigMaps is not permitted") {
		t.Errorf("%+v %v", page.Coverage, err)
	}
	expect(t, open(t, p, ctx, target), "payments/checkout 1 read", "end partial")
}

// The rows of the first storage do not end with the watch of the second.
func TestAWatchOfConfigMapsThatIsRefusedEndsOnlyTheirRows(t *testing.T) {
	server, p, ctx, target := clusterWith(t, deployed("payments", "checkout", 1))
	putConfigMap(server, helmtest.Release("shop", "web", 1, "deployed", nil))
	server.Deny = func(words string) bool { return words == "watch configmaps metadata" }
	list := open(t, p, ctx, target)
	said := map[string]bool{}
	for !said["removed web"] || !said["coverage partial"] {
		event := list.next(t)
		if said[event] = true; strings.HasPrefix(event, "failed") {
			t.Fatal(event)
		}
		if event == "end partial" { // The refusal came before the snapshot was sent.
			return
		}
	}
	server.Put(deployed("payments", "checkout", 2))
	for event := ""; event != "changed payments/checkout 2 read"; {
		event = list.next(t)
	}
}

func TestReleasesInADatabaseAreRefusedWithASentence(t *testing.T) {
	t.Setenv("HELM_DRIVER", "sql")
	_, p, ctx, target := realCluster(t)
	_, listed := p.Enumerate(ctx, resource.EnumerateRequest{Target: target})
	_, read := p.Get(ctx, resource.GetRequest{Route: target.Route, Reference: p.from(target).reference(keyOf("one")), Representation: target.Representation})
	followed := <-follow(t, p, ctx, target, &page{})
	for name, err := range map[string]error{"list": listed, "read": read, "follow": followed} {
		if resource.ErrorCode(err) != "UNSUPPORTED" || !strings.Contains(err.Error(), "SQL database") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
