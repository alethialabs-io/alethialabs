// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// What job_isolation_test.go reads, stated so its limits are explicit: the non-test Go files of this
// package, parsed (not grepped). The job-type → handler map is DERIVED from executeJob's switch, not
// typed here. From each handler it follows calls to this package's functions and to *Runner methods
// called on `w`, transitively. It does not follow calls into other packages or through interfaces,
// so an entry point in another package is judged by its name: the forbidden list below names the
// ones that run OpenTofu over a module, Helm or a repository scan.

// forbiddenInProcess are the calls an in-process handler must not reach. Each runs something a
// tenant supplied (a module and its providers, a repository's content) or starts a process with the
// runner's whole environment.
var forbiddenInProcess = []string{
	"provisioner.RunDeploy", "provisioner.RunDestroy", "provisioner.RunStateImport", "provisioner.RunDrift",
	"tofu.NewTofuCLI", "scanner.Scan", "exec.Command",
}

// allowedProcessStarters are the functions in which an in-process handler may start a process: each
// sets the process's environment itself.
var allowedProcessStarters = map[string]bool{"kubectlCommand": true}

// pkgIndex is this package's non-test functions: package-level ones and *Runner methods.
type pkgIndex struct {
	funcs   map[string]*ast.FuncDecl
	methods map[string]*ast.FuncDecl
}

// loadPkgIndex parses the package's non-test files.
func loadPkgIndex(t *testing.T) pkgIndex {
	t.Helper()
	fset := token.NewFileSet()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	idx := pkgIndex{funcs: map[string]*ast.FuncDecl{}, methods: map[string]*ast.FuncDecl{}}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		for _, d := range f.Decls {
			fd, ok := d.(*ast.FuncDecl)
			if !ok || fd.Body == nil {
				continue
			}
			if fd.Recv == nil {
				idx.funcs[fd.Name.Name] = fd
				continue
			}
			if star, ok := fd.Recv.List[0].Type.(*ast.StarExpr); ok {
				if id, ok := star.X.(*ast.Ident); ok && id.Name == "Runner" {
					idx.methods[fd.Name.Name] = fd
				}
			}
		}
	}
	return idx
}

// dispatchedHandlers derives job type → handler method from executeJob's switch.
func dispatchedHandlers(t *testing.T, idx pkgIndex) map[string]string {
	t.Helper()
	ej := idx.methods["executeJob"]
	if ej == nil {
		t.Fatal("no (*Runner).executeJob — this guard reads nothing")
	}
	out := map[string]string{}
	ast.Inspect(ej.Body, func(n ast.Node) bool {
		cc, ok := n.(*ast.CaseClause)
		if !ok {
			return true
		}
		var handler string
		for _, st := range cc.Body {
			ast.Inspect(st, func(m ast.Node) bool {
				if call, ok := m.(*ast.CallExpr); ok && handler == "" {
					if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
						if id, ok := sel.X.(*ast.Ident); ok && id.Name == "w" && strings.HasPrefix(sel.Sel.Name, "execute") {
							handler = sel.Sel.Name
						}
					}
				}
				return true
			})
		}
		for _, e := range cc.List {
			if sel, ok := e.(*ast.SelectorExpr); ok && strings.HasPrefix(sel.Sel.Name, "JobType") && handler != "" {
				out[sel.Sel.Name] = handler
			}
		}
		return true
	})
	return out
}

// reach walks everything reachable from fn inside this package and reports the external calls it
// makes in the runner process ("pkg.Name", plus "w.sandbox.Run"). It does not enter the arguments of
// w.sandbox.Run (the isolated work) or the bodies of allowedProcessStarters.
func reach(idx pkgIndex, fn *ast.FuncDecl) map[string]bool {
	calls := map[string]bool{}
	seen := map[*ast.FuncDecl]bool{}
	var walk func(fd *ast.FuncDecl)
	walk = func(fd *ast.FuncDecl) {
		if fd == nil || seen[fd] || allowedProcessStarters[fd.Name.Name] {
			return
		}
		seen[fd] = true
		ast.Inspect(fd.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			switch f := call.Fun.(type) {
			case *ast.Ident:
				walk(idx.funcs[f.Name])
			case *ast.SelectorExpr:
				switch x := f.X.(type) {
				case *ast.Ident:
					if x.Name == "w" {
						walk(idx.methods[f.Sel.Name])
					} else {
						calls[x.Name+"."+f.Sel.Name] = true
					}
				case *ast.SelectorExpr:
					if id, ok := x.X.(*ast.Ident); ok && id.Name == "w" && x.Sel.Name == "sandbox" && f.Sel.Name == "Run" {
						calls["w.sandbox.Run"] = true
						// The closure handed to the sandbox is the work it isolates: what it calls is
						// not a call the handler makes in the runner process.
						return false
					}
				}
			}
			return true
		})
	}
	walk(fn)
	return calls
}

