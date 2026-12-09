// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package compat_test

// This test formalizes the 7 version couplings that used to live only as scattered
// code comments (#1214, epic #1186). Each coupling has ONE source of truth —
// packages/core/compat/matrix.json — and this test fails loudly the moment a live
// value (a Go const, a Dockerfile ARG, or a Hetzner template literal) drifts from
// it. Two kinds of assertion:
//
//   1. Identity — the live version is a version the matrix RECORDS (m.Release /
//      static_couplings). The runtime engine reports an unrecorded version as
//      not_evaluable, never fail, so this existence check is what actually catches
//      "bumped the template/const but not the matrix (or vice-versa)".
//   2. Consistency — the enabled component set, evaluated at the pinned Kubernetes
//      version through the SHIPPED engine (compat.Evaluate), yields no fail. This
//      dogfoods the exact path #1215 (apply gate) and #1218 (config warn) take.
//
// The Go consts are imported (a rename breaks the build — loud by construction);
// the Dockerfile ARGs and Hetzner .tf literals have no Go symbol, so they are
// scraped from the repo files named by the matrix itself.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// normVer strips a single leading "v" so "v0.10.39" and "0.10.39" compare equal —
// the matrix records bare semver; some Go consts / release tags carry the v.
func normVer(s string) string { return strings.TrimPrefix(strings.TrimSpace(s), "v") }

// repoRoot walks up from the test's working directory to the monorepo root,
// identified by go.work. Returns "" when not in a monorepo checkout (the
// file-scraping assertions then skip rather than false-alarm).
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.work")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

// readRepoFile reads a repo-root-relative coupling source. A missing file is a hard
// failure: the coupling source was moved/renamed without updating the matrix +
// this test, which is itself the drift we exist to catch.
func readRepoFile(t *testing.T, root, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, rel))
	if err != nil {
		t.Fatalf("read coupling source %s: %v (source moved? update matrix.json + this test)", rel, err)
	}
	return string(b)
}

// firstMatch returns the first capture group of re in s, failing if the pattern is
// absent (the source's format changed and the coupling is no longer verifiable).
func firstMatch(t *testing.T, s, rel string, re *regexp.Regexp) string {
	t.Helper()
	m := re.FindStringSubmatch(s)
	if m == nil {
		t.Fatalf("pattern %s not found in %s (format changed? re-anchor this coupling)", re, rel)
	}
	return m[1]
}

// assertNoFail fails the test if any control in the report is a hard fail — the
// enabled set is incompatible with the pinned Kubernetes version.
func assertNoFail(t *testing.T, rep *compat.Report) {
	t.Helper()
	for _, c := range rep.Controls {
		if c.Status == compat.StatusFail {
			t.Errorf("compat control %s FAILED: %+v", c.ID, c.Findings)
		}
	}
}

