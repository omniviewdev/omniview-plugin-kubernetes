package helmreleases

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The module can move out of the plugin as long as it knows nothing of it but package host, which is part of the
// module, and package manifests, which knows no module.
func TestTheModuleImportsNothingOfThePlugin(t *testing.T) {
	const plugin, module, shared = "github.com/omniview/kubernetes/", "github.com/omniview/kubernetes/pkg/plugin/helmreleases", "github.com/omniview/kubernetes/pkg/plugin/manifests"
	read := 0
	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") {
			return err
		}
		read++
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, spec := range file.Imports {
			name, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				return err
			}
			if strings.HasPrefix(name, plugin) && name != module && !strings.HasPrefix(name, module+"/") && name != shared && !strings.HasPrefix(name, shared+"/") {
				t.Errorf("%s imports %s: ask for it in package host instead", path, name)
			}
			if strings.HasPrefix(name, "helm.sh/") && filepath.Dir(path) != filepath.Join("internal", "operate") {
				t.Errorf("%s imports %s: only package operate runs Helm", path, name)
			}
			if (name == module+"/helmtest" || name == shared+"/kubetest") && !strings.HasSuffix(path, "_test.go") && filepath.Dir(path) != "helmtest" {
				t.Errorf("%s imports the test server", path)
			}
			if filepath.Dir(path) == "host" && strings.HasPrefix(name, plugin) && name != shared && name != shared+"/cluster" {
				t.Errorf("%s imports %s: the interface stands alone", path, name)
			}
		}
		return nil
	})
	if err != nil || read < 10 {
		t.Fatalf("%d files, %v", read, err)
	}
}
