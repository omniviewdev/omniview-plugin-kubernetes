// Package helmtest is what Helm stores, for tests of the module against the server of package kubetest.
package helmtest

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"strconv"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// Connection is the plain one of package kubetest, and knows no facts of a release.
type Connection struct {
	*kubetest.Connection
	access host.Access
	// Origins says where the chart of a revision came from. It can be missing.
	Origins func(revision int, uid string) host.Home
	// Leases holds the connection for a read, where a test closes it. Without it nobody does.
	Leases func(ctx context.Context, work func(context.Context) error) error
	// Charts is a source of charts.
	Charts func(host.ChartRef) (host.Package, error)
}

var _ host.Connection = (*Connection)(nil)

func Connect(config *rest.Config) (*Connection, error) {
	c, err := kubetest.Connect(config)
	if err != nil {
		return nil, err
	}
	client, err := rest.HTTPClientFor(config)
	return &Connection{Connection: c, access: host.Access{Config: config, Client: client}}, err
}

func (*Connection) Keep([]byte, []manifests.Entry) any { return nil }

func (*Connection) Derive(any, resource.ResourceReference) *resource.DerivedFacts { return nil }
func (*Connection) Look(icon string, sources []string) (string, []string)         { return icon, sources }

// Chart asks Charts. What fetches charts is tested where it is.
func (c *Connection) Chart(_ context.Context, ref host.ChartRef) (host.Package, error) {
	if c.Charts != nil {
		return c.Charts(ref)
	}
	return host.Package{}, resource.NewError("NOT_FOUND", "This test has no charts.")
}

// Release is a stored revision. Extra members, such as manifest or config, go into its record.
func Release(namespace, name string, revision int, status string, extra map[string]any) v1.Secret {
	record := map[string]any{
		"name": name, "namespace": namespace, "version": revision, "info": map[string]any{"status": status},
		"chart": map[string]any{"metadata": map[string]any{"name": "example", "version": "1.0.0"}},
	}
	maps.Copy(record, extra)
	body, err := json.Marshal(record)
	if err != nil {
		panic(err)
	}
	return v1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: fmt.Sprintf("sh.helm.release.v1.%s.v%d", name, revision), Namespace: namespace,
			Labels: map[string]string{"name": name, "version": strconv.Itoa(revision), "owner": "helm", "status": status},
		},
		Type: "helm.sh/release.v1",
		Data: map[string][]byte{"release": []byte(base64.StdEncoding.EncodeToString(body))},
	}
}

// KeepSource keeps nothing.
func (c *Connection) KeepSource(string, string, string, string) (string, error) { return "", nil }

// Home knows no source.
func (c *Connection) Home(host.ChartRef, string) host.Home { return host.Home{} }

// TookFrom keeps nothing.
func (c *Connection) TookFrom(int, string, host.Home) {}

// Origin answers what a test says.
func (c *Connection) Origin(revision int, uid string) host.Home {
	if c.Origins == nil {
		return host.Home{}
	}
	return c.Origins(revision, uid)
}

func (c *Connection) Lease(ctx context.Context, work func(context.Context) error) error {
	if c.Leases != nil {
		return c.Leases(ctx, work)
	}
	return work(ctx)
}

// Operate gives the login of the test server. Nobody closes the connection of a test.
func (c *Connection) Operate(ctx context.Context, work func(context.Context, host.Access)) error {
	work(context.WithoutCancel(ctx), c.access)
	return nil
}
