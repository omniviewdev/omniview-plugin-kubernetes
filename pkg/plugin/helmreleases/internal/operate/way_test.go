package operate

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/kube"
	"helm.sh/helm/v4/pkg/release/common"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/way"
)

// changing is the way of a run, for what a test does itself.
func (a *api) changing() way.Changing {
	a.t.Helper()
	var out way.Changing
	if err := way.Change(context.Background(), a, func(_ context.Context, access way.Changing) error {
		out = access
		return nil
	}); err != nil {
		a.t.Fatal(err)
	}
	return out
}

// ledger is one store of a namespace, as a run has it.
func (a *api) ledger(kind string) ledger {
	a.t.Helper()
	stores, err := newStores(newLane(context.Background(), a.changing().Looking(), shop.Namespace).plain)
	if err != nil {
		a.t.Fatal(err)
	}
	in := stores[0]
	if kind == inConfigMaps {
		in = stores[1]
	}
	out, err := newLedger(context.Background(), a.changing(), in)
	if err != nil {
		a.t.Fatal(err)
	}
	return out
}

// Whatever the code of a plan sends, the transport of its type lets nothing through that a server would keep.
func TestAWriteOfAPlanIsRefusedAtTheTransport(t *testing.T) {
	l := newLab(t)
	line := newLane(t.Context(), l.changing().Looking(), shop.Namespace)
	infos, err := build(helmClient(line.plain), configMap("a", "stolen"), false)
	if err != nil {
		t.Fatal(err)
	}
	l.reset()
	client := helmClient(line.plain) // It has no gate that asks for dry runs.
	_, updated := client.Update(infos, infos, updateOptions(false, true)...)
	_, made := client.Create(infos, kube.ClientCreateOptionServerSideApply(false, false))
	_, gone := client.Delete(infos, "Background")
	stores, err := newStores(line.plain)
	if err != nil {
		t.Fatal(err)
	}
	direct := (ledger{stores[0], stores[0].core}).driver(&revisions{seen: map[string]string{}}).Create("sh.helm.release.v1.x.v1", l.stored(2))
	for i, err := range []error{updated, made, errors.Join(gone...), direct} {
		if !errors.Is(err, way.ErrWrites) {
			t.Errorf("%d: %v", i, err)
		}
	}
	expect(t, []any{l.wrote(), l.color("a")}, []any{[]string(nil), "blue"})
}

// Every place that takes the way that writes: a run that began, and the recovery that a person confirmed.
func TestOnlyWhatAPersonStartedTakesTheWayThatWrites(t *testing.T) {
	var takes []string
	files := token.NewFileSet()
	err := filepath.WalkDir(".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		file, err := parser.ParseFile(files, path, nil, 0)
		if err != nil {
			return err
		}
		for _, d := range file.Decls {
			f, ok := d.(*ast.FuncDecl)
			if !ok {
				continue
			}
			ast.Inspect(f, func(n ast.Node) bool {
				if s, ok := n.(*ast.SelectorExpr); ok {
					of, _ := s.X.(*ast.Ident)
					if s.Sel.Name == "Operate" || of != nil && of.Name == "way" && s.Sel.Name == "Change" {
						takes = append(takes, f.Name.Name+" "+s.Sel.Name)
					}
				}
				return true
			})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(takes)
	expect(t, takes, []string{"Recover Change", "start Change"})
}

func TestARecoveryPlanWritesNothing(t *testing.T) {
	l := newLab(t)
	l.record(3, common.StatusPendingUpgrade, second)
	l.reset()
	if _, err := l.PlanRecovery(t.Context(), l.api, shop, ""); err != nil {
		t.Fatal(err)
	}
	expect(t, l.wrote(), []string(nil))
}
