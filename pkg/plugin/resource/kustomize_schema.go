package resource

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"sync"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
)

// kindSchemas reads the schemas of the kinds that one comparison asks about, each API version once. They are kept for as long as the
// comparison takes.
type kindSchemas struct {
	mu   sync.Mutex
	read map[schema.GroupVersion]*versionSchemas
}

type versionSchemas struct {
	once  sync.Once
	err   error
	roots map[schema.GroupVersionKind]string

	mu         sync.Mutex // Of what is decoded, which a walk does when it comes there.
	components map[string]json.RawMessage
	decoded    map[string]map[string]any
}

// Schema reads the OpenAPI of the cluster.
func (c kustomizeCluster) Schema(ctx context.Context, apiVersion, kind string) (kustomize.KindSchema, error) {
	gv, err := schema.ParseGroupVersion(apiVersion)
	if err != nil {
		return nil, err
	}
	c.schemas.mu.Lock()
	version := c.schemas.read[gv]
	if version == nil {
		version = &versionSchemas{decoded: map[string]map[string]any{}}
		c.schemas.read[gv] = version
	}
	c.schemas.mu.Unlock()
	version.once.Do(func() { version.err = version.fetch(ctx, c, gv) })
	if version.err != nil {
		return nil, version.err
	}
	root := version.roots[gv.WithKind(kind)]
	if root == "" {
		return nil, resourcev2.NewError("NOT_FOUND", "The cluster has no schema of this kind.")
	}
	return kindSchema{version, map[string]any{"$ref": root}}, nil
}

type kindSchema struct {
	of   *versionSchemas
	root map[string]any
}

func (k kindSchema) Lacks(path []string) bool { return k.of.lacks(k.root, path, 0) }

// Fills looks for the default on the place itself. A server writes it as it is there.
func (k kindSchema) Fills(path []string, value any) bool {
	at, steps := []map[string]any{k.root}, 0
	for _, name := range path {
		var next []map[string]any
		for _, one := range at {
			declared, _ := k.of.member(one, name, &steps)
			next = append(next, declared...)
		}
		at = next
	}
	body, err := json.Marshal(value)
	var plain any
	if err != nil || json.Unmarshal(body, &plain) != nil {
		return false
	}
	return slices.ContainsFunc(at, func(one map[string]any) bool {
		standard, ok := one["default"]
		return ok && standard != nil && reflect.DeepEqual(standard, plain)
	})
}

func (v *versionSchemas) fetch(ctx context.Context, c kustomizeCluster, gv schema.GroupVersion) error {
	if c.client.DiscoveryClient == nil {
		return resourcev2.NewError("UNAVAILABLE", "Native schema client is unavailable")
	}
	document, lease, err := fetchNativeSchema(ctx, c.client.DiscoveryClient.RESTClient(), gv, &c.provider.schemaBudget)
	if err != nil {
		return err
	}
	defer lease.Release()
	var parsed struct {
		Components struct {
			Schemas map[string]json.RawMessage `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(document.Document, &parsed); err != nil {
		return err
	}
	v.roots, v.components = document.roots, parsed.Components.Schemas
	return nil
}

func (v *versionSchemas) component(ref string) map[string]any {
	name := strings.NewReplacer("~1", "/", "~0", "~").Replace(strings.TrimPrefix(ref, "#/components/schemas/"))
	v.mu.Lock()
	defer v.mu.Unlock()
	found, known := v.decoded[name]
	if !known {
		_ = json.Unmarshal(v.components[name], &found) // One that cannot be read says nothing of its fields.
		v.decoded[name] = found
	}
	return found
}

// A path goes through a few references for each of its names. One that is longer than this goes in a circle.
const maxSchemaSteps = 512

// lacks says that the schema declares the place above the end of a path, and no such name in it. Whatever leaves a name free, or is not
// understood here, is no such word.
func (v *versionSchemas) lacks(at map[string]any, path []string, steps int) bool {
	declared, free := v.member(at, path[0], &steps)
	switch {
	case steps > maxSchemaSteps || free:
		return false
	case len(declared) == 0:
		return true
	case len(path) == 1:
		return false
	}
	for _, next := range declared {
		if !v.lacks(next, path[1:], steps) {
			return false
		}
	}
	return true
}

// member answers the schemas of a name in all that apply to a place, and whether one of them takes any name or says nothing of names.
func (v *versionSchemas) member(at map[string]any, name string, steps *int) (declared []map[string]any, free bool) {
	if *steps++; *steps > maxSchemaSteps {
		return nil, true
	}
	if ref, ok := at["$ref"].(string); ok {
		return v.member(v.component(ref), name, steps)
	}
	if at["x-kubernetes-preserve-unknown-fields"] == true || at["x-kubernetes-int-or-string"] == true || at["anyOf"] != nil || at["oneOf"] != nil {
		return nil, true
	}
	if name == "[]" {
		if items, ok := at["items"].(map[string]any); ok {
			return []map[string]any{items}, false
		}
	} else {
		if values, ok := at["additionalProperties"].(map[string]any); ok {
			return []map[string]any{values}, false
		}
		if at["additionalProperties"] == true {
			return nil, true
		}
		if properties, ok := at["properties"].(map[string]any); ok {
			if found, ok := properties[name].(map[string]any); ok {
				return []map[string]any{found}, false
			}
			return nil, false
		}
	}
	all, _ := at["allOf"].([]any)
	if len(all) == 0 {
		return nil, true // It has no word about what is inside.
	}
	for _, one := range all {
		inner, _ := one.(map[string]any)
		found, open := v.member(inner, name, steps)
		if open {
			return nil, true
		}
		declared = append(declared, found...)
	}
	return declared, false
}
