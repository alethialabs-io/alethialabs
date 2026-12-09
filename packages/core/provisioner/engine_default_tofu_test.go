// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// requireDefaultTofu skips unless a real `tofu` on PATH is exactly the default engine.
//
// Since IAC-P2d the provisioner resolves an engine per job and ensureBinary takes a PATH `tofu`
// only when it is exactly that version; these modules carry no constraint, so they resolve to the
// default. A developer's machine with another OpenTofu therefore skips. CI installs exactly the
// default (ci.yml TOFU_VERSION, which the compat couplings drift test holds equal to
// tofu.DefaultIaCVersion), so CI always runs these tests.
func requireDefaultTofu(t *testing.T) {
	t.Helper()
	path, err := exec.LookPath("tofu")
	if err != nil {
		t.Skip("tofu not on PATH — skipping (bare CI without OpenTofu)")
	}
	out, err := exec.Command(path, "version", "-json").Output()
	var v struct {
		TerraformVersion string `json:"terraform_version"`
	}
	if err != nil || json.Unmarshal(out, &v) != nil || !tofu.SameVersion(v.TerraformVersion, tofu.DefaultIaCVersion) {
		t.Skipf("the tofu on PATH is %q, not the default %s — skipping", v.TerraformVersion, tofu.DefaultIaCVersion)
	}
}

// writePlanArchive writes a plan file in the layout `tofu plan -out` produces, its state snapshot
// recording release v.
func writePlanArchive(t *testing.T, v string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range map[string]string{
		"tfplan":  "x",
		"tfstate": `{"version":4,"terraform_version":"` + v + `","serial":0,"lineage":"","outputs":{},"resources":[]}`,
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(w, body); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "tofu.plan.out")
	if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// TestNewEnvironmentTofuCLI covers the provisioner's half of the resolver (IAC-P2d): an
// environment's selection reaches tofu.Resolve, projects.iac_version does not, and an apply of a
// saved plan runs the plan's engine instead of resolving again.
func TestNewEnvironmentTofuCLI(t *testing.T) {
	provFakeTofu(t, provTofuScript)
	t.Setenv(tofu.EngineDirEnv, t.TempDir())
	t.Setenv(tofu.EngineCacheDirEnv, t.TempDir())
	def := tofu.DefaultIaCVersion

	t.Run("the pin decides and iac_version is ignored", func(t *testing.T) {
		pin := def
		vc := &types.ProjectConfig{IacVersion: "1.9.0", IacEngine: &types.EngineSelection{Pin: &pin}}
		var log bytes.Buffer
		cli, err := newEnvironmentTofuCLI(context.Background(), vc, t.TempDir(), "", &log, &log)
		if err != nil {
			t.Fatalf("newEnvironmentTofuCLI: %v", err)
		}
		if eng := cli.Engine(); eng.Step != tofu.StepPin || eng.Resolved != def || eng.Reason != "pinned on this environment" {
			t.Fatalf("engine = %+v", eng)
		}
	})

	t.Run("a pre-P2 snapshot resolves the default", func(t *testing.T) {
		cli, err := newEnvironmentTofuCLI(context.Background(), &types.ProjectConfig{IacVersion: "1.9.0"}, t.TempDir(), "", io.Discard, io.Discard)
		if err != nil {
			t.Fatalf("newEnvironmentTofuCLI: %v", err)
		}
		if eng := cli.Engine(); eng.Step != tofu.StepDefault || eng.Resolved != def {
			t.Fatalf("engine = %+v", eng)
		}
	})

	t.Run("an apply of a saved plan runs the plan's engine", func(t *testing.T) {
		last := "1.12.13" // the plan decides; the hold is not consulted
		vc := &types.ProjectConfig{IacEngine: &types.EngineSelection{LastApplied: &last}}
		cli, err := newEnvironmentTofuCLI(context.Background(), vc, t.TempDir(), writePlanArchive(t, def), io.Discard, io.Discard)
		if err != nil {
			t.Fatalf("newEnvironmentTofuCLI: %v", err)
		}
		if eng := cli.Engine(); eng.Step != tofu.StepPlan || eng.Resolved != def || eng.Reason != "from the plan this apply carries out" {
			t.Fatalf("engine = %+v", eng)
		}
	})

	t.Run("a plan written by an engine this runner lacks is refused, never applied on another", func(t *testing.T) {
		t.Setenv("ALETHIA_ENGINE_SOURCE", "baked-only") // no download: a unit test never fetches an engine
		_, err := newEnvironmentTofuCLI(context.Background(), &types.ProjectConfig{}, t.TempDir(), writePlanArchive(t, "1.12.13"), io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "OpenTofu 1.12.13 is not available on this runner: it is not baked into the image") ||
			!strings.Contains(err.Error(), "ALETHIA_ENGINE_SOURCE=baked-only does not allow downloading it") {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("an unreadable plan falls back to resolving, and says so", func(t *testing.T) {
		enc := filepath.Join(t.TempDir(), "enc.plan")
		if err := os.WriteFile(enc, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		var log bytes.Buffer
		cli, err := newEnvironmentTofuCLI(context.Background(), &types.ProjectConfig{}, t.TempDir(), enc, &log, &log)
		if err != nil {
			t.Fatalf("newEnvironmentTofuCLI: %v", err)
		}
		if cli.Engine().Step != tofu.StepDefault || !strings.Contains(log.String(), "could not be read") {
			t.Fatalf("engine %+v, log %q", cli.Engine(), log.String())
		}
	})

	t.Run("a BYO module that no release can run is blocked at the inline gate", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "versions.tofu"), []byte("terraform {\n  required_version = \">= 9.0.0\"\n}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		err := scanByoIacFailClosed(dir, io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "[engine_unsatisfiable] versions.tofu") {
			t.Fatalf("err = %v", err)
		}
	})
}