// TestCouplingArgoCD locks the ArgoCD chart ↔ Kubernetes coupling (#1165): the
// installer's pinned chart version must be a recorded matrix release, and it must
// be compatible with the Kubernetes minor every project template defaults to.
func TestCouplingArgoCD(t *testing.T) {
	m := compat.MustLoad()
	ver := argocd.DefaultArgoChartVersion
	rel, ok := m.Release("argocd", ver)
	if !ok {
		t.Fatalf("matrix.json components[argocd] has no release %q — bump the matrix or the const in lockstep", ver)
	}
	if rel.K8sMin == "" {
		t.Errorf("argocd %s: matrix records no k8s_min; the #1165 floor (1.33) must be recorded", ver)
	}
	// Templates default to K8s 1.35 across every cloud (matrix k8s_cloud defaults).
	rep := compat.Evaluate(compat.Subject{
		K8sVersion: "1.35",
		Components: []compat.ComponentRef{{ID: "argocd", Version: ver}},
	})
	assertNoFail(t, rep)

	// ── The ArgoCD version is a product CONTRACT, not an implementation detail (#3126). ──
	//
	// The declared window and the release rows are two statements about the same thing, so hold
	// them to each other in BOTH directions: the shipped pin must be admitted, and every release
	// the matrix records as known-broken must be refused. Checking only the first would let the
	// floor be lowered past a release whose own note says it never converges.
	win, ok := m.SupportedWindow("argocd")
	if !ok {
		t.Fatal("matrix.json components[argocd] declares no `supported` window — the ArgoCD version is a product contract (#3126), and an undeclared window is not an open one: the live-cluster guard refuses everything without it")
	}
	label := compat.SemverLabel(win.AppVersionMin, win.AppVersionMax)

	// The pin's membership is proved THROUGH the recorded chart→app_version mapping, which is the
	// only thing that ever checks that mapping. A chart version and an app version are different
	// scales; conflating them is what #2717 cost.
	if rel.AppVersion == "" {
		t.Fatalf("argocd chart %s records no app_version, so nothing can place the shipped pin inside the support window %s", ver, label)
	}
	// StatusPass, not "!= StatusFail". not_evaluable is the vacuous answer this matrix exists to
	// refuse, and asserting merely-not-fail would accept an unparseable bound as a pass.
	if st, detail := compat.CheckSemverWindow(rel.AppVersion, win.AppVersionMin, win.AppVersionMax); st != compat.StatusPass {
		t.Errorf("shipped ArgoCD chart %s (app %s) is %s against the declared support window %s: %s — a pin outside the window it advertises is a contract that refuses its own product", ver, rel.AppVersion, st, label, detail)
	}

	comp, ok := m.Component("argocd")
	if !ok {
		t.Fatal("matrix.json has no `argocd` component at all")
	}
	unsupported := 0
	for _, r := range comp.Releases {
		if !r.Unsupported {
			continue
		}
		unsupported++
		if r.AppVersion == "" {
			t.Errorf("argocd chart %s is marked unsupported but records no app_version, so the window cannot be held to it", r.Version)
			continue
		}
		if st, _ := compat.CheckSemverWindow(r.AppVersion, win.AppVersionMin, win.AppVersionMax); st == compat.StatusPass {
			t.Errorf("the support window %s ADMITS chart %s (app %s), which this matrix records as unsupported: %q — the window may refuse a version we have measured as broken, but it must never ADMIT one", label, r.Version, r.AppVersion, r.Note)
		}
	}
	// Non-vacuity. With no unsupported row the loop above passes without comparing anything, and a
	// window that refuses nothing is a claim with no content.
	if unsupported == 0 {
		t.Error("no argocd release is marked `unsupported`, so the window-vs-rows check compared nothing — the matrix records two known-broken releases (v3.1.8 #2717, v2.11 #1165) and they must carry the flag")
	}
}

