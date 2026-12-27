// Package kustomize reads folders with kustomizations that a person added: which there are and which uses which, what
// one renders, what each entry of it changes, and how two differ or how a cluster differs from one. A cluster is asked for the
// objects by name, and only when a person chose it. The package writes nothing and knows no other module.
//
// A folder can come from anybody. It is read below its root alone, and rendered in processes that open no file and
// no connection and start no program, one for each render. Secret data is masked there, and no path or name of a file goes
// to a log.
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
	entriesAction = "kustomize.entries"
	stepsAction   = "kustomize.steps"
	resultAction  = "kustomize.result"
	objectAction  = "kustomize.object"
	compareAction = "kustomize.compare"
	// These two are of a cluster.
	liveAction       = "kustomize.live"
	liveObjectAction = "kustomize.live.object"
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

// LiveActions are what the module answers about a cluster.
func LiveActions() []sdkaction.Descriptor {
	in := func(more map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		more["folder"], more["path"], more["home"] = text("The id of the folder."), text("The path of the kustomization in the folder."), text("The namespace for the objects that name none.")
		return more
	}
	return []sdkaction.Descriptor{
		read(sdkaction.ScopeType, liveAction, "Compare with the cluster", "Say how the objects in the cluster differ from what a kustomization renders. Nothing is changed.", 50, in(map[string]sdkaction.SchemaProperty{}), "folder", "path"),
		read(sdkaction.ScopeType, liveObjectAction, "Read a live object", "Read the live object in the place of a rendered one, without its secrets", 60, in(ofObject()), "folder", "path", "apiVersion", "kind", "name"),
	}
}

// AnswerLive answers one of the LiveActions.
func AnswerLive(ctx context.Context, folders []string, from Cluster, req resource.ActionRequest) (resource.Value, error) {
	out, err := actLive(ctx, folders, from, req)
	if err != nil {
		return resource.Value{}, err
	}
	return resource.ValueFromNative(out)
}

func act(ctx context.Context, added []string, req resource.ActionRequest) (map[string]any, error) {
	text := func(name string) string { return req.Input.Map[name].String }
	places := placesOf(added)
	if req.Action == foldersAction {
		return map[string]any{"folders": listed(ctx, places)}, nil
	}
	asked, known := map[string]string{readAction: askScan, entriesAction: askEntries, stepsAction: askSteps, resultAction: askResult, objectAction: askObject, compareAction: askCompare}[req.Action]
	if !known {
		return nil, resource.NewError("UNSUPPORTED", "Kustomize has no such action.")
	}
	at, err := placeOf(places, text("folder"))
	if err != nil {
		return nil, err
	}
	if at.wide {
		return tooWideAnswer(), nil
	}
	var step *Entry
	if field := text("field"); field != "" {
		index, err := numberIn(req, "index")
		if err != nil {
			return nil, err
		}
		step = &Entry{Field: field, Index: index}
	}
	which, err := numberIn(req, "at")
	if err != nil {
		return nil, err
	}
	return run(ctx, at.path, request{
		Step: step,
		Do:   asked, Path: text("path"), To: text("to"),
		Object: Object{APIVersion: text("apiVersion"), Kind: text("kind"), Namespace: text("namespace"), Name: text("name"), File: text("file"), At: which},
	})
}

// place is a folder that was added. The page gets its id and its name, and never the path.
type place struct {
	id, name, path string
	// wide is a folder that is never the one of a project. A share of another computer is one too: reading it is a network.
	wide bool
}

const tooWide refusal = "wide"

func tooWideAnswer() map[string]any {
	return map[string]any{"problems": []any{map[string]any{"code": string(tooWide), "file": ".", "index": int64(0)}}}
}

func placeOf(places []place, id string) (place, error) {
	at := slices.IndexFunc(places, func(p place) bool { return p.id == id })
	if at < 0 {
		return place{}, resource.NewError("NOT_FOUND", "This folder is not added.")
	}
	return places[at], nil
}