// TestJobIsolation_EveryJobTypeHasAnEntry: the table and the job-type enum agree, both ways.
func TestJobIsolation_EveryJobTypeHasAnEntry(t *testing.T) {
	for _, jt := range types.AllJobTypes {
		e, ok := jobIsolation[jt]
		if !ok {
			t.Errorf("job type %s has no jobIsolation entry: say whether it runs through the sandbox, or why it need not", jt)
			continue
		}
		if !e.Sandboxed && strings.TrimSpace(e.InProcessReason) == "" {
			t.Errorf("job type %s runs in process with no stated reason", jt)
		}
	}
	if len(jobIsolation) != len(types.AllJobTypes) {
		t.Errorf("jobIsolation has %d entries for %d job types", len(jobIsolation), len(types.AllJobTypes))
	}
}

// TestJobIsolation_HandlersMatchTheTable holds each dispatched handler to its entry: a sandboxed one
// reaches w.sandbox.Run, and no handler reaches any of forbiddenInProcess outside the work it hands
// to the sandbox.
func TestJobIsolation_HandlersMatchTheTable(t *testing.T) {
	idx := loadPkgIndex(t)
	handlers := dispatchedHandlers(t, idx)
	if len(handlers) < len(types.AllJobTypes) {
		t.Fatalf("derived %d job-type handlers from executeJob for %d job types: %v", len(handlers), len(types.AllJobTypes), handlers)
	}
	names := make([]string, 0, len(handlers))
	for k := range handlers {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, constName := range names {
		handler := handlers[constName]
		jt := types.JobType("")
		for _, v := range types.AllJobTypes {
			if "JobType"+jobTypeConstSuffix(v) == constName {
				jt = v
			}
		}
		if jt == "" {
			t.Errorf("executeJob dispatches %s, which is not a job type in types.AllJobTypes", constName)
			continue
		}
		fn := idx.methods[handler]
		if fn == nil {
			t.Errorf("%s dispatches to (*Runner).%s, which this guard could not find", jt, handler)
			continue
		}
		calls := reach(idx, fn)
		entry := jobIsolation[jt]
		if entry.Sandboxed && !calls["w.sandbox.Run"] {
			t.Errorf("%s is recorded as sandboxed, but %s never reaches w.sandbox.Run", jt, handler)
		}
		// Sandboxed or not, nothing forbidden may run OUTSIDE the closure handed to the sandbox.
		for c := range calls {
			for _, bad := range forbiddenInProcess {
				if strings.HasPrefix(c, bad) {
					t.Errorf("%s: %s reaches %s in the runner process, outside the sandbox", jt, handler, c)
				}
			}
		}
	}
}

// jobTypeConstSuffix turns "MINT_KUBECONFIG" into "MintKubeconfig", the generator's constant naming.
func jobTypeConstSuffix(v types.JobType) string {
	var b strings.Builder
	for _, part := range strings.Split(strings.ToLower(string(v)), "_") {
		if part == "" {
			continue
		}
		b.WriteString(strings.ToUpper(part[:1]) + part[1:])
	}
	return b.String()
}

// TestJobIsolation_GuardSeesAViolation proves the walk is not vacuous: it finds the sandbox in a
// handler known to use it, and finds a forbidden start in the function the allowlist exempts when
// that function is walked directly.
func TestJobIsolation_GuardSeesAViolation(t *testing.T) {
	idx := loadPkgIndex(t)
	if !reach(idx, idx.methods["executeDeploy"])["w.sandbox.Run"] {
		t.Error("the walk does not see executeDeploy's w.sandbox.Run")
	}
	kc := idx.funcs["kubectlCommand"]
	if kc == nil {
		t.Fatal("no kubectlCommand")
	}
	saved := allowedProcessStarters
	allowedProcessStarters = map[string]bool{}
	defer func() { allowedProcessStarters = saved }()
	if !reach(idx, kc)["exec.CommandContext"] {
		t.Error("the walk does not see the exec.CommandContext in kubectlCommand")
	}
}

// TestJobIsolation_StateOutputsReadStartsNoProcess holds the state read that probe, build and the
// kubeconfig mint make in the runner process to what their jobIsolation reasons say: it decodes the
// state document and runs no OpenTofu. It parses provisioner.ReadStateOutputs and the
// cloud.HTTPBackendConfig.ReadOutputs it calls (other packages, so the walk above does not reach
// them): the first must call ReadOutputs and nothing from tofu, exec or the engine builder; the
// file holding the second must not import os/exec or the tofu package.
func TestJobIsolation_StateOutputsReadStartsNoProcess(t *testing.T) {
	core := filepath.Join("..", "..", "..", "..", "packages", "core")
	fset := token.NewFileSet()

	probe, err := parser.ParseFile(fset, filepath.Join(core, "provisioner", "probe.go"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var fn *ast.FuncDecl
	for _, d := range probe.Decls {
		if fd, ok := d.(*ast.FuncDecl); ok && fd.Recv == nil && fd.Name.Name == "ReadStateOutputs" {
			fn = fd
		}
	}
	if fn == nil {
		t.Fatal("provisioner.ReadStateOutputs not found — this guard reads nothing")
	}
	callsReadOutputs := false
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		switch f := call.Fun.(type) {
		case *ast.SelectorExpr:
			if f.Sel.Name == "ReadOutputs" {
				callsReadOutputs = true
			}
			if id, ok := f.X.(*ast.Ident); ok && (id.Name == "tofu" || id.Name == "exec") {
				t.Errorf("ReadStateOutputs calls %s.%s: the state read must start no process", id.Name, f.Sel.Name)
			}
		case *ast.Ident:
			if strings.Contains(f.Name, "Tofu") {
				t.Errorf("ReadStateOutputs calls %s: the state read must not build an OpenTofu CLI", f.Name)
			}
		}
		return true
	})
	if !callsReadOutputs {
		t.Error("ReadStateOutputs no longer reads the state document through HTTPBackendConfig.ReadOutputs")
	}

	outputsFile, err := parser.ParseFile(fset, filepath.Join(core, "cloud", "http_backend_outputs.go"), nil, parser.ImportsOnly)
	if err != nil {
		t.Fatal(err)
	}
	for _, imp := range outputsFile.Imports {
		if p := strings.Trim(imp.Path.Value, `"`); p == "os/exec" || strings.HasSuffix(p, "/core/tofu") {
			t.Errorf("cloud/http_backend_outputs.go imports %s: the state read must start no process", p)
		}
	}
}

// TestJobIsolation_KubeaccessStaysOutOfStages: the kubeconfig mint's endpoint classifier and dial
// guard (packages/core/kubeaccess) resolve names themselves, which a stage behind the per-job egress
// proxy cannot do. That is safe only while kubeaccess runs in the runner process alone: this fails if
// any non-test file outside the mint's own imports it.
func TestJobIsolation_KubeaccessStaysOutOfStages(t *testing.T) {
	root := filepath.Join("..", "..", "..", "..")
	fset := token.NewFileSet()
	for _, dir := range []string{filepath.Join(root, "apps", "runner"), filepath.Join(root, "packages", "core")} {
		err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") ||
				strings.Contains(p, string(filepath.Separator)+"kubeaccess"+string(filepath.Separator)) {
				return nil
			}
			f, err := parser.ParseFile(fset, p, nil, parser.ImportsOnly)
			if err != nil {
				return err
			}
			for _, imp := range f.Imports {
				if strings.HasSuffix(strings.Trim(imp.Path.Value, `"`), "/core/kubeaccess") &&
					!strings.HasPrefix(filepath.Base(p), "kubeconfig_mint") {
					t.Errorf("%s imports kubeaccess: only the in-process kubeconfig mint may", p)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}