// TestStaticCouplings locks each build-time Go-const ↔ Dockerfile-ARG coupling: the
// live Go fallback const, the matrix static_couplings value, and the ARG baked into
// the runner image must all agree (modulo a leading "v"). Iterating the matrix's own
// static_couplings means adding one there forces a Go-const wiring here.
func TestStaticCouplings(t *testing.T) {
	m := compat.MustLoad()
	root := repoRoot(t)
	if root == "" {
		t.Skip("go.work not found; not in a monorepo checkout — skipping Dockerfile scrape")
	}

	// The live Go fallback const for each static-coupling id (imported → a rename
	// breaks the build). A coupling id with no entry here is flagged below.
	goConst := map[string]string{
		"tofu":      tofu.DefaultIaCVersion,
		"infracost": infracost.DefaultInfracostVersion,
	}

	for _, c := range m.StaticCouplings {
		t.Run(c.ID, func(t *testing.T) {
			live, wired := goConst[c.ID]
			if !wired {
				t.Fatalf("static coupling %q has no Go const wired in this test — add it to goConst", c.ID)
			}
			if normVer(live) != normVer(c.Value) {
				t.Errorf("Go const = %q, matrix static_couplings[%s].value = %q", live, c.ID, c.Value)
			}
			// The ARG baked into the runner image must match the matrix value too.
			df := readRepoFile(t, root, c.Dockerfile)
			argRe := regexp.MustCompile(`(?m)^ARG ` + regexp.QuoteMeta(c.DockerfileArg) + `=(\S+)`)
			arg := firstMatch(t, df, c.Dockerfile, argRe)
			if normVer(arg) != normVer(c.Value) {
				t.Errorf("%s ARG %s = %q, matrix value = %q", c.Dockerfile, c.DockerfileArg, arg, c.Value)
			}

			// And so must any CI workflow that gates an artifact on this version. A
			// workflow env is a THIRD copy, and until #1931 it was the one copy nothing
			// checked: .github/workflows/infra-templates.yml gated every project
			// template with OpenTofu 1.10.10 while the runner applied them with 1.9.0.
			// The two disagree on `||` short-circuiting, so the gate could not see a
			// whole class of plan-time failure — it was measuring a different engine.
			for _, w := range c.Workflows {
				got := workflowEnv(t, root, w.Path, w.EnvKey)
				if normVer(got) != normVer(c.Value) {
					t.Errorf("%s env %s = %q, matrix static_couplings[%s].value = %q — a gate must run the version the product ships, not a newer one",
						w.Path, w.EnvKey, got, c.ID, c.Value)
				}
			}

			// A documented exclusion is still a literal in a YAML file, so it is
			// drift-checked the same way. It must also differ from the coupled value —
			// an exclusion that has converged back onto it is dead weight the workflow
			// should drop, per its own retire_when.
			for _, x := range c.WorkflowExclusions {
				t.Run("exclusion/"+x.ID, func(t *testing.T) {
					if x.Reason == "" || x.RetireWhen == "" {
						t.Errorf("exclusion %q must carry a reason and a retire_when — the cloud-parity rule admits an exclusion, not a silent one", x.ID)
					}
					got := workflowEnv(t, root, x.Workflow, x.EnvKey)
					if normVer(got) != normVer(x.Value) {
						t.Errorf("%s env %s = %q, matrix exclusion %q value = %q", x.Workflow, x.EnvKey, got, x.ID, x.Value)
					}
					if normVer(x.Value) == normVer(c.Value) {
						t.Errorf("exclusion %q pins %q, which is now the coupled value — retire it (%s)", x.ID, x.Value, x.RetireWhen)
					}
				})
			}
		})
	}
}

// workflowEnv reads one top-level `env:` value out of a GitHub Actions workflow.
// A missing key is a hard failure for the same reason a missing Dockerfile ARG is:
// the coupling is no longer verifiable, which is the drift this test exists to catch.
func workflowEnv(t *testing.T, root, path, key string) string {
	t.Helper()
	src := readRepoFile(t, root, path)
	re := regexp.MustCompile(`(?m)^\s+` + regexp.QuoteMeta(key) + `:\s*"?([^"\s#]+)"?`)
	return firstMatch(t, src, path, re)
}

