package manifests

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Every tool that installs manifests can use this package, so it knows none of them and nothing of the plugin.
func TestThePackageKnowsNoToolAndNoPlugin(t *testing.T) {
	const plugin, self = "github.com/omniview/", "github.com/omniview/kubernetes/pkg/plugin/manifests"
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
			if strings.HasPrefix(name, plugin) && name != self && !strings.HasPrefix(name, self+"/") ||
				strings.HasPrefix(name, "helm.sh/") || strings.HasPrefix(name, "sigs.k8s.io/kustomize/") {
				t.Errorf("%s imports %s", path, name)
			}
		}
		return nil
	})
	if err != nil || read < 10 {
		t.Fatalf("%d files, %v", read, err)
	}
}
