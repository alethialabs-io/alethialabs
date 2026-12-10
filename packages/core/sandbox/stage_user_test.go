// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeInfo answers `<runtime> info --format <format>` from a table keyed by format; a format the
// table lacks fails as the real CLI does on a template it cannot evaluate.
func fakeInfo(answers map[string]string) infoFunc {
	return func(_ context.Context, _ string, format string) (string, error) {
		if out, ok := answers[format]; ok {
			return out, nil
		}
		return "", errors.New("template: can't evaluate field")
	}
}

const (
	podmanFormat = "{{.Host.Security.Rootless}}"
	dockerFormat = "{{json .SecurityOptions}}"
)

// TestStageUserFor pins who the stage runs as for each engine configuration (#9218): rootless
// engines keep the image default (their root is the runner), rootful ones get the runner's
// uid:gid, and userns-remap or an engine that answers nothing usable is refused.
func TestStageUserFor(t *testing.T) {
	cases := []struct {
		name    string
		answers map[string]string
		want    string
		wantErr string
	}{
		{"rootless podman", map[string]string{podmanFormat: "true\n"}, "", ""},
		{"rootful podman", map[string]string{podmanFormat: "false\n"}, "1001:121", ""},
		{
			"rootful docker",
			map[string]string{dockerFormat: `["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]` + "\n"},
			"1001:121", "",
		},
		{
			"rootless docker",
			map[string]string{dockerFormat: `["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]`},
			"", "",
		},
		{
			"docker userns-remap is refused",
			map[string]string{dockerFormat: `["name=seccomp,profile=builtin","name=userns"]`},
			"", "userns-remap",
		},
		{"an engine that answers neither is refused", map[string]string{}, "", "cannot tell whether"},
		{
			"unparsable security options are refused",
			map[string]string{dockerFormat: "<no value>"},
			"", "unrecognised",
		},
		{
			"a podman answer that is not a boolean falls through to docker's",
			map[string]string{podmanFormat: "<no value>", dockerFormat: `["name=rootless"]`},
			"", "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := stageUserFor(context.Background(), "docker", fakeInfo(tc.answers), 1001, 121)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want one containing %q", err, tc.wantErr)
				}
				if got != "" {
					t.Errorf("a refusal must return no user, got %q", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("user = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestBuildArgs_UserFlag: a rootful engine's uid:gid reaches the argv as --user, ahead of the
// image; a rootless engine's empty User emits no --user at all (the engine already maps root
// onto the runner). NON-VACUOUS: drop the flag from buildArgs and the first half fails.
func TestBuildArgs_UserFlag(t *testing.T) {
	workDir := t.TempDir()
	spec := Spec{Kind: "plan", JobID: "u-1", WorkDir: workDir}
	childEnv := buildChildEnv([]string{"PATH=/usr/bin"}, workDir, nil)

	rootful := Container{Runtime: "docker", Image: "alethia/runner:test", Operator: "self", User: "1001:121"}
	args := rootful.buildArgs(spec, childEnv)
	if !hasFlagPair(args, "--user", "1001:121") {
		t.Errorf("rootful engine: missing --user 1001:121 in argv: %v", args)
	}
	if args[len(args)-1] != rootful.Image {
		t.Errorf("expected image %q as the last argv token, got %q", rootful.Image, args[len(args)-1])
	}
	// The hardening flags stay regardless of the user.
	if !hasFlagPair(args, "--cap-drop", "ALL") || !hasFlagPair(args, "--security-opt", "no-new-privileges") {
		t.Errorf("rootful engine: hardening flags missing from argv: %v", args)
	}

	rootless := Container{Runtime: "podman", Image: "alethia/runner:test", Operator: "self"}
	for _, a := range rootless.buildArgs(spec, childEnv) {
		if a == "--user" {
			t.Fatalf("rootless engine: unexpected --user in argv")
		}
	}
}

// TestProbeStageUser_ExecsTheRuntime drives the real probe through a stub runtime CLI on PATH that
// answers `info` the way rootful podman does, so the exec path NewContainerFromEnv takes is covered
// without a container engine.
func TestProbeStageUser_ExecsTheRuntime(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "stub-engine"), []byte("#!/bin/sh\n[ \"$1\" = info ] && echo false\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	got, err := probeStageUser("stub-engine")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := fmt.Sprintf("%d:%d", os.Getuid(), os.Getgid()); got != want {
		t.Errorf("user = %q, want %q", got, want)
	}
	if _, err := probeStageUser("stub-engine-that-does-not-exist"); err == nil {
		t.Error("a runtime that cannot be run must be refused, got no error")
	}
}