// TestHetznerTemplateCouplings locks the Hetzner template's Talos / Cilium / CCM /
// CSI versions and the Kubernetes minor they are pinned in lockstep with. Each
// component version must be a recorded matrix release, and the whole enabled set,
// evaluated at the template's pinned kubernetes_version through the shipped engine,
// must not fail — the real invariant (e.g. raising k8s past Cilium's 1.35 ceiling
// would fail here).
func TestHetznerTemplateCouplings(t *testing.T) {
	m := compat.MustLoad()
	root := repoRoot(t)
	if root == "" {
		t.Skip("go.work not found; not in a monorepo checkout — skipping template scrape")
	}
	const base = "infra/templates/project/hetzner"
	vars := readRepoFile(t, root, base+"/variables.tf")
	cil := readRepoFile(t, root, base+"/cilium.tf")
	csi := readRepoFile(t, root, base+"/csi.tf")

	// tfVarDefault extracts a `variable "<name>" { ... default = "<v>" }` default.
	tfVarDefault := func(name, src, rel string) string {
		return firstMatch(t, src, rel, regexp.MustCompile(
			`variable "`+regexp.QuoteMeta(name)+`"\s*\{[^}]*?default\s*=\s*"([^"]+)"`))
	}
	// tfLocal extracts a `<name> = "<v>"` local assignment.
	tfLocal := func(name, src, rel string) string {
		return firstMatch(t, src, rel, regexp.MustCompile(
			`(?m)^\s*`+regexp.QuoteMeta(name)+`\s*=\s*"([^"]+)"`))
	}

	talosVer := tfVarDefault("talos_version", vars, base+"/variables.tf")
	kubeVer := tfVarDefault("kubernetes_version", vars, base+"/variables.tf")
	ciliumVer := tfLocal("cilium_version", cil, base+"/cilium.tf")
	ccmVer := tfLocal("hcloud_ccm_version", cil, base+"/cilium.tf")
	csiVer := tfLocal("hcloud_csi_version", csi, base+"/csi.tf")

	components := []compat.ComponentRef{
		{ID: "talos", Version: talosVer},
		{ID: "cilium", Version: ciliumVer},
		{ID: "hcloud-ccm", Version: ccmVer},
		{ID: "hcloud-csi", Version: csiVer},
	}

	// Identity: every template version is a version the matrix records.
	for _, ref := range components {
		if _, ok := m.Release(ref.ID, ref.Version); !ok {
			t.Errorf("matrix.json components[%s] has no release %q — bump the matrix or the template in lockstep",
				ref.ID, ref.Version)
		}
	}

	// Consistency: the enabled set at the pinned Kubernetes version must not fail.
	rep := compat.Evaluate(compat.Subject{
		Providers:  []string{"hetzner"},
		K8sVersion: kubeVer,
		Components: components,
	})
	assertNoFail(t, rep)
}

