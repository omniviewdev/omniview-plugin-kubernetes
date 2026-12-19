package diag

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/omniviewdev/plugin-sdk/pkg/telemetry/registry"
)

var updateInventory = flag.Bool("update-span-inventory", false, "rewrite telemetry/span-inventory.golden.json")

const (
	inventoryGolden   = "../../telemetry/span-inventory.golden.json"
	inventoryFragment = "../../telemetry/registry.yaml"
)

// spanInventoryEntry is one span name the plugin can emit.
type spanInventoryEntry struct {
	Name string `json:"name"`
	// Files start the span, or carry the attributes of it.
	Files []string `json:"files"`
	// Attributes is every attribute key written in those files, directly or through the diag helpers: an upper bound of the keys of the span.
	Attributes []string `json:"attributes"`
}

// attributeSatellites lists, by the file that starts a span, the other files of its package that write attributes on that span.
var attributeSatellites = map[string][]string{
	"pkg/plugin/resource/native_crud_telemetry.go":              {"pkg/plugin/resource/native_read.go", "pkg/plugin/resource/native_mutation.go"},
	"pkg/plugin/resource/resourcers/native_action_telemetry.go": {"pkg/plugin/resource/resourcers/rollout_diagnostics.go"},
}

// unscopedInventoryEntry is a file that writes attributes and starts no span: its attributes ride on a span event or on the span of its caller.
type unscopedInventoryEntry struct {
	File       string   `json:"file"`
	Attributes []string `json:"attributes"`
}

type spanInventory struct {
	Spans    []spanInventoryEntry     `json:"spans"`
	Unscoped []unscopedInventoryEntry `json:"unscoped"`
}

// inventoryScanner reads the plugin's source, without type information, for the spans it starts.
type inventoryScanner struct {
	fset *token.FileSet
	// consts holds the string constants of every package, by directory.
	consts map[string]map[string]string
	// diagKeys holds the attribute keys each exported function of this package writes.
	diagKeys map[string][]string
	files    map[string][]*ast.File // by directory
	problems []string
}

func (s *inventoryScanner) relPath(file *ast.File) string {
	return "pkg/" + filepath.ToSlash(strings.TrimPrefix(s.fset.Position(file.Pos()).Filename, "../"))
}

func isSatellite(path string) bool {
	for _, satellites := range attributeSatellites {
		for _, satellite := range satellites {
			if satellite == path {
				return true
			}
		}
	}
	return false
}

func (s *inventoryScanner) problemf(pos token.Pos, format string, args ...any) {
	s.problems = append(s.problems, fmt.Sprintf("%s: %s", s.fset.Position(pos), fmt.Sprintf(format, args...)))
}

