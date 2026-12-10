// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// bakedCache writes a provider plugin cache the way `tofu init` leaves one in the runner image:
// <host>/<namespace>/<type>/<version>/<os_arch>/<binary>. It returns the cache root and the one
// package directory.
func bakedCache(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	pkg := filepath.Join(root, "registry.opentofu.org", "hashicorp", "aws", "5.80.0", "linux_amd64")
	if err := os.MkdirAll(pkg, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "terraform-provider-aws_v5.80.0"), []byte("BAKED"), 0o755); err != nil {
		t.Fatal(err)
	}
	// A stray file at the version level is not a package and must not be linked.
	if err := os.WriteFile(filepath.Join(root, "registry.opentofu.org", "hashicorp", "aws", "5.80.0", "stray"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	return root, pkg
}

// TestLayerPluginCache_LinksEveryBakedPackageIntoAWritableCache pins the per-job cache layout:
// real directories down to <version>, one symlink per <os_arch> package (the one level at which
// OpenTofu's cache search follows a link), and a writable tree beside them for a new provider.
func TestLayerPluginCache_LinksEveryBakedPackageIntoAWritableCache(t *testing.T) {
	baked, pkg := bakedCache(t)
	// The image's cache is read-only to the stage.
	if err := os.Chmod(baked, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(baked, 0o755) })

	dst := filepath.Join(t.TempDir(), "home", ".terraform.d", "plugin-cache")
	got, err := layerPluginCache(baked, dst)
	if err != nil {
		t.Fatalf("layerPluginCache: %v", err)
	}
	if got != dst {
		t.Fatalf("layerPluginCache returned %q, want %q", got, dst)
	}

	link := filepath.Join(dst, "registry.opentofu.org", "hashicorp", "aws", "5.80.0", "linux_amd64")
	info, err := os.Lstat(link)
	if err != nil {
		t.Fatalf("the baked package is not in the per-job cache: %v", err)
	}
	if info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("%s is not a symlink: the baked provider would have been copied", link)
	}
	// The link names the package by its resolved path (the base may itself be a symlink).
	if real, _ := filepath.EvalSymlinks(pkg); real == "" {
		t.Fatalf("resolve %s", pkg)
	} else if target, _ := os.Readlink(link); target != real {
		t.Errorf("link points at %q, want the baked package %q", target, real)
	}
	if b, err := os.ReadFile(filepath.Join(link, "terraform-provider-aws_v5.80.0")); err != nil || string(b) != "BAKED" {
		t.Errorf("reading the provider through the link: %q, %v", b, err)
	}
	for _, d := range []string{"registry.opentofu.org", "registry.opentofu.org/hashicorp", "registry.opentofu.org/hashicorp/aws", "registry.opentofu.org/hashicorp/aws/5.80.0"} {
		if fi, err := os.Lstat(filepath.Join(dst, d)); err != nil || !fi.IsDir() {
			t.Errorf("%s must be a real directory in the per-job cache (OpenTofu ignores a symlink there): %v", d, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(dst, "registry.opentofu.org", "hashicorp", "aws", "5.80.0", "stray")); err == nil {
		t.Error("a file that is not a package was linked into the cache")
	}

	// A provider the image lacks lands in the per-job cache, not the baked one.
	fresh := filepath.Join(dst, "registry.opentofu.org", "hashicorp", "aws", "5.90.0", "linux_amd64")
	if err := os.MkdirAll(fresh, 0o755); err != nil {
		t.Errorf("a new provider version cannot be written to the per-job cache: %v", err)
	}
	if _, err := os.Stat(filepath.Join(baked, "registry.opentofu.org", "hashicorp", "aws", "5.90.0")); err == nil {
		t.Error("a new provider version reached the baked cache")
	}

	// Idempotent: a second layering over the same directory succeeds.
	if _, err := layerPluginCache(baked, dst); err != nil {
		t.Errorf("second layerPluginCache: %v", err)
	}
}

// TestLayerPluginCache_MissingBakedCacheLeavesAnEmptyCache covers an image with no baked cache.
func TestLayerPluginCache_MissingBakedCacheLeavesAnEmptyCache(t *testing.T) {
	dst := filepath.Join(t.TempDir(), "cache")
	got, err := layerPluginCache(filepath.Join(t.TempDir(), "absent"), dst)
	if err != nil || got != dst {
		t.Fatalf("layerPluginCache = %q, %v; want %q, nil", got, err, dst)
	}
	if fi, err := os.Stat(dst); err != nil || !fi.IsDir() {
		t.Fatalf("the per-job cache was not created: %v", err)
	}
}

// TestRunExecStage_PointsTofuAtTheWorkdir proves the stage entry moves every write tofu makes off
// the read-only root filesystem before any stage runs: TMPDIR exists, and TF_PLUGIN_CACHE_DIR is
// the per-job cache under HOME rather than the image's.
func TestRunExecStage_PointsTofuAtTheWorkdir(t *testing.T) {
	baked, _ := bakedCache(t)
	workDir := t.TempDir()
	home := filepath.Join(workDir, "home")
	tmp := filepath.Join(workDir, "tmp")
	if err := os.WriteFile(filepath.Join(workDir, "stage.json"), []byte(`{"kind":"no-such-stage","payload":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ALETHIA_STAGE_WORKDIR", workDir)
	t.Setenv("HOME", home)
	t.Setenv("TMPDIR", tmp)
	t.Setenv("TF_PLUGIN_CACHE_DIR", baked)

	err := RunExecStage(context.Background())
	if err == nil || !strings.Contains(err.Error(), "unknown stage kind") {
		t.Fatalf("RunExecStage = %v, want the unknown-stage refusal after the setup", err)
	}
	if fi, err := os.Stat(tmp); err != nil || !fi.IsDir() {
		t.Errorf("TMPDIR %s was not created: %v", tmp, err)
	}
	want := filepath.Join(home, ".terraform.d", "plugin-cache")
	if got := os.Getenv("TF_PLUGIN_CACHE_DIR"); got != want {
		t.Errorf("TF_PLUGIN_CACHE_DIR = %q, want the per-job cache %q", got, want)
	}
	if _, err := os.Lstat(filepath.Join(want, "registry.opentofu.org", "hashicorp", "aws", "5.80.0", "linux_amd64")); err != nil {
		t.Errorf("the baked provider is not reachable from the per-job cache: %v", err)
	}
}