func placesOf(added []string) []place {
	var out []place
	home, _ := os.UserHomeDir()
	for _, name := range added {
		if name == "~" || strings.HasPrefix(filepath.ToSlash(name), "~/") {
			name = filepath.Join(home, name[1:])
		}
		name = filepath.Clean(name)
		if !filepath.IsAbs(name) || slices.ContainsFunc(out, func(p place) bool { return p.path == name }) {
			continue
		}
		sum := sha256.Sum256([]byte(name))
		out = append(out, place{id: hex.EncodeToString(sum[:8]), path: name, wide: name == home || name == filepath.Dir(name) || strings.HasPrefix(filepath.VolumeName(name), `\\`)})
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
		if p.wide {
			one["problem"] = string(tooWide)
		} else if at, err := openFolder(ctx, p.path); err != nil {
			one["problem"] = string(whyNot(err))
		} else {
			_ = at.root.Close()
		}
		out[i] = one
	}
	return out
}

func text(description string) sdkaction.SchemaProperty {
	return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, Description: description}
}

func read(scope sdkaction.Scope, id, label, description string, order int32, more map[string]sdkaction.SchemaProperty, required ...string) sdkaction.Descriptor {
	never := false
	return sdkaction.Descriptor{
		ID: id, Group: "inspection", Order: order, Label: label, Description: description, Scope: scope, Effect: sdkaction.EffectRead, Idempotent: true, Hidden: true, DeadlineSeconds: 120,
		// A folder can say anything, also to an agent, and can hold what no agent should read.
		Presentation: &sdkaction.Presentation{Agent: &never, Palette: &never},
		ParamsSchema: sdkaction.Schema{Properties: more, Required: required, AdditionalProperties: &never}.Ptr(),
	}
}

// ofObject is what names a rendered object.
func ofObject() map[string]sdkaction.SchemaProperty {
	return map[string]sdkaction.SchemaProperty{
		"apiVersion": text("The version of the object."), "kind": text("Its kind."), "namespace": text("Its namespace."), "name": text("Its name."), "file": text("The file that it comes from, for two of the same name."),
		"at": {Type: sdkaction.SchemaInteger, Description: "Which one of those with this name in the file, from 1.", Minimum: sdkaction.Number("1")},
	}
}

func withPath(of map[string]sdkaction.SchemaProperty, path sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
	of["path"] = path
	return of
}

func descriptors() []sdkaction.Descriptor {
	in := func(more map[string]sdkaction.SchemaProperty) map[string]sdkaction.SchemaProperty {
		more["folder"] = text("The id of the folder.")
		return more
	}
	one := text("The path of the kustomization in the folder.")
	return []sdkaction.Descriptor{
		read(sdkaction.ScopePlugin, foldersAction, "List folders", "List the folders that were added", 200, nil),
		read(sdkaction.ScopePlugin, readAction, "Read a folder", "List the kustomizations of a folder and which uses which", 210, in(map[string]sdkaction.SchemaProperty{}), "folder"),
		read(sdkaction.ScopePlugin, entriesAction, "List entries", "List the entries of a kustomization, without a render", 220, in(map[string]sdkaction.SchemaProperty{"path": one}), "folder", "path"),
		read(sdkaction.ScopePlugin, stepsAction, "Explain a kustomization", "Say what the entries of a kustomization change, with a few renders for each", 230, in(map[string]sdkaction.SchemaProperty{
			"path": one, "field": text("The field of one entry. Every entry when it is missing."), "index": {Type: sdkaction.SchemaInteger, Description: "Which one of the field.", Minimum: sdkaction.Number("0")},
		}), "folder", "path"),
		read(sdkaction.ScopePlugin, resultAction, "Render a kustomization", "List the objects that a kustomization renders", 240, in(map[string]sdkaction.SchemaProperty{"path": one}), "folder", "path"),
		read(sdkaction.ScopePlugin, objectAction, "Read a rendered object", "Read one rendered object without its secrets", 250, in(withPath(ofObject(), one)), "folder", "path", "apiVersion", "kind", "name"),
		read(sdkaction.ScopePlugin, compareAction, "Compare kustomizations", "Say how the result of one kustomization differs from that of another", 260, in(map[string]sdkaction.SchemaProperty{
			"path": text("The path of the one to compare with."), "to": text("The path of the one that is looked at."),
		}), "folder", "path", "to"),
	}
}
