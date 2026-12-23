package logs

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/signals"
	siglogs "github.com/omniviewdev/plugin-sdk/pkg/signals/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/utils/timeutil"
	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
)

// subjectOf is the subject of signals of a resource of the namespace "ns".
func subjectOf(resource, name, uid string) signals.QuerySubject {
	ref := &resourcev2.ResourceReference{Address: resourcev2.ResourceAddress{
		Provider: "kubernetes", Authority: "a", Type: resource, ID: name,
		Scope: []resourcev2.ScopeEntry{{Dimension: "namespace", Value: "ns"}},
	}}
	if uid != "" {
		ref.Incarnation = &uid
	}
	return signals.QuerySubject{PluginID: "kubernetes", Subject: resourcev2.Subject{
		Route: resourcev2.AccessRoute{Connection: "selected"}, Reference: ref,
	}}
}

func lenderOf(api *fakeAPI) lender {
	return func(ctx context.Context, _ resourcev2.AccessRoute, use func(context.Context, kubernetes.Interface) error) error {
		return use(ctx, api.kube)
	}
}

func signalsSources(t *testing.T, api *fakeAPI, resource, name, uid string) ([]siglogs.LogSource, error) {
	t.Helper()
	options := signalsOptions(lenderOf(api), timeutil.RealClock{}, replayCountBound)
	result, err := options.Resources[resource].Resolve(t.Context(), siglogs.ResolveRequest{Origin: subjectOf(resource, name, uid)})
	if err != nil {
		return nil, err
	}
	return result.Sources, nil
}

func webObjects(t *testing.T) *fakeAPI {
	t.Helper()
	api := newFakeAPI(t, testDeployment("web", webLabels))
	api.setReplicaSets(testReplicaSet("web-a", controlledBy("Deployment", "web"), labeledSet(webLabels)))
	api.setPods(webPod("web-a-1"))
	return api
}

func TestSourcesCarryNamespaceAndWorkload(t *testing.T) {
	sources, err := signalsSources(t, webObjects(t), resourceDeployments, "web", "")
	require.NoError(t, err)
	require.Len(t, sources, 1)
	assert.Equal(t, map[string]string{
		"pod": "web-a-1", "container": "app", "node": "node-1", "namespace": "ns", "workload": "web",
	}, sources[0].Labels)

	sources, err = signalsSources(t, webObjects(t), resourcePods, "web-a-1", "")
	require.NoError(t, err)
	require.Len(t, sources, 1)
	assert.Equal(t, "ns", sources[0].Labels["namespace"])
	assert.NotContains(t, sources[0].Labels, "workload")
}

func TestBothContractsGiveTheSameSources(t *testing.T) {
	for _, resource := range []struct{ key, name string }{{resourceDeployments, "web"}, {resourcePods, "web-a-1"}} {
		api := webObjects(t)
		resolvers := sourceResolvers{lend: lenderOf(api), clock: timeutil.RealClock{}}
		old, err := resolvers.resolver(resource.key)(contextOf(t.Context()),
			logsv2.ResolveRequest{Origin: origin(resource.key, resource.name)})
		require.NoError(t, err)
		sources, err := signalsSources(t, api, resource.key, resource.name, "")
		require.NoError(t, err)
		for i := range sources {
			delete(sources[i].Labels, dimNamespace)
			delete(sources[i].Labels, dimWorkload)
		}
		assert.Equal(t, core(old.Sources), sources, resource.key)
	}
}

func TestAnotherIncarnationIsRefused(t *testing.T) {
	for _, c := range []struct{ resource, name, uid, other string }{
		{resourceDeployments, "web", string(uidOf("Deployment", "web")), "old"},
		{resourcePods, "web-a-1", "uid-web-a-1", "old"},
	} {
		sources, err := signalsSources(t, webObjects(t), c.resource, c.name, c.uid)
		require.NoError(t, err)
		assert.NotEmpty(t, sources, c.resource)
		_, err = signalsSources(t, webObjects(t), c.resource, c.name, c.other)
		assert.Equal(t, signals.FailNotFound, signals.ProviderErrorKindOf(err), c.resource)
	}
}

// A Pod that was named with its UID is that object: one made again under its name is not read.
func TestAPodMadeAgainIsNotReadForTheOneNamed(t *testing.T) {
	c := newCatalog(resourcePods, "web-1", "uid-web-1")
	require.Len(t, c.podChanged("ADDED", testPod("web-1")), 1)
	again := testPod("web-1")
	again.UID = "another"
	assert.Equal(t, []string{"removed ns/web-1/app"}, said(c.podChanged("MODIFIED", again)))
}
