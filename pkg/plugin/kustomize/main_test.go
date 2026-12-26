package kustomize

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"sigs.k8s.io/kustomize/kyaml/openapi"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// The processes of the tests run from this binary.
func TestMain(m *testing.M) {
	if Worker() || unchecked.Main(uncheckedWork) {
		return
	}
	runConfined = withoutProcess
	os.Exit(m.Run())
}

type insider struct {
	ctx     context.Context
	answers func(context.Context, []byte) ([]byte, error)
}

func (p insider) Note([]byte) {}

func (p insider) Ask(question []byte) []byte {
	out, err := p.answers(p.ctx, question)
	if err != nil {
		panic(err)
	}
	return out
}

// withoutProcess does the work of the process in this one, which is faster.
func withoutProcess(ctx context.Context, _ confined.Limits, input []byte, answers func(context.Context, []byte) ([]byte, error)) ([]byte, error) {
	one.Lock()
	defer one.Unlock()
	openapi.ResetOpenAPI() // A process has no other render before it.
	return does(insider{ctx, answers}, input), nil
}

var one sync.Mutex

func inProcess(t *testing.T) {
	runConfined = renders.Run
	t.Cleanup(func() { runConfined = withoutProcess })
}

// folderOf writes the files into a new folder.
func folderOf(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		at := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(at, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// do answers a task, and the text of the answer.
func do(t *testing.T, dir string, asked request) (made, string) {
	t.Helper()
	native, err := run(t.Context(), dir, asked)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(native)
	if err != nil {
		t.Fatal(err)
	}
	var out made
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	return out, string(body)
}

const deployment = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 1
  selector:
    matchLabels: {app: web}
  template:
    metadata:
      labels: {app: web}
    spec:
      containers:
      - name: web
        image: nginx:1.27
        envFrom:
        - secretRef: {name: login}
`

const service = `apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector: {app: web}
  ports:
  - port: 80
`

// shop is a base with a Secret, a component, and an overlay on top of another one.
func shop() map[string]string {
	return map[string]string{
		"base/kustomization.yaml": "resources: [deployment.yaml, service.yaml]\nsecretGenerator:\n- name: login\n  literals: [password=canary-literal]\n  files: [token=token.txt]\n  envs: [login.env]\n",
		"base/deployment.yaml":    deployment, "base/service.yaml": service, "base/token.txt": "canary-file", "base/login.env": "KEY=canary-env\n",
		"parts/tls/kustomization.yaml":           "apiVersion: kustomize.config.k8s.io/v1alpha1\nkind: Component\npatches:\n- patch: |\n    - {op: replace, path: /spec/ports/0/port, value: 443}\n  target: {kind: Service}\n",
		"overlays/staging/kustomization.yaml":    "resources: [../../base]\nnamespace: staging\n",
		"overlays/production/kustomization.yaml": "resources: [../../base, ingress.yaml]\ncomponents: [../../parts/tls]\nnamespace: production\nnamePrefix: big-\nreplicas:\n- {name: web, count: 5}\n",
		"overlays/production/ingress.yaml":       "apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata: {name: web}\nspec: {ingressClassName: nginx}\n",
		"overlays/eu/kustomization.yaml":         "resources: [../production]\nnameSuffix: -eu\n",
	}
}
