// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"archive/zip"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// testNow is the resolver's clock in these tests: 1.11 (ended 2026-08-01) is past support,
// 1.12 and 1.13 are not.
var testNow = time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)

// testCatalog is a fixed catalog shaped like the shipped one, so the tests do not move when
// matrix.json does.
func testCatalog() compat.EngineCatalog {
	return compat.EngineCatalog{
		ID:      "opentofu",
		Default: "1.13.11",
		Minors: []compat.EngineMinor{
			{Minor: "1.13", Latest: "1.13.11", SupportEnds: "2027-08-01", Supported: true, Baked: true},
			{Minor: "1.12", Latest: "1.12.13", SupportEnds: "2027-02-01"},
			{Minor: "1.11", Latest: "1.11.14", SupportEnds: "2026-08-01"},
			{Minor: "1.9", Latest: "1.9.4", SupportEnds: "2026-05-14"},
			{Minor: "1.6", Latest: "1.6.3", SupportEnds: "2025-01-09"},
		},
	}
}

// module writes files into a fresh module directory.
func module(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// sel builds an EngineSelection; "" means null.
func sel(pin, last string) *types.EngineSelection {
	s := &types.EngineSelection{}
	if pin != "" {
		s.Pin = &pin
	}
	if last != "" {
		s.LastApplied = &last
	}
	return s
}

// resolve runs Resolve over the module with the test catalog and clock.
func resolve(t *testing.T, dir string, s *types.EngineSelection) (Resolution, error) {
	t.Helper()
	return Resolve(ResolveInput{ModuleDir: dir, DisplayDir: "infra", Selection: s, Catalog: testCatalog(), Now: testNow})
}

// mustResolve is resolve that fails the test on a refusal.
func mustResolve(t *testing.T, dir string, s *types.EngineSelection) Resolution {
	t.Helper()
	res, err := resolve(t, dir, s)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	return res
}

// refusal asserts Resolve refused with code and returns the error.
func refusal(t *testing.T, dir string, s *types.EngineSelection, code string) *ResolveError {
	t.Helper()
	_, err := resolve(t, dir, s)
	var re *ResolveError
	if !errors.As(err, &re) {
		t.Fatalf("Resolve err = %v, want a *ResolveError %s", err, code)
	}
	if re.Code != code {
		t.Fatalf("Resolve code = %s (%s), want %s", re.Code, re.Message, code)
	}
	return re
}

const versionsTofu = `terraform {
  required_version = "~> 1.12.0"
}
`

// TestResolve_Precedence covers each step choosing, and each earlier step outranking the later
// ones (§2.2).
func TestResolve_Precedence(t *testing.T) {
	full := map[string]string{VersionFileName: "1.12.13\n", "versions.tofu": versionsTofu}

	t.Run("1 pin beats the version file and the constraint", func(t *testing.T) {
		res := mustResolve(t, module(t, full), sel("1.13.11", ""))
		if res.Step != StepPin || res.Resolved != "1.13.11" || res.Reason != "pinned on this environment" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("2 the version file beats the constraint", func(t *testing.T) {
		res := mustResolve(t, module(t, full), nil)
		if res.Step != StepVersionFile || res.Resolved != "1.12.13" || res.Reason != "from .opentofu-version in infra" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("2 the version file accepts a leading v and whitespace", func(t *testing.T) {
		res := mustResolve(t, module(t, map[string]string{VersionFileName: "  v1.12.13 \n"}), nil)
		if res.Resolved != "1.12.13" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("3 required_version beats the default", func(t *testing.T) {
		res := mustResolve(t, module(t, map[string]string{"versions.tofu": versionsTofu}), nil)
		want := `from required_version "~> 1.12.0" in versions.tofu: newest allowed is 1.12.13`
		if res.Step != StepRequiredVersion || res.Resolved != "1.12.13" || res.Reason != want {
			t.Fatalf("got %+v, want reason %q", res, want)
		}
	})
	t.Run("4 the default for a never-applied environment", func(t *testing.T) {
		res := mustResolve(t, module(t, map[string]string{"main.tf": "# nothing\n"}), nil)
		if res.Step != StepDefault || res.Resolved != "1.13.11" || res.Reason != "Alethia's default for new environments" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("4 held for an applied environment, never moved to the default", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("", "1.12.13"))
		want := "the engine that last applied this environment; Alethia's default is now 1.13.11"
		if res.Step != StepHeld || res.Resolved != "1.12.13" || res.Reason != want {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("4 held on the default names no second clause", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("", "1.13.11"))
		if res.Reason != "the engine that last applied this environment" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("a pre-P2 snapshot (nil selection) still reads the module", func(t *testing.T) {
		res := mustResolve(t, module(t, map[string]string{"versions.tofu": versionsTofu}), nil)
		if res.Step != StepRequiredVersion {
			t.Fatalf("got %+v", res)
		}
	})
}

// TestResolve_RequiredVersionReading covers how step 3 reads a module, as OpenTofu does (§2.2,
// and §10 O8 as upstream v1.12/v1.13 implement it).
func TestResolve_RequiredVersionReading(t *testing.T) {
	t.Run("a .tofu file shadows the .tf file of the same basename", func(t *testing.T) {
		dir := module(t, map[string]string{
			"versions.tf":   "terraform {\n  required_version = \"~> 1.5.0\"\n}\n",
			"versions.tofu": versionsTofu,
		})
		if res := mustResolve(t, dir, nil); res.Resolved != "1.12.13" {
			t.Fatalf("got %+v, want the .tofu constraint", res)
		}
	})
	t.Run("a Terraform-only .tf constraint does not bind OpenTofu 1.12 and later", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tf": "terraform {\n  required_version = \"~> 1.5.0\"\n}\n"})
		res := mustResolve(t, dir, nil)
		if res.Resolved != "1.13.11" || !strings.Contains(res.Reason, "ignore required_version in .tf files") {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("a .tf constraint binds releases before 1.12", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tf": "terraform {\n  required_version = \"< 1.12.0\"\n}\n"})
		// 1.13.11 ignores it; the newest supported admitted release is still 1.13.11.
		if res := mustResolve(t, dir, nil); res.Resolved != "1.13.11" {
			t.Fatalf("got %+v", res)
		}
		// But an environment held on 1.11.14 keeps it only because the .tf constraint admits it.
		if res := mustResolve(t, dir, sel("", "1.11.14")); res.Resolved != "1.11.14" || !strings.Contains(res.Reason, "keeps 1.11.14") {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("the language block and required_version intersect", func(t *testing.T) {
		dir := module(t, map[string]string{
			"lang.tf":       "language {\n  compatible_with {\n    opentofu = \">= 1.12.0\"\n  }\n}\n",
			"versions.tofu": "terraform {\n  required_version = \"< 1.13.0\"\n}\n",
		})
		res := mustResolve(t, dir, nil)
		if res.Resolved != "1.12.13" {
			t.Fatalf("got %+v, want the newest release both admit", res)
		}
		if !strings.Contains(res.Reason, `">= 1.12.0, < 1.13.0"`) || !strings.Contains(res.Reason, "lang.tf, versions.tofu") {
			t.Fatalf("reason %q does not name both constraints and files", res.Reason)
		}
	})
	t.Run("a language block excludes every release before 1.12", func(t *testing.T) {
		dir := module(t, map[string]string{"lang.tf": "language {\n  compatible_with {\n    opentofu = \"< 1.12.0\"\n  }\n}\n"})
		refusal(t, dir, nil, CodeEngineUnsatisfiable)
	})
	t.Run("an override file's required_version replaces the others before 1.12", func(t *testing.T) {
		dir := module(t, map[string]string{
			"versions.tf":   "terraform {\n  required_version = \"< 1.10.0\"\n}\n",
			"x_override.tf": "terraform {\n  required_version = \">= 1.11.0\"\n}\n",
		})
		if res := mustResolve(t, dir, sel("", "1.11.14")); res.Resolved != "1.11.14" || res.Step != StepRequiredVersion {
			t.Fatalf("got %+v, want 1.11.14 held under the override's constraint", res)
		}
	})
	t.Run("an exact required_version names its release", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \"1.12.5\"\n}\n"})
		if res := mustResolve(t, dir, nil); res.Resolved != "1.12.5" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("supported minors are tried before unsupported ones", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 1.6.0\"\n}\n"})
		if res := mustResolve(t, dir, nil); res.Resolved != "1.13.11" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("child modules are not read", func(t *testing.T) {
		dir := module(t, nil)
		if err := os.MkdirAll(filepath.Join(dir, "modules", "x"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "modules", "x", "v.tofu"), []byte(versionsTofu), 0o600); err != nil {
			t.Fatal(err)
		}
		if res := mustResolve(t, dir, nil); res.Step != StepDefault {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("a non-literal required_version contributes nothing", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = var.v\n}\n"})
		if res := mustResolve(t, dir, nil); res.Step != StepDefault {
			t.Fatalf("got %+v", res)
		}
	})
}

// TestResolve_Ratchet covers the raise and the one refusal the ratchet causes (§3.4).
func TestResolve_Ratchet(t *testing.T) {
	t.Run("a pin below last_applied is raised, never refused, never run lower", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("1.12.13", "1.13.11"))
		if res.Requested != "1.12.13" || res.Resolved != "1.13.11" || !res.Raised || res.Step != StepPin {
			t.Fatalf("got %+v", res)
		}
		want := "pinned on this environment — raised from 1.12.13: this environment was last applied with 1.13.11, and Alethia never applies an older engine"
		if res.Reason != want {
			t.Fatalf("reason %q, want %q", res.Reason, want)
		}
		last := res.Warnings[len(res.Warnings)-1]
		if last.Code != WarnEngineRaised || last.Level != LevelNotice || !strings.Contains(last.Message, "Asked for OpenTofu 1.12.13; running 1.13.11") {
			t.Fatalf("warnings %+v, want the engine_raised notice", res.Warnings)
		}
	})
	t.Run("a version file below last_applied is raised", func(t *testing.T) {
		res := mustResolve(t, module(t, map[string]string{VersionFileName: "1.12.13"}), sel("", "1.13.11"))
		if res.Resolved != "1.13.11" || !res.Raised || res.Step != StepVersionFile {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("a pin above last_applied is an opt-in, not a raise", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("1.13.11", "1.12.13"))
		if res.Resolved != "1.13.11" || res.Raised {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("required_version keeps last_applied when it admits it", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 1.12.0\"\n}\n"})
		res := mustResolve(t, dir, sel("", "1.12.13"))
		want := `from required_version ">= 1.12.0" in versions.tofu: keeps 1.12.13, the engine that last applied this environment`
		if res.Resolved != "1.12.13" || res.Raised || res.Reason != want {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("required_version that raised the floor moves the environment up", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 1.13.0\"\n}\n"})
		if res := mustResolve(t, dir, sel("", "1.12.13")); res.Resolved != "1.13.11" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("required_version that excludes last_applied and everything above it is refused", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": versionsTofu})
		re := refusal(t, dir, sel("", "1.13.11"), CodeEngineRatchetConflict)
		want := `This environment was last applied with OpenTofu 1.13.11, and required_version "~> 1.12.0" in versions.tofu allows no version at or above it.`
		if !strings.HasPrefix(re.Message, want) || re.File != "versions.tofu" {
			t.Fatalf("message %q (file %q), want prefix %q", re.Message, re.File, want)
		}
	})
}

// TestResolve_Refusals covers the refusals other than the ratchet's (§2.6).
func TestResolve_Refusals(t *testing.T) {
	t.Run("an unsatisfiable constraint names the file and the fix", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 2.0.0\"\n}\n"})
		re := refusal(t, dir, nil, CodeEngineUnsatisfiable)
		for _, want := range []string{`No OpenTofu release satisfies required_version ">= 2.0.0" in versions.tofu.`, "The newest OpenTofu Alethia knows is 1.13.11.", "add a .tofu file"} {
			if !strings.Contains(re.Message, want) {
				t.Errorf("message %q lacks %q", re.Message, want)
			}
		}
	})
	t.Run("an invalid constraint is refused with its file", func(t *testing.T) {
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \"banana\"\n}\n"})
		if re := refusal(t, dir, nil, CodeEngineUnsatisfiable); re.File != "versions.tofu" {
			t.Fatalf("file %q", re.File)
		}
	})
	for _, content := range []string{"latest", "1.12", "~> 1.12.0", "1.12.13\n1.13.11"} {
		t.Run("version file "+content, func(t *testing.T) {
			re := refusal(t, module(t, map[string]string{VersionFileName: content}), nil, CodeEngineVersionFile)
			if !strings.Contains(re.Message, ".opentofu-version in infra must hold one exact OpenTofu version, such as 1.13.11.") {
				t.Fatalf("message %q", re.Message)
			}
		})
	}
	t.Run("a denied pin is refused", func(t *testing.T) {
		cat := testCatalog()
		cat.Deny = []compat.EngineRule{{Versions: "= 1.12.13", Reason: "It corrupts state on apply"}}
		_, err := Resolve(ResolveInput{ModuleDir: module(t, nil), Selection: sel("1.12.13", ""), Catalog: cat, Now: testNow})
		var re *ResolveError
		if !errors.As(err, &re) || re.Code != CodeEngineDenied ||
			re.Message != "OpenTofu 1.12.13 is refused: It corrupts state on apply. Choose another version; Alethia's default is 1.13.11." {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("a denied candidate is skipped by step 3", func(t *testing.T) {
		cat := testCatalog()
		cat.Deny = []compat.EngineRule{{Versions: "= 1.13.11", Reason: "broken"}}
		dir := module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 1.12.0\"\n}\n"})
		res, err := Resolve(ResolveInput{ModuleDir: dir, Catalog: cat, Now: testNow})
		if err != nil || res.Resolved != "1.12.13" {
			t.Fatalf("res %+v err %v, want the next admitted release", res, err)
		}
	})
	t.Run("a malformed pin is refused", func(t *testing.T) {
		refusal(t, module(t, nil), sel("1.12", ""), CodeEnginePin)
	})
}

// TestResolve_Warnings covers the non-blocking findings (§4.1): none of them refuses.
func TestResolve_Warnings(t *testing.T) {
	codes := func(ws []EngineWarning) string {
		var out []string
		for _, w := range ws {
			out = append(out, w.Code+"/"+w.Level)
		}
		return strings.Join(out, ",")
	}
	t.Run("past end of support", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("1.11.14", ""))
		if codes(res.Warnings) != "engine_eol/warning" ||
			res.Warnings[0].Message != "OpenTofu 1.11.14 is past upstream support: the 1.11 line ended on 2026-08-01. It runs, but it no longer gets fixes. Alethia's default is 1.13.11." {
			t.Fatalf("warnings %+v", res.Warnings)
		}
	})
	t.Run("an unlisted minor", func(t *testing.T) {
		res := mustResolve(t, module(t, nil), sel("1.14.0", ""))
		if codes(res.Warnings) != "engine_unlisted/warning" {
			t.Fatalf("warnings %+v", res.Warnings)
		}
	})
	t.Run("flagged", func(t *testing.T) {
		cat := testCatalog()
		cat.Flagged = []compat.EngineRule{{Versions: ">= 1.12.0, < 1.12.14", Reason: "A security advisory affects this release.", FixedIn: "1.12.14"}}
		res, err := Resolve(ResolveInput{ModuleDir: module(t, nil), Selection: sel("1.12.13", ""), Catalog: cat, Now: testNow})
		if err != nil || codes(res.Warnings) != "engine_flagged/warning" ||
			res.Warnings[0].Message != "OpenTofu 1.12.13 is flagged: A security advisory affects this release. It runs. Use 1.12.14 or later." {
			t.Fatalf("res %+v err %v", res, err)
		}
	})
	t.Run("the default carries none", func(t *testing.T) {
		if res := mustResolve(t, module(t, nil), nil); len(res.Warnings) != 0 {
			t.Fatalf("warnings %+v", res.Warnings)
		}
	})
}

// TestCheckModuleEngine covers the scan-time half (§2.6): a module no OpenTofu can run is an
// error finding; a module any release can run, or one that only an environment could make
// conflict, is not.
func TestCheckModuleEngine(t *testing.T) {
	cat := testCatalog()
	t.Run("unsatisfiable", func(t *testing.T) {
		got := CheckModuleEngine(module(t, map[string]string{"versions.tofu": "terraform {\n  required_version = \">= 9.0.0\"\n}\n"}), cat)
		if len(got) != 1 || got[0].Severity != "error" || got[0].Rule != CodeEngineUnsatisfiable || got[0].File != "versions.tofu" {
			t.Fatalf("findings %+v", got)
		}
	})
	t.Run("a bad version file", func(t *testing.T) {
		got := CheckModuleEngine(module(t, map[string]string{VersionFileName: "latest"}), cat)
		if len(got) != 1 || got[0].Rule != CodeEngineVersionFile || got[0].File != VersionFileName {
			t.Fatalf("findings %+v", got)
		}
	})
	t.Run("a runnable module", func(t *testing.T) {
		if got := CheckModuleEngine(module(t, map[string]string{"versions.tofu": versionsTofu}), cat); len(got) != 0 {
			t.Fatalf("findings %+v", got)
		}
	})
}

// TestFromPlan covers the apply that carries out a saved plan (§2.5).
func TestFromPlan(t *testing.T) {
	res, err := FromPlan("1.12.13", "job-1", testCatalog(), testNow)
	if err != nil || res.Step != StepPlan || res.Resolved != "1.12.13" || res.Reason != "from the plan this apply carries out (job job-1)" {
		t.Fatalf("res %+v err %v", res, err)
	}
	if res, _ := FromPlan("1.12.13", "", testCatalog(), testNow); res.Reason != "from the plan this apply carries out" {
		t.Fatalf("reason %q", res.Reason)
	}
	if _, err := FromPlan("garbage", "", testCatalog(), testNow); err == nil {
		t.Fatal("a non-version plan engine was accepted")
	}
}

// TestPlanFileEngine reads the release that wrote a plan file from its embedded state snapshot,
// in the layout a real `tofu plan -out` writes (tfplan, tfstate, tfstate-prev, tfconfig/…).
func TestPlanFileEngine(t *testing.T) {
	write := func(t *testing.T, members map[string]string) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "tofu.plan.out")
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(f)
		for name, body := range members {
			w, err := zw.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write([]byte(body)); err != nil {
				t.Fatal(err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		return p
	}
	plan := write(t, map[string]string{
		"tfplan":       "\x08\x01",
		"tfstate":      `{"version":4,"terraform_version":"1.12.3","serial":0,"lineage":"","outputs":{},"resources":[]}`,
		"tfstate-prev": `{"version":4,"terraform_version":"1.12.3"}`,
	})
	if v, err := PlanFileEngine(plan); err != nil || v != "1.12.3" {
		t.Fatalf("PlanFileEngine = %q, %v", v, err)
	}
	if _, err := PlanFileEngine(write(t, map[string]string{"tfplan": "x"})); err == nil {
		t.Fatal("a plan without a state snapshot was read")
	}
	notZip := filepath.Join(t.TempDir(), "enc.plan")
	if err := os.WriteFile(notZip, []byte(`{"encrypted":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PlanFileEngine(notZip); err == nil {
		t.Fatal("an encrypted (non-zip) plan was read")
	}
}

// TestResolve_EdgeBranches covers the refusals and fallbacks a well-formed module never reaches.
func TestResolve_EdgeBranches(t *testing.T) {
	t.Run("a malformed last_applied is refused rather than guessed", func(t *testing.T) {
		refusal(t, module(t, nil), sel("", "1.13"), CodeEnginePin)
	})
	t.Run("a module directory that cannot be read is refused", func(t *testing.T) {
		refusal(t, filepath.Join(t.TempDir(), "absent"), nil, CodeEngineUnsatisfiable)
	})
	t.Run("a file that does not parse is left to tofu and the static gate", func(t *testing.T) {
		dir := module(t, map[string]string{"broken.tf": "terraform {", "versions.tofu": versionsTofu})
		if res := mustResolve(t, dir, nil); res.Resolved != "1.12.13" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("an empty module dir input reads nothing", func(t *testing.T) {
		res, err := Resolve(ResolveInput{Catalog: testCatalog(), Now: testNow})
		if err != nil || res.Step != StepDefault {
			t.Fatalf("res %+v err %v", res, err)
		}
	})
	t.Run("a denied plan engine is refused", func(t *testing.T) {
		cat := testCatalog()
		cat.Deny = []compat.EngineRule{{Versions: "= 1.12.13", Reason: "broken"}}
		if _, err := FromPlan("1.12.13", "", cat, testNow); err == nil {
			t.Fatal("a denied plan engine was accepted")
		}
	})
	t.Run("a held engine that is denied is refused", func(t *testing.T) {
		cat := testCatalog()
		cat.Deny = []compat.EngineRule{{Versions: "= 1.12.13", Reason: "broken."}}
		_, err := Resolve(ResolveInput{ModuleDir: module(t, nil), Selection: sel("", "1.12.13"), Catalog: cat, Now: testNow})
		var re *ResolveError
		if !errors.As(err, &re) || re.Code != CodeEngineDenied || !strings.Contains(re.Message, "refused: broken. Choose") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("CheckModuleEngine names the module when no file is to blame", func(t *testing.T) {
		got := CheckModuleEngine(filepath.Join(t.TempDir(), "absent"), testCatalog())
		if len(got) != 1 || got[0].File != "." {
			t.Fatalf("findings %+v", got)
		}
	})
	t.Run("an empty catalog reports its default as the newest known", func(t *testing.T) {
		if got := newestKnown(compat.EngineCatalog{Default: "1.13.11"}); got != "1.13.11" {
			t.Fatalf("newestKnown = %q", got)
		}
		if got := ensureSentence(""); got != "" {
			t.Fatalf("ensureSentence(\"\") = %q", got)
		}
	})
	t.Run("the engine cache needs a setting or a home directory", func(t *testing.T) {
		t.Setenv(EngineCacheDirEnv, "")
		t.Setenv("HOME", "")
		t.Setenv("USERPROFILE", "")
		if got := engineCacheDir(); got != "" {
			t.Fatalf("engineCacheDir = %q, want none", got)
		}
		t.Setenv(EngineCacheDirEnv, "/srv/engines")
		if got := engineCacheDir(); got != "/srv/engines" {
			t.Fatalf("engineCacheDir = %q", got)
		}
	})
}

// TestPlanFileEngine_MalformedSnapshots covers a plan archive whose state snapshot cannot say
// which release wrote it.
func TestPlanFileEngine_MalformedSnapshots(t *testing.T) {
	for name, body := range map[string]string{
		"not json":        "{",
		"not a version":   `{"terraform_version":"latest"}`,
		"version missing": `{"version":4}`,
	} {
		t.Run(name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "plan")
			f, err := os.Create(p)
			if err != nil {
				t.Fatal(err)
			}
			zw := zip.NewWriter(f)
			w, _ := zw.Create("tfstate")
			_, _ = w.Write([]byte(body))
			if err := zw.Close(); err != nil {
				t.Fatal(err)
			}
			_ = f.Close()
			if _, err := PlanFileEngine(p); err == nil {
				t.Fatal("a snapshot without a usable version was read")
			}
		})
	}
}
