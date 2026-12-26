package manifests

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestOnlyATextThatIsAnAddressGivesOne(t *testing.T) {
	for text, want := range map[string]string{
		"db:5432": "db//5432", "db.data:5432": "db/data/5432", "a:9092, b:9092": "a//9092 b//9092",
		"db.data.svc": "db/data/0 full", "db.data.svc.cluster.local.:5432": "db/data/5432 full",
		"db-0.db.data.svc.cluster.local:9092,db-1.db.data.svc:9092": "db/data/9092 full db/data/9092 full", // Pods of one Service
		"http://api/v1": "api//0 sure", "jdbc:postgresql://user:canary@db:5432/x?password=canary": "db//5432 sure", "mongodb://u:p@a:27017,b:27017/x": "a//27017 sure b//27017 sure",
		"PLAINTEXT://a:9092,PLAINTEXT://b:9092": "a//9092 sure b//9092 sure", "https://hooks.example.com:443/a": "",
		// A word is none by itself: only the name of its variable can say so.
		"db": "", "admin": "", "db.data": "", "1.2": "", "1.2.3": "",
		// Another cluster, this machine, a number.
		"gone.shop.svc.clusterset.local": "", "db.shop.svc.cluster-two.example.com": "", "x.svc.cluster.local": "", "http://localhost:80": "", "10.0.0.1:80": "", "http://[::1]:80": "",
		// What does not read as one address says nothing, whatever parts of it look like one.
		"postgres://user:x,hunter2/abc@nowhere:5432": "", "x://u:tok,hunter2.zone.svc/abc@db": "", "x://u:a@hunter2:80@db": "", "http://api:80/x?to=a@b": "", "user:pa,db.shop.svc": "", "db:canary": "", "db:0": "", "db:99999": "",
		"db:5432 hunter2:80": "", "http://$(HOST):80": "", "jdbc:sqlserver://db:1433;password=hunter2": "", "://db": "", "http://": "", ",": "", "http://a://b": "",
		strings.Repeat("a", maxAddress) + ":1":                      "",
		strings.TrimSuffix(strings.Repeat("a:1,", maxNames+1), ","): strings.TrimSpace(strings.Repeat("a//1 ", maxNames)),
	} {
		var got []string
		for _, a := range addressesIn(text) {
			got = append(got, fmt.Sprintf("%s/%s/%d", a.name, a.namespace, a.port))
			if a.full {
				got = append(got, "full")
			} else if a.sure {
				got = append(got, "sure")
			}
		}
		if strings.Join(got, " ") != want {
			t.Errorf("%.80s: %q, want %q", text, got, want)
		}
	}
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

func TestAWordIsAHostOnlyWhereItsVariableEndsSo(t *testing.T) {
	for _, c := range []struct{ variable, text, want string }{
		{"DB_HOST", "postgres", "postgres"}, {"db_hostname", "postgres", "postgres"}, {"CACHE_ADDR", "redis", "redis"}, {"X_ADDRESS", "a", "a"}, {"X_ENDPOINT", "a", "a"}, {"SMTP_SERVER", "mail", "mail"}, {"API_SERVICE", "api", "api"}, {"HOST", "api", "api"},
		{"SMTP_SERVER_LOGIN", "admin", ""}, {"ADMIN", "admin", ""}, {"SERVER_ROLE", "worker", ""}, {"SERVER_NAME", "web", ""}, {"GHOST", "a", ""}, {"DBHOST", "a", ""}, {"DB_HOSTS", "a", ""}, {"SECRET_HOST", "a", ""},
		{"DB_HOST", "localhost", ""}, {"DB_HOST", "10", ""}, {"USE_SERVER", "true", ""}, {"DB_HOST", "a.b", "a"}, {"DB_HOST", "10.b", ""}, {"DB_HOST", "a.b.c", ""}, {"DB_HOST", "10.0.0.1", ""}, {"ROLE", "a.b", ""}, {"DD_SERVICE", "api", ""}, {"API_SERVICE", "web", ""}, {"API_HOST", "web", "web"}, {"DB_HOST", "a b", ""}, {"DB_HOST", "", ""}, {"DB_HOST", "a,b", ""}, {"DB_HOST", "Postgres", ""},
	} {
		o := workloadOf(t, `{}`)
		o.body["spec"].(map[string]any)["template"].(map[string]any)["spec"] = map[string]any{"containers": []any{map[string]any{"name": "app", "env": []any{map[string]any{"name": c.variable, "value": c.text}}}}}
		got := ""
		for _, a := range templateOf(o).addresses {
			got += a.name
		}
		if got != c.want {
			t.Errorf("%s=%s: %q, want %q", c.variable, c.text, got, c.want)
		}
	}
}

func workloadOf(t *testing.T, text string) *LiveObject {
	o := newLiveObject(Planned{Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Namespace: "shop", Name: "web"}})
	o.body = map[string]any{"spec": map[string]any{"template": map[string]any{"spec": fieldsOf(t, text)}}}
	return &o
}

