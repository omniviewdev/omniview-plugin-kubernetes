package kustomize

import (
	"context"
	"errors"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

func ask(t *testing.T, folders []string, action string, input map[string]any) (map[string]any, error) {
	t.Helper()
	value, err := resource.ValueFromNative(input)
	if err != nil {
		t.Fatal(err)
	}
	out, err := PluginActions(func(context.Context) []string { return folders }).Action(t.Context(), resource.ActionRequest{Action: action, Input: value})
	if err != nil {
		return nil, err
	}
	native, err := resource.NativeFromValue(out)
	if err != nil {
		t.Fatal(err)
	}
	return native.(map[string]any), nil
}

func TestOnlyAnAddedFolderIsRead(t *testing.T) {
	dir := folderOf(t, shop())
	gone := filepath.Join(t.TempDir(), "gone")
	out, err := ask(t, []string{dir, gone, "relative", dir + "/"}, foldersAction, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	folders := out["folders"].([]any)
	if len(folders) != 2 {
		t.Fatalf("%v", folders)
	}
	first, second := folders[0].(map[string]any), folders[1].(map[string]any)
	if first["problem"] != "" || second["problem"] != "missing" || second["name"] != "gone" || strings.Contains(first["name"].(string)+first["id"].(string), os.TempDir()) {
		t.Errorf("%v", folders)
	}
	read := map[string]any{"folder": first["id"]}
	if out, err := ask(t, []string{dir}, readAction, read); err != nil || len(out["kustomizations"].([]any)) != 5 {
		t.Errorf("%v %v", out, err)
	}
	// The person removed it. The path itself is no id either.
	for id, added := range map[string]string{first["id"].(string): gone, dir: dir} {
		_, err := ask(t, []string{added}, readAction, map[string]any{"folder": id})
		var refused *resource.ResourceOperationError
		if !errors.As(err, &refused) || refused.Code != "NOT_FOUND" || strings.Contains(err.Error(), dir) {
			t.Errorf("%v", err)
		}
	}
	if out, err := ask(t, []string{gone}, readAction, map[string]any{"folder": second["id"]}); err != nil || out["problems"].([]any)[0].(map[string]any)["code"] != "missing" {
		t.Errorf("%v %v", out, err)
	}
}

func TestEqualNamesAreToldApart(t *testing.T) {
	a, b, c := filepath.FromSlash("/work/a/deploy"), filepath.FromSlash("/work/b/deploy"), filepath.FromSlash("/work/c")
	if !filepath.IsAbs(a) {
		t.Skip("the paths of another system")
	}
	var got []string
	for _, p := range placesOf([]string{a, b, c}) {
		got = append(got, p.name)
	}
	if strings.Join(got, " ") != "a/deploy b/deploy c" {
		t.Error(got)
	}
}

func TestTheHomeFolder(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if got := placesOf([]string{"~", "~/x"}); len(got) != 2 || got[0].path != home || got[1].path != filepath.Join(home, "x") {
		t.Errorf("%+v", got)
	}
}

// Nobody means their whole disk, and reading a share of another computer is a network.
func TestAWideFolderIsNotRead(t *testing.T) {
	home := folderOf(t, shop())
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, wide := range []string{"~", home, filepath.Dir(filepath.VolumeName(home) + string(filepath.Separator))} {
		out, err := ask(t, []string{wide}, foldersAction, map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		one := out["folders"].([]any)[0].(map[string]any)
		read, err := ask(t, []string{wide}, readAction, map[string]any{"folder": one["id"]})
		if one["problem"] != string(tooWide) || err != nil || read["kustomizations"] != nil || read["problems"].([]any)[0].(map[string]any)["code"] != string(tooWide) {
			t.Errorf("%s: %v %v %v", wide, one, read, err)
		}
	}
}

func TestNoAgentGetsAnAction(t *testing.T) {
	for _, d := range descriptors() {
		if d.Effect != sdkaction.EffectRead || d.Presentation == nil || d.Presentation.Agent == nil || *d.Presentation.Agent || *d.Presentation.Palette || !IsAction(d.ID) {
			t.Errorf("%+v", d)
		}
	}
}

// The module knows package manifests alone, and no other module knows it.
func TestTheModuleStandsAlone(t *testing.T) {
	const plugin, shared = "github.com/omniview/", "github.com/omniview/kubernetes/pkg/plugin/manifests"
	files, _ := filepath.Glob("*.go")
	mine := len(files)
	for _, depth := range []string{"", "*/", "*/*/"} {
		others, _ := filepath.Glob("../helm*/" + depth + "*.go")
		files = append(files, others...)
	}
	if mine < 8 || len(files) < mine+100 {
		t.Fatal(mine, len(files))
	}
	for _, name := range files {
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, spec := range file.Imports {
			path, _ := strconv.Unquote(spec.Path.Value)
			mine := !strings.HasPrefix(name, "..")
			if mine && (strings.HasPrefix(path, "helm.sh/") || strings.HasPrefix(path, plugin) && path != shared && !strings.HasPrefix(path, shared+"/")) || !mine && strings.HasSuffix(path, "/plugin/kustomize") {
				t.Errorf("%s imports %s", name, path)
			}
		}
	}
}