func collectSpanInventory(t *testing.T) spanInventory {
	t.Helper()
	s := &inventoryScanner{fset: token.NewFileSet(), consts: map[string]map[string]string{}, diagKeys: map[string][]string{}, files: map[string][]*ast.File{}}
	root := ".."
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(s.fset, path, nil, 0)
		if err != nil {
			return err
		}
		dir := filepath.Dir(path)
		s.files[dir] = append(s.files[dir], file)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for dir, files := range s.files {
		s.consts[dir] = map[string]string{}
		for _, file := range files {
			for _, decl := range file.Decls {
				gen, ok := decl.(*ast.GenDecl)
				if !ok || gen.Tok != token.CONST {
					continue
				}
				for _, spec := range gen.Specs {
					vs := spec.(*ast.ValueSpec)
					for i, name := range vs.Names {
						if i < len(vs.Values) {
							if lit, ok := vs.Values[i].(*ast.BasicLit); ok && lit.Kind == token.STRING {
								v, _ := strconv.Unquote(lit.Value)
								s.consts[dir][name.Name] = v
							}
						}
					}
				}
			}
		}
	}
	for _, file := range s.files["../diag"] {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if ok && fn.Body != nil {
				s.diagKeys[fn.Name.Name] = s.keysIn("../diag", fn.Body)
			}
		}
	}

	type merged struct {
		files map[string]bool
		attrs map[string]bool
	}
	byName := map[string]*merged{}
	var unscoped []unscopedInventoryEntry
	dirs := make([]string, 0, len(s.files))
	for dir := range s.files {
		dirs = append(dirs, dir)
	}
	sort.Strings(dirs)
	for _, dir := range dirs {
		for _, file := range s.files[dir] {
			names := s.spanNames(dir, file)
			if len(names) == 0 {
				if keys := s.keysIn(dir, file); len(keys) > 0 && dir != "../diag" && !isSatellite(s.relPath(file)) {
					rel := "pkg/" + filepath.ToSlash(strings.TrimPrefix(s.fset.Position(file.Pos()).Filename, "../"))
					unscoped = append(unscoped, unscopedInventoryEntry{File: rel, Attributes: keys})
				}
				continue
			}
			rel := "pkg/" + filepath.ToSlash(strings.TrimPrefix(s.fset.Position(file.Pos()).Filename, "../"))
			keys := s.keysIn(dir, file)
			for _, satellite := range attributeSatellites[rel] {
				for _, other := range s.files[dir] {
					if "pkg/"+filepath.ToSlash(strings.TrimPrefix(s.fset.Position(other.Pos()).Filename, "../")) == satellite {
						keys = append(keys, s.keysIn(dir, other)...)
					}
				}
			}
			for _, name := range names {
				m := byName[name]
				if m == nil {
					m = &merged{files: map[string]bool{}, attrs: map[string]bool{}}
					byName[name] = m
				}
				m.files[rel] = true
				for _, k := range keys {
					m.attrs[k] = true
				}
			}
		}
	}
	if len(s.problems) > 0 {
		t.Fatalf("the span inventory cannot read these:\n%s", strings.Join(s.problems, "\n"))
	}
	var inv spanInventory
	for name, m := range byName {
		inv.Spans = append(inv.Spans, spanInventoryEntry{Name: name, Files: sortedKeys(m.files), Attributes: sortedKeys(m.attrs)})
	}
	sort.Slice(inv.Spans, func(i, j int) bool { return inv.Spans[i].Name < inv.Spans[j].Name })
	sort.Slice(unscoped, func(i, j int) bool { return unscoped[i].File < unscoped[j].File })
	inv.Unscoped = unscoped
	return inv
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// keysIn is the attribute keys written under node: attribute constructors with a constant key, calls of the diag helpers, and span.SpanAttrs.
func (s *inventoryScanner) keysIn(dir string, node ast.Node) []string {
	set := map[string]bool{}
	ast.Inspect(node, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "attribute" && len(call.Args) > 0 {
			switch sel.Sel.Name {
			case "String", "Int", "Int64", "Bool", "Float64", "StringSlice", "IntSlice", "Key", "KeyValue":
				if key, ok := s.constString(dir, call.Args[0]); ok {
					set[key] = true
				} else {
					s.problemf(call.Pos(), "attribute key is not a constant")
				}
			}
			return true
		}
		if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "diag" {
			name := sel.Sel.Name
			if name == "EndSpan" {
				name = "SpanAttrs"
			}
			for _, k := range s.diagKeys[name] {
				set[k] = true
			}
			return true
		}
		if sel.Sel.Name == "SpanAttrs" {
			for _, k := range s.diagKeys["SpanAttrs"] {
				set[k] = true
			}
		}
		return true
	})
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// constString resolves a key or name expression written as a literal, a constant of the package or a constant of diag.
func (s *inventoryScanner) constString(dir string, expr ast.Expr) (string, bool) {
	switch e := expr.(type) {
	case *ast.BasicLit:
		if e.Kind != token.STRING {
			return "", false
		}
		v, err := strconv.Unquote(e.Value)
		return v, err == nil
	case *ast.Ident:
		v, ok := s.consts[dir][e.Name]
		return v, ok
	case *ast.SelectorExpr:
		if pkg, ok := e.X.(*ast.Ident); ok && pkg.Name == "diag" {
			v, ok := s.consts["../diag"][e.Sel.Name]
			return v, ok
		}
	}
	return "", false
}

// spanNames is the names of the spans a file starts.
func (s *inventoryScanner) spanNames(dir string, file *ast.File) []string {
	set := map[string]bool{}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Start" || len(call.Args) < 2 || !isTracerCall(sel.X) {
				return true
			}
			names := s.resolveNames(dir, fn, call.Args[1])
			if len(names) == 0 {
				s.problemf(call.Pos(), "the span name is not a constant, a function of constants or a parameter given constants")
			}
			for _, name := range names {
				set[name] = true
			}
			return true
		})
	}
	return sortedKeys(set)
}

func isTracerCall(expr ast.Expr) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	return ok && (sel.Sel.Name == "Tracer")
}

