package resource

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// The parts of the node classes' CRDs that hold a script or a credential, or keep unknown members, as the CRDs of each cloud declare them, and a class of a cloud nobody listed.
const nodeClassSchemas = `{"openapi":"3.0.0","components":{"schemas":{
 "aws.EC2NodeClass":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.k8s.aws","kind":"EC2NodeClass","version":"v1"}],"properties":{
   "apiVersion":{"type":"string"},"kind":{"type":"string"},"metadata":{"allOf":[{"$ref":"#/components/schemas/ObjectMeta"}]},
   "spec":{"type":"object","properties":{"userData":{"type":"string","description":"UserData to be applied."},"amiFamily":{"type":"string"},
     "metadataOptions":{"type":"object","properties":{"httpTokens":{"type":"string"}}},
     "kubelet":{"type":"object","x-kubernetes-preserve-unknown-fields":true,"additionalProperties":{"x-kubernetes-preserve-unknown-fields":true}},
     "tags":{"type":"object","additionalProperties":{"type":"string"}}}},
   "status":{"type":"object","properties":{"amis":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"}}}}}}}},
 "gcp.GCENodeClass":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.k8s.gcp","kind":"GCENodeClass","version":"v1alpha1"}],"properties":{
   "spec":{"type":"object","properties":{"metadata":{"type":"object","additionalProperties":{"type":"string"},"x-kubernetes-validations":[{"rule":"true"}]},"serviceAccount":{"type":"string"}}}}},
 "acme.AcmeNodeClass":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.acme.example","kind":"AcmeNodeClass","version":"v1"}],"properties":{
   "spec":{"type":"object","properties":{"pools":{"type":"array","items":{"type":"object","properties":{"boot":{"type":"object","properties":{"Custom_Data":{"type":"string"},"startup-script":{"type":"string"},"script":{"type":"string"},"size":{"type":"integer"}}}}}},
     "extra":{"type":"object"}}}}},
 "open.OpenNodeClass":{"type":"object","x-kubernetes-preserve-unknown-fields":true,"x-kubernetes-group-version-kind":[{"group":"open.example","kind":"OpenNodeClass","version":"v1"}]},
 "acme.LaterNodeClass":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.acme.example","kind":"LaterNodeClass","version":"v1"}],"properties":{
   "metadata":{"allOf":[{"$ref":"#/components/schemas/ObjectMeta"}]},
   "spec":{"type":"object","properties":{"userDataBase64":{"type":"string"},"bootstrapArgs":{"type":"string"},"cloudInit":{"type":"string"},"ignitionConfig":{"type":"string"},"preInstallScripts":{"type":"array","items":{"type":"string"}},"AzureCustomData":{"type":"string"},
     "description":{"type":"string"},"subscriptionID":{"type":"string"}}}}},
 "azure.AKSNodeClass":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.azure.com","kind":"AKSNodeClass","version":"v1"}],"properties":{
   "metadata":{"allOf":[{"$ref":"#/components/schemas/ObjectMeta"}]},"spec":{"type":"object","properties":{"imageFamily":{"type":"string"}}}}},
 "acme.Widget":{"type":"object","x-kubernetes-group-version-kind":[{"group":"karpenter.acme.example","kind":"Widget","version":"v1"}],"properties":{"spec":{"type":"object","properties":{"userData":{"type":"string"}}}}},
 "ObjectMeta":{"type":"object","properties":{"name":{"type":"string"},"annotations":{"type":"object","additionalProperties":{"type":"string"}}}}
}}}`

func at(t *testing.T, doc map[string]any, path ...string) map[string]any {
	t.Helper()
	node := doc["components"].(map[string]any)["schemas"].(map[string]any)
	for _, step := range path {
		next, ok := node[step].(map[string]any)
		require.True(t, ok, "%v at %s", path, step)
		node = next
	}
	return node
}

