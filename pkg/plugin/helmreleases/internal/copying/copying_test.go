package copying

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"sigs.k8s.io/yaml"
)

func read(t *testing.T, text string) map[string]any {
	t.Helper()
	out := map[string]any{}
	if err := yaml.Unmarshal([]byte(text), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func told(values []Value) string {
	var out []string
	for _, v := range values {
		out = append(out, strings.TrimSpace(v.Told()+" "+v.Why))
	}
	slices.Sort(out)
	return strings.Join(out, ", ")
}

const chart = `
replicaCount: 1
image: {repository: nginx, tag: "", registry: "", pullPolicy: IfNotPresent, digest: ""}
fullnameOverride: ""
logLevel: info
log: {level: info, format: text}
db: {host: "", port: 5432, user: app, password: "", existingSecret: "", url: "", pin: 0}
ingress: {enabled: false, host: "", hostname: "", className: "", annotations: {}, hosts: [{host: chart-example.local, paths: []}]}
host: ""
persistence: {storageClass: "", size: 8Gi, existingClaim: "", accessModes: [ReadWriteOnce], accessMode: ""}
service: {type: ClusterIP, nodePort: 0, nodePorts: {http: 0}, loadBalancerIP: "", externalIPs: [], externalTrafficPolicy: "", annotations: {external-dns.alpha.kubernetes.io/hostname: ""}}
tls: {hosts: [], commonName: "", dnsNames: []}
httpRoute: {hostnames: [], parentRefs: []}
hostNetwork: false
hostPort: 0
storageClass: ""
global: {domain: ""}
resources: {}
extraEnv: []
env: [{name: LOG_LEVEL, value: info}, {name: AUTH, value: ""}]
config: ""
greeting: hello
banner: ""
args: ""
command: []
tolerations: []
podAnnotations: {}
scrapeInterval: ""
schedule: ""
serviceAccount: {create: true, annotations: {role: ""}}
redis: {auth: {enabled: false, password: ""}, replicas: 1}
passcode: ""
accessCode: 0
unlock: 0
bearer: 0
PINCode: 0
chatId: 0
orgId: 0
basicAuth: {value: 0, enabled: false}
maxConnections: 1
runAsUser: 1
pw: ""
auth: ""
license: ""
pin: 0
adminPinLength: 4
gcp: {projectId: 0}
secrets: {db: {value: "", count: 0, enabled: false}, admin: {login: ""}, resources: {}}
credentials: {postgres: {user: "", text: ""}}
vault: {secretId: "", tokenId: "", passwordFile: "", passwordPath: "", tokenType: ""}
users: [{name: admin, login: "", pw: ""}]
smtp: {user: "", from: ""}
`

// What goes over is proven, and nothing else is.
func TestWhatGoesOverAndWhatStays(t *testing.T) {
	secrets := []string{"hunter2hunter", "user=app-user-7\nmode=fast\nport=7432\nlevel=true", "1", "80", "true", "735512", "zebra", "warn", "limit=1.234567e+06"}
	for given, want := range map[string]struct{ copied, left string }{
		// 1. Yes and no, and what is empty.
		"ingress: {enabled: true}":        {"ingress.enabled", ""}, // `true` is in a Secret, and says nothing.
		"serviceAccount: {create: false}": {"serviceAccount.create", ""},
		"greeting: null":                  {"greeting", ""},
		"greeting: ''":                    {"greeting", ""},
		"env: []":                         {"env", ""},
		"persistence: {accessModes: []}":  {"persistence.accessModes", ""},
		// 2. Numbers and amounts.
		"replicaCount: 80":                          {"replicaCount", ""},
		"replicaCount: 1":                           {"", ""}, // The chart has it anyway.
		"db: {port: 5433}":                          {"db.port", ""},
		"db: {port: 7432}":                          {"", "db.port secret"}, // It stands in a Secret.
		"replicaCount: 735512":                      {"", "replicaCount secret"},
		"replicaCount: 7.35512e5":                   {"", "replicaCount secret"},
		"replicaCount: 4111111111111111":            {"", "replicaCount unknown"},
		"persistence: {size: 20Gi}":                 {"persistence.size", ""},
		"persistence: {size: 735512Mi}":             {"", "persistence.size secret"},
		"greeting: 20Gi":                            {"", "greeting unknown"},
		"greeting: '735512'":                        {"", "greeting unknown"},
		"service: {nodePort: 30080}":                {"", "service.nodePort place"},
		"gcp: {projectId: 123456}":                  {"", "gcp.projectId place"},
		"accessCode: 482913":                        {"", "accessCode unknown"},
		"unlock: 4711":                              {"", "unlock unknown"},
		"bearer: 482913":                            {"", "bearer unknown"},
		"PINCode: 482913":                           {"", "PINCode secret"},
		"chatId: 482913":                            {"", "chatId unknown"},
		"orgId: 1":                                  {"", "orgId unknown"},
		"basicAuth: {value: 482913, enabled: true}": {"basicAuth.enabled", "basicAuth.value secret"},
		"maxConnections: 100":                       {"maxConnections", ""},
		"maxConnections: 1234567":                   {"", "maxConnections secret"}, // A Secret has it as a template prints it.
		"runAsUser: 1001":                           {"runAsUser", ""},
		"resources: 5":                              {"", "resources unknown"},
		// 3. Texts at the names that everybody knows, in their form.
		"image: {repository: registry.example.org/team/web, tag: v1.2.3, pullPolicy: Always}":       {"image.pullPolicy, image.repository, image.tag", ""},
		"image: {tag: 1.25.3-debian-12-r0}":                                                         {"image.tag", ""},
		"image: {tag: hunter2}":                                                                     {"", "image.tag unknown"},
		"image: {tag: 9f8e7d6c5b4a39281706f5e4d3c2b1a0}":                                            {"", "image.tag unknown"},
		"image: {repository: something}":                                                            {"", "image.repository unknown"},
		"image: {repository: registry.example.org/zebra}":                                           {"", "image.repository secret"},
		"image: {repository: 'https://git.example.org/web'}":                                        {"", "image.repository unknown"},
		"image: {repository: 'ann:pw@registry.example.org/web'}":                                    {"", "image.repository unknown"},
		"image: {registry: registry.example.org}":                                                   {"image.registry", ""},
		"image: {pullPolicy: hunter3}":                                                              {"", "image.pullPolicy unknown"},
		"service: {type: LoadBalancer, externalTrafficPolicy: Local}":                               {"service.externalTrafficPolicy, service.type", ""},
		"service: {type: Mine}":                                                                     {"", "service.type unknown"},
		"ingress: {className: nginx-internal}":                                                      {"ingress.className", ""},
		"ingress: {className: 'nginx internal'}":                                                    {"", "ingress.className unknown"},
		"ingress: {host: shop.example.com}":                                                         {"", "ingress.host address"},
		"ingress: {hostname: '*.example.com'}":                                                      {"", "ingress.hostname address"},
		"ingress: {host: shop}":                                                                     {"", "ingress.host address"},
		"ingress: {host: ''}":                                                                       {"", ""},
		"tls: {hosts: [a.example.com], commonName: a.example.com, dnsNames: [a]}":                   {"", "tls.commonName address, tls.dnsNames address, tls.hosts address"},
		"httpRoute: {hostnames: [a.example.com], parentRefs: [{name: a}]}":                          {"", "httpRoute.hostnames address, httpRoute.parentRefs unknown"},
		"service: {annotations: {external-dns.alpha.kubernetes.io/hostname: a.example.com}}":        {"", "service.annotations.external-dns.alpha.kubernetes.io/hostname address"},
		"service: {loadBalancerIP: 1.2.3.4, externalIPs: [1.2.3.4]}":                                {"", "service.externalIPs address, service.loadBalancerIP address"},
		"service: {nodePorts: {http: 30080, mine: 30081}}":                                          {"", "service.nodePorts place, service.nodePorts.http place"},
		"global: {domain: example.com}":                                                             {"", "global.domain address"},
		"hostNetwork: true":                                                                         {"", "hostNetwork place"},
		"hostPort: 8080":                                                                            {"", "hostPort place"},
		"storageClass: gp3":                                                                         {"", "storageClass place"},
		"host: db.example.com":                                                                      {"", "host address"},
		"db: {host: db.example.com}":                                                                {"", "db.host address"},
		"persistence: {storageClass: gp3, accessMode: ReadWriteMany, accessModes: [ReadWriteMany]}": {"persistence.accessMode, persistence.accessModes", "persistence.storageClass place"},
		"persistence: {accessModes: [Else]}":                                                        {"", "persistence.accessModes unknown"},
		"logLevel: debug":                                                                           {"logLevel", ""},
		"logLevel: warn":                                                                            {"", "logLevel secret"},
		"logLevel: debug2":                                                                          {"", "logLevel unknown"},
		"log: {level: debug, format: json}":                                                         {"log.format, log.level", ""},
		"scrapeInterval: 30s":                                                                       {"scrapeInterval", ""},
		"schedule: '*/5 2 * * 1-5'":                                                                 {"schedule", ""},
		"schedule: 'every day'":                                                                     {"", "schedule unknown"},
		// Everything else.
		"greeting: good day":                           {"", "greeting unknown"},
		"fullnameOverride: web":                        {"", "fullnameOverride unknown"},
		"db: {user: ann}":                              {"", "db.user unknown"},
		"db: {existingSecret: db-login}":               {"", "db.existingSecret secret"},
		"persistence: {existingClaim: data}":           {"", "persistence.existingClaim place"},
		"config: \"a: 1\\nb: 2\"":                      {"", "config unknown"},
		"command: [web, --fast]":                       {"", "command unknown"},
		"tolerations: [{key: a}]":                      {"", "tolerations unknown"},
		"podAnnotations: {team: x}":                    {"", "podAnnotations unknown"},
		"extraEnv: [{name: A, value: b}]":              {"", "extraEnv unknown"},
		"env: [{name: LOG_LEVEL, value: debug}]":       {"", "env unknown"},
		"ingress: {hosts: [{host: shop.example.com}]}": {"", "ingress.hosts address"},
		"redis: {auth: {password: abc}, replicas: 3}":  {"redis.replicas", "redis.auth.password secret"},
		"redis: {auth: {enabled: true}}":               {"redis.auth.enabled", ""},
		// Whatever stands at the name of a secret, or anywhere below one.
		"db: {password: hunter2}": {"", "db.password secret"},
		"db: {password: 1234}":    {"", "db.password secret"},
		"db: {password: ''}":      {"", ""},
		"db: {pin: 1234}":         {"", "db.pin secret"},
		"adminPinLength: 6":       {"", "adminPinLength secret"},
		"secrets: {db: {value: zebra77, count: 7, enabled: true}}": {"", "secrets.db.count secret, secrets.db.enabled secret, secrets.db.value secret"},
		"secrets: {resources: {limits: {cpu: 77}}}":                {"", "secrets.resources.limits.cpu secret"},
		"credentials: {postgres: {mine: x}}":                       {"", "credentials.postgres secret"},
		// What was found by somebody who tried to get a secret through.
		"greeting: '--requirepass hunter2hunter'":                   {"", "greeting unknown"},
		"args: 'user=app hunter2hunter'":                            {"", "args unknown"},
		"greeting: 'Bearer 9f8e7d6c5b4a39281706f5e4d3c2b1a0'":       {"", "greeting unknown"},
		"greeting: 'Authorization: Basic YWRtaW46aHVudGVyMnh5eg=='": {"", "greeting unknown"},
		"greeting: '123456789:AAFq9ZbT7xLmW2kVpR4sYcN1dHeJ0uGi'":    {"", "greeting unknown"},
		"greeting: 'postgres://ann:p/w@db/x'":                       {"", "greeting unknown"},
		"greeting: 'postgres://ann:p@w@db/x'":                       {"", "greeting unknown"},
		"greeting: aHVudGVyMg==":                                    {"", "greeting unknown"},
		"greeting: 'x9$Kq!72mZ@pL0%vB3'":                            {"", "greeting unknown"},
		"auth: 'admin:zebra77'":                                     {"", "auth secret"},
		"auth: 123456":                                              {"", "auth secret"},
		"passcode: zebra77":                                         {"", "passcode secret"},
		"pw: zebra77":                                               {"", "pw secret"},
		"pin: 123456":                                               {"", "pin secret"},
		"license: ABCD-1234-EFGH-5678":                              {"", "license secret"},
		"secrets: {admin: {login: zebra77}}":                        {"", "secrets.admin.login secret"},
		"credentials: {postgres: {text: zebra77}}":                  {"", "credentials.postgres.text secret"},
		"vault: {secretId: zebra77, tokenId: zebra77}":              {"", "vault.secretId secret, vault.tokenId secret"},
		"vault: {passwordFile: zebra77, passwordPath: /run/x}":      {"", "vault.passwordFile secret, vault.passwordPath secret"},
		"env: [{name: LOG_LEVEL, value: 'x hunter2hunter'}]":        {"", "env unknown"},
		"env: [{name: AUTH, value: 'admin:zebra77'}]":               {"", "env unknown"},
		"users: [{name: admin, pw: zebra77}]":                       {"", "users unknown"},
	} {
		got := Sort(recorded(t, given), read(t, chart), secrets)
		if told(got.Copied) != want.copied || told(got.Left) != want.left || got.Unnamed != 0 {
			t.Errorf("%s\ncopied %q, left %q, %d unnamed", given, told(got.Copied), told(got.Left), got.Unnamed)
		}
		if (len(got.Copied) == 0) != (len(got.Values) == 0) {
			t.Errorf("%s: copies %v", given, got.Values)
		}
	}
}

// Nobody has to know a form of a secret for this: a name that is on no list has nothing that goes over but a number and a switch.
func TestATextAtAnInventedNameStays(t *testing.T) {
	for _, name := range []string{"frobnicate", "note", "url", "endpoint", "user", "data", "description", "extra", "id", "value", "sentry"} {
		for _, text := range []string{"frobbed", "zebra77", "a.b.c", "info", "Always", "nginx/web:1.0", "ReadWriteOnce", "123456", "a", " ", "\t", "true", "1e5", "0x1f", "10.0.0.7", "10Gi", "250m", "30s", "*/5 * * * *", strings.Repeat("a", 4000)} {
			for _, given := range []any{text, []any{text}, map[string]any{"made": text}, json.Number("482913"), json.Number("4711")} {
				got := Sort(map[string]any{"group": map[string]any{name: given}}, map[string]any{"group": map[string]any{name: ""}}, nil)
				if len(got.Copied) != 0 || len(got.Values) != 0 || len(got.Left) != 1 {
					t.Errorf("%s %q: %+v", name, given, got)
				}
			}
		}
	}
}

// recorded reads values as a record of Helm has them: numbers keep their digits.
func recorded(t *testing.T, text string) map[string]any {
	t.Helper()
	body, err := yaml.YAMLToJSON([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

// A person can have made up a name, and it can say who a customer is.
func TestANameThatTheChartDoesNotStateIsNotTold(t *testing.T) {
	got := Sort(read(t, "canary: {a: 1, b: 2}\ningress: {annotations: {canary: x, canary2: y}}\nextraEnv: [{name: canary}]\nreplicaCount: 2"), read(t, chart), nil)
	body, _ := json.Marshal(got)
	if strings.Contains(string(body), "canary") || got.Unnamed != 1 || told(got.Left) != "extraEnv unknown, ingress.annotations unknown" || fmt.Sprint(got.Values) != "map[replicaCount:2]" {
		t.Errorf("%s", body)
	}
	for _, v := range got.Left {
		if v.Told() == "ingress.annotations" && v.Entries != 2 {
			t.Errorf("%+v", v)
		}
	}
}

// A person decides about a place, so it is told as far as the chart has names for it, with how much stays there.
func TestAPlaceIsToldAsFarAsTheChartNamesIt(t *testing.T) {
	const states = "ingress: {enabled: false, hosts: [], tls: [], annotations: {}}\nextraEnv: []\nlabels: {}\nnote: a"
	got := Sort(read(t, "ingress: {host: canary, hosts: [{host: canary, paths: [canary, canary]}], tls: [{secretName: canary}, {secretName: canary}], annotations: {canary: {canary: 1, canary2: 2}}}\nextraEnv: [{name: canary}, {name: canary}]\nnote: canary\ncanary: {a: 1, b: 2}\ncanary2: 1"), read(t, states), nil)
	var left []string
	for _, v := range got.Left {
		left = append(left, fmt.Sprint(v.Told(), " ", v.Entries))
	}
	slices.Sort(left)
	if want := []string{"extraEnv 2", "ingress 1", "ingress.annotations 1", "ingress.hosts 1", "ingress.tls 2", "note 0"}; !slices.Equal(left, want) || got.Unnamed != 2 {
		t.Errorf("%q, %d at the top", left, got.Unnamed)
	}
	if body, _ := json.Marshal(got); strings.Contains(string(body), "canary") {
		t.Errorf("%s", body)
	}
}

// The names in the values of 14 public charts. A ! marks a place that is meant for a secret, by the judgement of a person who read
// them. None of these has anything that goes over but a text in the form of its setting, and there is no such place among them.
func TestNoPlaceForASecretInPublicChartsGoesOver(t *testing.T) {
	body, err := os.ReadFile("testdata/names.txt")
	if err != nil {
		t.Fatal(err)
	}
	secrets := 0
	for line := range strings.Lines(string(body)) {
		name, secret := strings.CutPrefix(strings.TrimSpace(line), "!")
		if !secret {
			continue
		}
		secrets++
		path := strings.Split(name, ".")
		for _, value := range []string{"zebra77", "a/b", "1.2.3", "db.example.com", "info", "30s", "10Gi"} {
			if (&sorter{}).harmless(path, value) == "" {
				t.Errorf("%s goes over with %q", name, value)
			}
		}
	}
	if secrets != 70 {
		t.Errorf("%d places", secrets)
	}
}

// Most charts leave the resources empty, and what stands in them is Kubernetes' own.
func TestResourcesGoOverOnlyInTheShapeOfKubernetes(t *testing.T) {
	const all = "resources.limits.cpu, resources.limits.memory, resources.requests.cpu, resources.requests.ephemeral-storage, resources.requests.hugepages-2Mi"
	from := []string{"pin=90210"}
	for given, want := range map[string]struct {
		copied, left string
		entries      int
	}{
		"{limits: {cpu: 1.5, memory: 1Gi}, requests: {cpu: 100m, ephemeral-storage: 2e9, hugepages-2Mi: 4Mi}}": {copied: all},
		// A secret in a free entry, at each depth.
		"{limits: {cpu: 1, canary: canary}}":           {"resources.limits.cpu", "resources.limits unknown", 1},
		"{limits: {cpu: 1}, canary: canary}":           {"resources.limits.cpu", "resources unknown", 1},
		"{canary: {cpu: 1}}":                           {"", "resources unknown", 1},
		"{limits: {cpu: {canary: canary}}}":            {"", "resources.limits unknown", 1},
		"{limits: canary}":                             {"", "resources unknown", 1},
		"{limits: {hugepages-canary: 1Gi}}":            {"", "resources.limits unknown", 1},
		"{limits: {nvidia.com/gpu: 1}}":                {"", "resources.limits unknown", 1},
		"{claims: [{name: canary}], limits: {cpu: 1}}": {"resources.limits.cpu", "resources unknown", 1},
		// A secret in the value of a known name.
		"{limits: {cpu: canary}}":                {"", "resources.limits unknown", 1},
		"{limits: {memory: '1Gi canary'}}":       {"", "resources.limits unknown", 1},
		"{limits: {memory: \"1Gi\\ncanary\"}}":   {"", "resources.limits unknown", 1},
		"{limits: {memory: '4111111111111111'}}": {"", "resources.limits unknown", 1},       // Digits alone can be a secret too.
		"{limits: {memory: 90210}}":              {"", "resources.limits.memory secret", 0}, // The release has it in a Secret.
		"{limits: {memory: '090210'}}":           {"", "resources.limits.memory secret", 0},
		"{limits: {memory: 90210Mi}}":            {"", "resources.limits.memory secret", 0},
		"{limits: {memory: '+1Gi'}}":             {"", "resources.limits unknown", 1},
		"{limits: {cpu: -1}}":                    {"", "resources.limits unknown", 1},
		"{limits: {cpu: true}}":                  {"", "resources.limits unknown", 1},
	} {
		got := Sort(recorded(t, "resources: "+given), read(t, chart), from)
		if told(got.Copied) != want.copied || told(got.Left) != want.left || len(got.Left) != 0 && got.Left[0].Entries != want.entries {
			t.Errorf("%s\ncopied %q, left %q", given, told(got.Copied), told(got.Left))
		}
		if out, _ := json.Marshal(got); strings.Contains(string(out), "canary") {
			t.Errorf("%s: %s", given, out)
		}
	}
	// A chart without the name states nothing of it.
	if got := Sort(read(t, "resources: {limits: {memory: 1Gi}}"), read(t, "a: 1"), from); len(got.Copied) != 0 || got.Unnamed != 1 {
		t.Errorf("%+v", got)
	}
}

func TestANumberGoesOverOnlyWhereSomethingIsCounted(t *testing.T) {
	for name, want := range map[string]bool{
		"replicaCount": true, "replicacount": true, "replicas": true, "containerPort": true, "port2": true, "http_port": true, "timeoutSeconds": true, "maxUnavailable": true, "maxConns": true, "minReplicas": true,
		"runAsUser": true, "fsGroup": true, "backoffFactor": true, "terminationGracePeriodSeconds": true, "maxAge": true, "delay-ms": true,
		"twoFactor": false, "secondFactor": false, "passport": false, "sms": false, "message": false, "stage": false, "numericCode": false, "minioUser": false, "maxmind": false, "support": false, "params": false,
		"maxCode": false, "accessCodeLength": false, "chatIdCount": false, "loginPort": false, "maxThing": false, "minUser": false, "totalId": false, "max": false, "accessCode": false, "unlock": false, "chatId": false, "42": false, "": false,
	} {
		if isCount(name) != want {
			t.Errorf("%q: %v", name, !want)
		}
	}
}