// TestEngineCatalogCouplings holds the engine catalog (IAC-P2b, docs/design/iac-engine-selection.md
// §7.1) to every place that carries a copy of it:
//
//   - the catalog's default is the `tofu` static coupling's value, so it is also the Go const, the
//     Dockerfile ARG and the workflow envs TestStaticCouplings holds to that value;
//   - the runner image bakes exactly the catalog's Baked() set, each with both sha256 ARGs;
//   - the cosign identity the image verifies against is the catalog's `verify` identity;
//   - the template gate reads its engine list from the catalog, not from a literal.
func TestEngineCatalogCouplings(t *testing.T) {
	m := compat.MustLoad()
	cat, err := m.OpenTofu()
	if err != nil {
		t.Fatal(err)
	}
	var tofuCoupling *compat.StaticCoupling
	for i := range m.StaticCouplings {
		if m.StaticCouplings[i].ID == "tofu" {
			tofuCoupling = &m.StaticCouplings[i]
		}
	}
	if tofuCoupling == nil {
		t.Fatal("matrix.json has no `tofu` static coupling")
	}
	if normVer(tofuCoupling.Value) != cat.Default {
		t.Errorf("static_couplings[tofu].value = %q, engines[opentofu].default = %q — they are one value", tofuCoupling.Value, cat.Default)
	}
	if normVer(tofu.DefaultIaCVersion) != cat.Default {
		t.Errorf("tofu.DefaultIaCVersion = %q, engines[opentofu].default = %q", tofu.DefaultIaCVersion, cat.Default)
	}

	root := repoRoot(t)
	if root == "" {
		t.Skip("go.work not found; not in a monorepo checkout — skipping file scrapes")
	}

	t.Run("baked set", func(t *testing.T) {
		df := readRepoFile(t, root, tofuCoupling.Dockerfile)
		baked := cat.Baked()
		// TOFU_BAKED_VERSIONS arrives with the multi-engine image (#9064). Until then the image
		// bakes the one engine named by TOFU_VERSION, and the catalog must say exactly that.
		var inImage []string
		if m := regexp.MustCompile(`(?m)^ARG TOFU_BAKED_VERSIONS="?([^"\n]*)"?`).FindStringSubmatch(df); m != nil {
			inImage = strings.Fields(strings.ReplaceAll(m[1], ",", " "))
		} else {
			inImage = []string{normVer(firstMatch(t, df, tofuCoupling.Dockerfile, regexp.MustCompile(`(?m)^ARG TOFU_VERSION=(\S+)`)))}
		}
		if strings.Join(inImage, " ") != strings.Join(baked, " ") {
			t.Errorf("%s bakes %v, catalog Baked() = %v — the image must carry exactly the baked minors", tofuCoupling.Dockerfile, inImage, baked)
		}
		// Each baked engine carries both pinned checksums. The single-engine image names them
		// TOFU_SHA256_<ARCH>; a multi-engine image names them per version.
		for _, v := range baked {
			for _, arch := range []string{"AMD64", "ARM64"} {
				perVersion := `TOFU_SHA256_` + strings.ReplaceAll(v, ".", "_") + `_` + arch
				single := `TOFU_SHA256_` + arch
				re := regexp.MustCompile(`(?m)^ARG (?:` + perVersion + `|` + single + `)=[0-9a-f]{64}\s*$`)
				if !re.MatchString(df) {
					t.Errorf("%s has no sha256 ARG for baked engine %s on %s (%s or %s)", tofuCoupling.Dockerfile, v, arch, perVersion, single)
				}
			}
		}
	})

	t.Run("verify identity", func(t *testing.T) {
		const script = "scripts/verify-opentofu-release.sh"
		src := readRepoFile(t, root, script)
		prefix := firstMatch(t, src, script, regexp.MustCompile(`(?m)^readonly IDENTITY_PREFIX="([^"]+)"`))
		issuer := firstMatch(t, src, script, regexp.MustCompile(`(?m)^readonly OIDC_ISSUER="([^"]+)"`))
		if prefix != cat.Verify.CertificateIdentityPrefix {
			t.Errorf("%s IDENTITY_PREFIX = %q, catalog verify.certificate_identity_prefix = %q", script, prefix, cat.Verify.CertificateIdentityPrefix)
		}
		if issuer != cat.Verify.CertificateOIDCIssuer {
			t.Errorf("%s OIDC_ISSUER = %q, catalog verify.certificate_oidc_issuer = %q", script, issuer, cat.Verify.CertificateOIDCIssuer)
		}
		pre := firstMatch(t, src, script, regexp.MustCompile(`\*-alpha\*\|\*-beta\*\)\s*ref="([^"]+)"`))
		if pre != cat.Verify.PrereleaseRef {
			t.Errorf("%s signs pre-releases from ref %q, catalog verify.prerelease_ref = %q", script, pre, cat.Verify.PrereleaseRef)
		}
	})

	t.Run("template gate reads the catalog", func(t *testing.T) {
		const wf = ".github/workflows/infra-templates.yml"
		src := readRepoFile(t, root, wf)
		// The gate's engine list is computed from matrix.json, and the per-engine jobs run it.
		readsCatalog := false
		for _, line := range strings.Split(src, "\n") {
			if tl := strings.TrimSpace(line); !strings.HasPrefix(tl, "#") && strings.Contains(tl, "packages/core/compat/matrix.json") {
				readsCatalog = true
			}
		}
		if !readsCatalog {
			t.Errorf("%s does not read packages/core/compat/matrix.json — the gate must run the catalog's supported minors", wf)
		}
		if !regexp.MustCompile(`tofu_version:\s*\$\{\{\s*matrix\.tofu\s*\}\}`).MatchString(src) {
			t.Errorf("%s does not install `matrix.tofu` — the gate must run each catalog engine, not a literal", wf)
		}
		// No literal engine version besides the coupled TOFU_VERSION env.
		lit := regexp.MustCompile(`\b1\.\d+\.\d+\b`)
		for i, line := range strings.Split(src, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "TOFU_VERSION:") {
				continue
			}
			if lit.MatchString(trimmed) {
				t.Errorf("%s:%d carries a literal engine version: %s", wf, i+1, trimmed)
			}
		}
	})
}
