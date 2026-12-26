package manifests

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestAnAddressIsReadOnlyWhereSomethingSaysSo(t *testing.T) {
	const sure, full = " sure", " full"
	for _, c := range []struct {
		variable, text string
		want           []string
	}{
		{"DB_HOST", "db", []string{"db//0" + sure}},
		{"DB_HOST", "db.data", []string{"db/data/0" + sure}},
		{"X", "db.data.svc", []string{"db/data/0" + full}},
		{"X", "db.data.svc.cluster.local.:5432", []string{"db/data/5432" + full}},
		{"X", "jdbc:postgresql://user:canary@db:5432/canary?password=canary", []string{"db//5432" + sure}},
		{"brokers", "a:9092, b:9092", []string{"a//9092" + sure, "b//9092" + sure}},
		{"apiUrl", "http://api/v1", []string{"api//0" + sure}},
		{"LOG_LEVEL", "info", []string{"info//0"}}, // Nothing says that it is an address, so nothing is made of it.
		{"IMAGE", "redis:7", []string{"redis//7"}}, // Only a port of that Service would.
		{"URL", "https://api.example.com", nil},
		{"URL", "http://$(HOST):80", nil},
		{"URL", "http://[::1]:80", nil},
		{"HOST", "10.0.0.1", nil},
		{"HOST", "db:canary", nil},
		{"HOST", strings.Repeat("a", maxAddress+1), nil},
		{"HOSTS", strings.TrimSuffix(strings.Repeat("a,", maxNames+1), ","), slices8("a//0" + sure)},
	} {
		var got []string
		for _, a := range addressesIn(c.variable, c.text) {
			text := fmt.Sprintf("%s/%s/%d", a.name, a.namespace, a.port)
			if a.full {
				text += full
			} else if a.sure {
				text += sure
			}
			got = append(got, text)
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s=%.80s: %q, want %q", c.variable, c.text, got, c.want)
		}
	}
}

func slices8(text string) (out []string) {
	for range maxNames {
		out = append(out, text)
	}
	return out
}

func TestTheNameOfAVariableTellsThatNobodyMayLook(t *testing.T) {
	for _, name := range []string{"DB_PASSWORD", "dbPassword", "DB_PASS", "API_KEY", "APIKEY", "accessToken", "CLIENT_SECRET_URL", "REDIS_AUTH", "AWS_CREDENTIALS", "SESSION_SALT", "PGPASSWORD"} {
		if !looksSecret(name) {
			t.Errorf("%s is looked at", name)
		}
	}
	for _, name := range []string{"DB_HOST", "AUTH_SERVICE_URL", "KEYCLOAK_URL", "COMPASS_ADDR", "MONKEY_HOST", "", "_"} {
		if looksSecret(name) {
			t.Errorf("%s is not looked at", name)
		}
	}
}

func TestATemplateNamesEachObjectOnceAndNoText(t *testing.T) {
	spec := fieldsOf(t, `{"serviceAccountName":"web","imagePullSecrets":[{"name":"pull"}],
		"volumes":[{"name":"conf","configMap":{"name":"conf","optional":true}},{"name":"data","persistentVolumeClaim":{"claimName":"data"}},{"name":"tls","secret":{"secretName":"tls"}},
			{"name":"token","projected":{"sources":[{"configMap":{"name":"kube-root-ca.crt"}},{"secret":{"name":"joined"}}]}}],
		"initContainers":[{"name":"wait","env":[{"name":"X","valueFrom":{"secretKeyRef":{"name":"first","key":"k"}}}]}],
		"containers":[{"name":"app","envFrom":[{"configMapRef":{"name":"conf"}},{"secretRef":{"name":"all"}}],
			"env":[{"name":"DB_HOST","value":"db"},{"name":"DB_PASSWORD","value":"cache"},{"name":"a1b2c3d4e5","value":"http://cache"},{"name":"CACHE_URL","valueFrom":{"configMapKeyRef":{"name":"more","key":"canary"}}}]}]}`)
	found := uses{namespace: "shop"}
	var asked []string
	found.template(spec, func(a address) (Use, bool) {
		asked = append(asked, a.name)
		return Use{Name: a.name, Namespace: "shop"}, true
	})
	got := make([]string, len(found.items))
	for i, use := range found.items {
		got[i] = fmt.Sprintf("%s %s %s %v %v", use.Kind, use.Name, use.Field, use.Optional, use.Named)
	}
	want := []string{
		"ServiceAccount web serviceAccountName false false", "Secret pull imagePullSecrets false false",
		"ConfigMap conf volumes[conf] false false", // One place needs it.
		"PersistentVolumeClaim data volumes[data] false false", "Secret tls volumes[tls] false false", "Secret joined volumes[token] false false",
		"Secret first initContainers[wait].env[X] false false", "Secret all containers[app].envFrom false false",
		"Service db containers[app].env[DB_HOST] false true",
		"Service cache containers[app].env false true", // A name that looks random is not told.
		"ConfigMap more containers[app].env[CACHE_URL] false false",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s", strings.Join(got, "\n"))
	}
	if !reflect.DeepEqual(asked, []string{"db", "cache"}) {
		t.Errorf("looked at %q", asked)
	}
}

func TestACertificateCoversOneLabelOfAStar(t *testing.T) {
	for host, want := range map[string]bool{"shop.example.com": true, "SHOP.example.com": true, "a.example.org": true, "a.b.example.org": false, "example.org": false, "": false, "other": false} {
		if covers([]string{"shop.example.com", "*.example.org", "*.", ""}, host) != want {
			t.Errorf("%q: %v", host, !want)
		}
	}
}