// resolveNames is the values a span-name expression can take: a constant, the literals a package function returns, the literals a local variable is assigned, or the constants the callers of the enclosing function give for the parameter.
func (s *inventoryScanner) resolveNames(dir string, fn *ast.FuncDecl, expr ast.Expr) []string {
	if v, ok := s.constString(dir, expr); ok {
		return []string{v}
	}
	switch e := expr.(type) {
	case *ast.CallExpr:
		id, ok := e.Fun.(*ast.Ident)
		if !ok {
			return nil
		}
		for _, file := range s.files[dir] {
			for _, decl := range file.Decls {
				callee, ok := decl.(*ast.FuncDecl)
				if !ok || callee.Name.Name != id.Name || callee.Body == nil {
					continue
				}
				var out []string
				ast.Inspect(callee.Body, func(n ast.Node) bool {
					if ret, ok := n.(*ast.ReturnStmt); ok {
						for _, r := range ret.Results {
							if v, ok := s.constString(dir, r); ok {
								out = append(out, v)
							}
						}
					}
					return true
				})
				return out
			}
		}
	case *ast.Ident:
		var out []string
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			assign, ok := n.(*ast.AssignStmt)
			if !ok {
				return true
			}
			for i, lhs := range assign.Lhs {
				if id, ok := lhs.(*ast.Ident); ok && id.Name == e.Name && i < len(assign.Rhs) {
					if v, ok := s.constString(dir, assign.Rhs[i]); ok && v != "" {
						out = append(out, v)
					}
				}
			}
			return true
		})
		if len(out) > 0 {
			return out
		}
		return s.parameterNames(dir, fn, e.Name)
	}
	return nil
}

// parameterNames is the constants the callers of fn, in its package, give for its parameter param.
func (s *inventoryScanner) parameterNames(dir string, fn *ast.FuncDecl, param string) []string {
	index, seen := -1, 0
	for _, field := range fn.Type.Params.List {
		for _, name := range field.Names {
			if name.Name == param {
				index = seen
			}
			seen++
		}
	}
	if index < 0 {
		return nil
	}
	var out []string
	for _, file := range s.files[dir] {
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) <= index {
				return true
			}
			if id, ok := call.Fun.(*ast.Ident); ok && id.Name == fn.Name.Name {
				if v, ok := s.constString(dir, call.Args[index]); ok {
					out = append(out, v)
				}
			}
			return true
		})
	}
	return out
}

// TestSpanInventoryIsGolden fails when the code starts a span, or writes an attribute on one, that the committed inventory does not list. Run with -update-span-inventory to rewrite it, then declare the new span in telemetry/registry.yaml.
func TestSpanInventoryIsGolden(t *testing.T) {
	got, err := json.MarshalIndent(collectSpanInventory(t), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	if *updateInventory {
		if err := os.WriteFile(inventoryGolden, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(inventoryGolden)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		t.Fatalf("the span inventory changed; if the change is intended, run `go test ./pkg/diag -run TestSpanInventoryIsGolden -update-span-inventory`, declare the span and its keys in telemetry/registry.yaml, and commit both.\n--- golden\n%s\n--- code\n%s", want, got)
	}
}

// TestSpanInventoryIsDeclared holds the registry fragment to the code: every span and every attribute key of the inventory is declared, a span declares only keys the code writes, and no span is declared that the code does not start.
func TestSpanInventoryIsDeclared(t *testing.T) {
	reg, err := registry.LoadFile(inventoryFragment)
	if err != nil {
		t.Fatal(err)
	}
	inv := collectSpanInventory(t)
	started := map[string]bool{}
	for _, span := range inv.Spans {
		started[span.Name] = true
		declared, ok := reg.Spans[span.Name]
		if !ok {
			t.Errorf("span %q is not declared in telemetry/registry.yaml", span.Name)
			continue
		}
		allowed := map[string]bool{}
		for _, k := range declared.Attributes {
			allowed[k] = true
		}
		for _, key := range span.Attributes {
			if !allowed[key] {
				t.Errorf("span %q writes %q, which telemetry/registry.yaml does not list on it", span.Name, key)
			}
		}
	}
	for _, file := range inv.Unscoped {
		for _, key := range file.Attributes {
			if _, ok := reg.Attributes[key]; !ok {
				t.Errorf("%s writes %q, which telemetry/registry.yaml does not declare", file.File, key)
			}
		}
	}
	for _, name := range reg.SpanNames() {
		if !started[name] {
			t.Errorf("span %q is declared in telemetry/registry.yaml, and no code starts it", name)
		}
	}
}
