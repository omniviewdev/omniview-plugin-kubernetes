// Package kustomize reads folders with kustomizations that a person added: which there are and which uses which, what
// one renders, what each entry of it changes, and how two differ. It asks no cluster, writes nothing and knows no other
// module.
//
// A folder can come from anybody. It is read below its root alone, and rendered in a process of its own that opens no
// file and no connection and starts no program. Secret data does not leave that process, and no path or name of a file
// goes to a log.
package kustomize

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// FoldersSetting is the setting with the folders that the person added.
const FoldersSetting = "kustomize_folders"

const (
	foldersAction = "kustomize.folders"
	readAction    = "kustomize.read"
	stepsAction   = "kustomize.steps"
	resultAction  = "kustomize.result"
	objectAction  = "kustomize.object"
	compareAction = "kustomize.compare"
)

// IsAction says that this package answers an action of the plugin.
func IsAction(id string) bool { return strings.HasPrefix(id, "kustomize.") }

// PluginActions are the actions of the module. They need no connection. folders answers the paths that the person added.
func PluginActions(folders func(context.Context) []string) *resource.PluginActionRegistration {
	return &resource.PluginActionRegistration{Actions: descriptors(), Action: func(ctx context.Context, req resource.ActionRequest) (resource.Value, error) {
		out, err := act(ctx, folders(ctx), req)
		if err != nil {
			return resource.Value{}, err
		}
		return resource.ValueFromNative(out)
	}}
}

func act(ctx context.Context, added []string, req resource.ActionRequest) (map[string]any, error) {
	text := func(name string) string { return req.Input.Map[name].String }
	places := placesOf(added)
	if req.Action == foldersAction {
		return map[string]any{"folders": listed(ctx, places)}, nil
	}
	tasks := map[string]string{readAction: doScan, stepsAction: doSteps, resultAction: doResult, objectAction: doObject, compareAction: doCompare}
	do, known := tasks[req.Action]
	if !known {
		return nil, resource.NewError("UNSUPPORTED", "Kustomize has no such action.")
	}
	at := slices.IndexFunc(places, func(p place) bool { return p.id == text("folder") })
	if at < 0 {
		return nil, resource.NewError("NOT_FOUND", "This folder is not added.")
	}
	return run(ctx, places[at].path, task{
		Do: do, Path: text("path"), To: text("to"),
		Object: Object{APIVersion: text("apiVersion"), Kind: text("kind"), Namespace: text("namespace"), Name: text("name")},
	})
}

// place is a folder that was added. The page gets its id and its name, and never the path.
type place struct{ id, name, path string }

func placesOf(added []string) []place {
	var out []place
	for _, name := range added {
		if rest, ok := strings.CutPrefix(filepath.ToSlash(name), "~/"); ok || name == "~" {
			if home, err := os.UserHomeDir(); err == nil {
				name = filepath.Join(home, rest)
			}
		}
		name = filepath.Clean(name)
		if !filepath.IsAbs(name) || slices.ContainsFunc(out, func(p place) bool { return p.path == name }) {
			continue
		}
		sum := sha256.Sum256([]byte(name))
		out = append(out, place{id: hex.EncodeToString(sum[:8]), path: name})
	}
	for i := range out {
		out[i].name = shortest(out, i)
	}
	return out
}

// shortest is as much of the end of a path as tells it from the others.
func shortest(places []place, at int) string {
	parts := strings.Split(strings.Trim(filepath.ToSlash(places[at].path), "/"), "/")
	for n := 1; n < len(parts); n++ {
		end := strings.Join(parts[len(parts)-n:], "/")
		if !slices.ContainsFunc(places, func(p place) bool {
			return p.path != places[at].path && strings.HasSuffix(filepath.ToSlash(p.path), "/"+end)
		}) {
			return end
		}
	}
	return strings.Join(parts, "/")
}

func listed(ctx context.Context, places []place) []any {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out := make([]any, len(places))
	for i, p := range places {
		one := map[string]any{"id": p.id, "name": p.name, "problem": ""}
		if at, err := openFolder(ctx, p.path); err != nil {
			one["problem"] = string(whyNot(err))
		} else {
			_ = at.root.Close()
		}
		out[i] = one
	}
	return out
}

func descriptors() []sdkaction.Descriptor {
	never := false
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
	}
	read := func(id, label, description string, order int32, more map[string]sdkaction.SchemaProperty, required ...string) sdkaction.Descriptor {
		return sdkaction.Descriptor{
			ID: id, Group: "inspection", Order: order, Label: label, Description: description, Scope: sdkaction.ScopePlugin, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 60,
			// A folder can say anything, also to an agent, and can hold what no agent should read.
			Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
			ParamsSchema: sdkaction.Schema{Properties: more, Required: required, AdditionalProperties: &never}.Ptr(),
		}
	}
	in := func(more map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		more["folder"] = text("The id of the folder.")
		return more
	}
	one := text("The path of the kustomization in the folder.")
	return []sdkaction.Descriptor{
		read(foldersAction, "List folders", "List the folders that were added", 200, nil),
		read(readAction, "Read a folder", "List the kustomizations of a folder and which uses which", 210, in(map[string]sdkaction.SchemaProperty{}), "folder"),
		read(stepsAction, "Explain a kustomization", "Say what each entry of a kustomization changes", 220, in(map[string]sdkaction.SchemaProperty{"path": one}), "folder", "path"),
		read(resultAction, "Render a kustomization", "List the objects that a kustomization renders", 230, in(map[string]sdkaction.SchemaProperty{"path": one}), "folder", "path"),
		read(objectAction, "Read a rendered object", "Read one rendered object without its secrets", 240, in(map[string]sdkaction.SchemaProperty{
			"path": one, "apiVersion": text("The version of the object."), "kind": text("Its kind."), "namespace": text("Its namespace."), "name": text("Its name."),
		}), "folder", "path", "apiVersion", "kind", "name"),
		read(compareAction, "Compare kustomizations", "Say how the result of one kustomization differs from that of another", 250, in(map[string]sdkaction.SchemaProperty{
			"path": text("The path of the one to compare with."), "to": text("The path of the one that is looked at."),
		}), "folder", "path", "to"),
	}
}
