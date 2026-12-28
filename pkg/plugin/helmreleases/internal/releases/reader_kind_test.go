package releases

import (
	"os"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
)

// The test cluster has a dedicated reader with list Secrets in payments only.
// Use only an explicitly supplied kubeconfig and subject, never the local default.
func TestNamespaceOnlyReader(t *testing.T) {
	path, user := os.Getenv("HELM_TEST_KUBECONFIG"), os.Getenv("HELM_TEST_READER")
	if path == "" || user == "" {
		t.Skip("requires an isolated cluster and a namespace-only reader")
	}
	cfg, err := clientcmd.BuildConfigFromFlags("", path)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Impersonate.UserName = user
	from, err := helmtest.Connect(cfg)
	if err != nil {
		t.Fatal(err)
	}
	reader := New(from, inSecrets)
	for _, scope := range []string{"", "warehouse"} {
		if rows, err := reader.List(t.Context(), Scope{Namespace: scope}); !apierrors.IsForbidden(err) || len(rows) != 0 {
			t.Fatalf("expected denied scope %q, got %d releases and %v", scope, len(rows), err)
		}
	}
	got, err := reader.Get(t.Context(), "payments", "checkout")
	if err != nil {
		t.Fatal(err)
	}
	if got.Namespace != "payments" || got.Name != "checkout" || got.Status != "deployed" || got.Revision != 2 || got.Chart != "checkout-service" || got.ChartVersion != "2.8.1" || got.AppVersion != "1.18.0" || got.Updated == "" {
		t.Fatalf("unexpected real release: %+v", got)
	}
}
