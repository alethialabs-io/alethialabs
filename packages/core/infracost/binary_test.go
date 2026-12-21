// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package infracost

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// noDownload fails the test if ensureBinary reaches the network.
func noDownload(t *testing.T) func(string) (*http.Response, error) {
	return func(url string) (*http.Response, error) {
		t.Fatalf("ensureBinary downloaded %s; it must use the installed binary", url)
		return nil, errors.New("unreachable")
	}
}

// writeExecutable creates an executable file at dir/name and returns its path.
func writeExecutable(t *testing.T, dir, name string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestEnsureBinary_UsesTheBakedBinaryAndNeverDownloads(t *testing.T) {
	resetInfracostSeams(t)
	baked := writeExecutable(t, t.TempDir(), "infracost", 0o755)
	t.Setenv(InfracostBinEnv, baked)
	httpGet = noDownload(t)
	lookPath = func(string) (string, error) {
		t.Fatal("a baked binary is authoritative: PATH must not be consulted")
		return "", nil
	}

	cli := NewInfracostCLI("v0.10.54", "k")
	if err := cli.ensureBinary(); err != nil {
		t.Fatalf("ensureBinary: %v", err)
	}
	if cli.binaryPath != baked {
		t.Errorf("binaryPath = %q, want the baked %q", cli.binaryPath, baked)
	}
}

func TestEnsureBinary_AMissingBakedBinaryIsAnErrorNotADownload(t *testing.T) {
	resetInfracostSeams(t)
	t.Setenv(InfracostBinEnv, filepath.Join(t.TempDir(), "absent"))
	httpGet = noDownload(t)

	err := NewInfracostCLI("v0.10.54", "k").ensureBinary()
	if err == nil || !strings.Contains(err.Error(), "does not download") {
		t.Fatalf("err = %v, want a refusal that names the missing baked binary", err)
	}
}

func TestEnsureBinary_ANonExecutableBakedBinaryIsAnError(t *testing.T) {
	resetInfracostSeams(t)
	dir := t.TempDir()
	t.Setenv(InfracostBinEnv, writeExecutable(t, dir, "infracost", 0o644))
	httpGet = noDownload(t)
	if err := NewInfracostCLI("v0.10.54", "k").ensureBinary(); err == nil {
		t.Fatal("a non-executable baked binary must be refused")
	}

	t.Setenv(InfracostBinEnv, dir)
	if err := NewInfracostCLI("v0.10.54", "k").ensureBinary(); err == nil {
		t.Fatal("a directory is not a binary")
	}
}

func TestEnsureBinary_PrefersInfracostOnPathOverTheCache(t *testing.T) {
	resetInfracostSeams(t)
	onPath := writeExecutable(t, t.TempDir(), "infracost", 0o755)
	lookPath = func(name string) (string, error) {
		if name != "infracost" {
			t.Errorf("looked up %q", name)
		}
		return onPath, nil
	}
	httpGet = noDownload(t)

	cli := NewInfracostCLI("v0.10.54", "k")
	if err := cli.ensureBinary(); err != nil {
		t.Fatalf("ensureBinary: %v", err)
	}
	if cli.binaryPath != onPath {
		t.Errorf("binaryPath = %q, want the PATH binary %q", cli.binaryPath, onPath)
	}
}

func TestEnsureBinary_FallsBackToTheCacheWithoutAnInstalledBinary(t *testing.T) {
	resetInfracostSeams(t)
	cached := writeExecutable(t, binaryCacheDir, "infracost_v0.10.54", 0o755)
	httpGet = noDownload(t)

	cli := NewInfracostCLI("v0.10.54", "k")
	if err := cli.ensureBinary(); err != nil {
		t.Fatalf("ensureBinary: %v", err)
	}
	if cli.binaryPath != cached {
		t.Errorf("binaryPath = %q, want the cached %q", cli.binaryPath, cached)
	}
}