func TestWhatANodeClassCanHoldOfACredentialIsMarkedSensitive(t *testing.T) {
	covered, err := coverNativeNodeClasses([]byte(nodeClassSchemas))
	require.NoError(t, err)
	var doc map[string]any
	require.NoError(t, json.Unmarshal(covered, &doc))
	sensitive := func(path ...string) bool { return at(t, doc, path...)["x-sensitive"] == true }

	assert.True(t, sensitive("aws.EC2NodeClass", "properties", "spec", "properties", "userData"))
	assert.True(t, sensitive("gcp.GCENodeClass", "properties", "spec", "properties", "metadata"))
	boot := []string{"acme.AcmeNodeClass", "properties", "spec", "properties", "pools", "items", "properties", "boot", "properties"}
	for _, field := range []string{"Custom_Data", "startup-script", "script"} {
		assert.True(t, sensitive(append(boot, field)...), field)
	}
	assert.False(t, sensitive(append(boot, "size")...))
	// A later release of any of them may name a script otherwise.
	later := []string{"acme.LaterNodeClass", "properties", "spec", "properties"}
	for _, field := range []string{"userDataBase64", "bootstrapArgs", "cloudInit", "ignitionConfig", "preInstallScripts", "AzureCustomData"} {
		assert.True(t, sensitive(append(later, field)...), field)
	}
	assert.False(t, sensitive(append(later, "description")...), "a description is no script")
	assert.False(t, sensitive(append(later, "subscriptionID")...), "a subscription is no script")
	// What keeps members nobody declared may hold any of them: it is covered whole, and is no longer open to the host.
	for _, path := range [][]string{{"aws.EC2NodeClass", "properties", "spec", "properties", "kubelet"}, {"acme.AcmeNodeClass", "properties", "spec", "properties", "extra"}} {
		assert.True(t, sensitive(path...), path)
		assert.NotContains(t, at(t, doc, path...), "x-kubernetes-preserve-unknown-fields")
		assert.NotContains(t, at(t, doc, path...), "additionalProperties")
	}
	// A class that keeps everything unknown is marked at its root: the host then lends no body of it.
	assert.True(t, sensitive("open.OpenNodeClass"))
	assert.Equal(t, true, at(t, doc, "open.OpenNodeClass")["x-kubernetes-preserve-unknown-fields"])
	// Nothing else: not what a class says of itself, its own name, or a kind that is no node class.
	for _, path := range [][]string{
		{"aws.EC2NodeClass", "properties", "metadata"}, {"aws.EC2NodeClass", "properties", "spec", "properties", "metadataOptions"}, {"aws.EC2NodeClass", "properties", "spec", "properties", "tags"},
		{"aws.EC2NodeClass", "properties", "status", "properties", "amis"}, {"gcp.GCENodeClass", "properties", "spec", "properties", "serviceAccount"}, {"acme.Widget", "properties", "spec", "properties", "userData"},
		{"ObjectMeta", "properties", "annotations"},
	} {
		assert.False(t, sensitive(path...), path)
	}

	// A document with no node class is left as it came.
	plain := []byte(`{"components":{"schemas":{"a":{"type":"object"}}}}`)
	same, err := coverNativeNodeClasses(plain)
	require.NoError(t, err)
	assert.Equal(t, &plain[0], &same[0])
}

func TestNoColumnOfANodeClassShowsWhatMayHoldACredential(t *testing.T) {
	column := func(name, path string) any { return map[string]any{"name": name, "type": "string", "jsonPath": path} }
	text := map[string]any{"type": "string"}
	definition := map[string]any{"spec": map[string]any{"group": "karpenter.acme.example", "names": map[string]any{"kind": "AcmeNodeClass"}, "versions": []any{map[string]any{
		"name": "v1", "served": true, "storage": true,
		"additionalPrinterColumns": []any{column("Family", ".spec.family"), column("Data", ".spec.userData"), column("Startup", ".spec.metadata.startup-script"), column("Script", ".status.script"), column("Created", ".metadata.creationTimestamp")},
		"schema": map[string]any{"openAPIV3Schema": map[string]any{"type": "object", "properties": map[string]any{
			"spec":   map[string]any{"type": "object", "properties": map[string]any{"family": text, "userData": text, "metadata": map[string]any{"type": "object", "additionalProperties": text}}},
			"status": map[string]any{"type": "object", "properties": map[string]any{"script": text}},
		}}},
	}}}}

	hints := nativeDefinitionVersionHints("acmenodeclasses.karpenter.acme.example", definition).versions["v1"]

	require.NotNil(t, hints)
	var titles []string
	for _, column := range hints.Columns {
		titles = append(titles, column.Title)
	}
	assert.Equal(t, []string{"Family", "Created"}, titles)
	// The definition as the informer holds it is left as it was.
	assert.NotContains(t, definition["spec"].(map[string]any)["versions"].([]any)[0].(map[string]any)["schema"].(map[string]any)["openAPIV3Schema"].(map[string]any)["properties"].(map[string]any)["spec"].(map[string]any)["properties"].(map[string]any)["userData"], "x-sensitive")
}

func TestTheSchemaTheHostIsHandedForANodeClassIsMarked(t *testing.T) {
	client := nativeSchemaRESTClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(nodeClassSchemas))
	}))

	document, lease, err := fetchNativeSchema(context.Background(), client, schema.GroupVersion{Group: "karpenter.k8s.aws", Version: "v1"}, &nativeSchemaBudget{})

	require.NoError(t, err)
	defer lease.Release()
	var served map[string]any
	require.NoError(t, json.Unmarshal(document.Document, &served))
	assert.Equal(t, true, at(t, served, "aws.EC2NodeClass", "properties", "spec", "properties", "userData")["x-sensitive"])
}

// A class that declares no script still marks a place: the host cleans the copy `kubectl apply` keeps of the object, which may hold what the server dropped, only where something is marked.
func TestEveryNodeClassMarksTheCopyKubectlApplyKeeps(t *testing.T) {
	covered, err := coverNativeNodeClasses([]byte(nodeClassSchemas))
	require.NoError(t, err)
	var doc map[string]any
	require.NoError(t, json.Unmarshal(covered, &doc))

	for _, class := range []string{"azure.AKSNodeClass", "aws.EC2NodeClass", "acme.LaterNodeClass"} {
		applied := at(t, doc, class, "properties", "metadata", "properties", "annotations", "properties", "kubectl.kubernetes.io/last-applied-configuration")
		assert.Equal(t, true, applied["x-sensitive"], class)
		// What every object says of itself is still what the class says.
		assert.Contains(t, at(t, doc, class, "properties", "metadata"), "allOf", class)
	}
}