func TestATemplateNamesEachObjectOnceAndNoText(t *testing.T) {
	found := templateOf(workloadOf(t, `{"serviceAccountName":"web","imagePullSecrets":[{"name":"pull"}],
		"volumes":[{"name":"conf","configMap":{"name":"conf","optional":true}},{"name":"data","persistentVolumeClaim":{"claimName":"data"}},{"name":"tls","secret":{"secretName":"tls"}},
			{"name":"token","projected":{"sources":[{"configMap":{"name":"kube-root-ca.crt"}},{"secret":{"name":"joined"}}]}},
			{"name":"share","azureFile":{"secretName":"share"}},{"name":"flex","flexVolume":{"secretRef":{"name":"flex"}}},{"name":"ceph","cephfs":{"secretRef":{"name":"ceph"}}},{"name":"own","ephemeral":{"volumeClaimTemplate":{}}}],
		"initContainers":[{"name":"wait","env":[{"name":"X","valueFrom":{"secretKeyRef":{"name":"first","key":"k"}}}]}],
		"containers":[{"name":"app","envFrom":[{"configMapRef":{"name":"conf"}},{"secretRef":{"name":"all"}}],
			"env":[{"name":"DB","value":"old:1"},{"name":"DB","value":"db:1"},{"name":"DB_PASSWORD","value":"cache:1"},{"name":"IMAGE","value":"redis:7"},{"name":"a1b2c3d4e5","value":"http://cache"},{"name":"CACHE_URL","valueFrom":{"configMapKeyRef":{"name":"more","key":"canary"}}}]}]}`))
	var got []string
	for _, use := range found.items {
		got = append(got, fmt.Sprintf("%s %s %s %v", use.Kind, use.Name, use.Field, use.Optional))
	}
	for _, a := range found.addresses {
		got = append(got, a.name+" "+a.field)
	}
	want := []string{
		"ServiceAccount web serviceAccountName false", "Secret pull imagePullSecrets false",
		"ConfigMap conf volumes[conf] false", // One place needs it.
		"PersistentVolumeClaim data volumes[data] false", "Secret tls volumes[tls] false", "Secret joined volumes[token] false",
		"Secret share volumes[share] false", "Secret flex volumes[flex] false", "Secret ceph volumes[ceph] false",
		"Secret first initContainers[wait].env[X] false", "Secret all containers[app].envFrom false", "ConfigMap more containers[app].env[CACHE_URL] false",
		"db containers[app].env[DB]", // The last of two.
		"cache containers[app].env",  // A name that looks random is not told.
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s", strings.Join(got, "\n"))
	}
	if len(found.ephemeral) != 1 {
		t.Errorf("%v", found.ephemeral)
	}
}

func TestATemplateIsReadUpToALimitAndCountsTheRest(t *testing.T) {
	o := workloadOf(t, `{}`)
	var env []any
	for i := range maxNamed + 7 {
		env = append(env, map[string]any{"name": fmt.Sprint("S", i), "valueFrom": map[string]any{"secretKeyRef": map[string]any{"name": fmt.Sprint("s", i)}}})
		env = append(env, map[string]any{"name": fmt.Sprint("A", i), "value": "a:1,b:1"})
	}
	o.body["spec"].(map[string]any)["template"].(map[string]any)["spec"] = map[string]any{"containers": []any{map[string]any{"name": "app", "env": env}}}
	found := templateOf(o)
	if len(found.items) != maxNamed || found.more != 7 || len(found.addresses) != maxAddresses || found.unlooked != 2*(maxNamed+7)-maxVariables+maxVariables-maxAddresses {
		t.Errorf("%d and %d objects, %d and %d addresses", len(found.items), found.more, len(found.addresses), found.unlooked)
	}
}

func TestACertificateCoversOneLabelOfAStar(t *testing.T) {
	for host, want := range map[string]bool{"shop.example.com": true, "SHOP.example.com": true, "a.example.org": true, "a.b.example.org": false, "example.org": false, "": false, "other": false} {
		if covers([]string{"shop.example.com", "*.example.org", "*.", ""}, host) != want {
			t.Errorf("%q: %v", host, !want)
		}
	}
}
