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

// TestStageUserFor pins the decision table (#9218, #9230): the stage always runs as the container
// uid the engine maps onto the runner's host uid, never the image default — keep-id plus the
// runner's uid:gid on rootless podman, 0:0 on rootless docker, the runner's uid:gid on a rootful
// engine — and userns-remap or an engine that answers nothing usable is refused.
func TestStageUserFor(t *testing.T) {
	keepID := stageIdentity{User: "1001:121", Userns: "keep-id"}
	cases := []struct {
		name    string
		answers map[string]string
		want    stageIdentity
		wantErr string
	}{
		{"rootless podman maps the runner's own uid (keep-id)", map[string]string{podmanFormat: "true\n"}, keepID, ""},
		{"rootful podman", map[string]string{podmanFormat: "false\n"}, stageIdentity{User: "1001:121"}, ""},
		{
			"rootful docker",
			map[string]string{dockerFormat: `["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]` + "\n"},
			stageIdentity{User: "1001:121"}, "",
		},
		{
			"rootless docker runs as the namespace root, which is the runner",
			map[string]string{dockerFormat: `["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]`},
			stageIdentity{User: "0:0"}, "",
		},
		{
			"docker userns-remap is refused",
			map[string]string{dockerFormat: `["name=seccomp,profile=builtin","name=userns"]`},
			stageIdentity{}, "userns-remap",
		},
		{"an engine that answers neither is refused", map[string]string{}, stageIdentity{}, "cannot tell whether"},
		{
			"unparsable security options are refused",
			map[string]string{dockerFormat: "<no value>"},
			stageIdentity{}, "unrecognised",
		},
		{
			"a podman answer that is not a boolean falls through to docker's",
			map[string]string{podmanFormat: "<no value>", dockerFormat: `["name=rootless"]`},
			stageIdentity{User: "0:0"}, "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := stageUserFor(context.Background(), "docker", fakeInfo(tc.answers), 1001, 121)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want one containing %q", err, tc.wantErr)
				}
				if got != (stageIdentity{}) {
					t.Errorf("a refusal must return no identity, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("identity = %+v, want %+v", got, tc.want)
			}
			// The image's default user is never what the stage runs as (#9230).
			if got.User == "" {
				t.Errorf("every accepted engine must name the stage's --user, got none")
			}
		})
	}
}

// TestBuildArgs_UserFlag: the decided identity reaches the argv ahead of the image — --user alone
// on a rootful engine, --userns keep-id plus --user on rootless podman — with every hardening
// flag kept; an empty identity emits neither flag. NON-VACUOUS: drop either flag from buildArgs and
// this fails.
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

	podman := Container{Runtime: "podman", Image: "alethia/runner:test", Operator: "self", User: "1000:1000", Userns: "keep-id"}
	args = podman.buildArgs(spec, childEnv)
	if !hasFlagPair(args, "--userns", "keep-id") || !hasFlagPair(args, "--user", "1000:1000") {
		t.Errorf("rootless podman: missing --userns keep-id / --user 1000:1000 in argv: %v", args)
	}
	if !hasFlagPair(args, "--cap-drop", "ALL") || !hasFlagPair(args, "--security-opt", "no-new-privileges") {
		t.Errorf("rootless podman: hardening flags missing from argv: %v", args)
	}
	if args[len(args)-1] != podman.Image {
		t.Errorf("expected image %q as the last argv token, got %q", podman.Image, args[len(args)-1])
	}

	for _, a := range (Container{Runtime: "podman", Image: "alethia/runner:test", Operator: "self"}).buildArgs(spec, childEnv) {
		if a == "--user" || a == "--userns" {
			t.Fatalf("an empty identity must emit no %s", a)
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
	if want := (stageIdentity{User: fmt.Sprintf("%d:%d", os.Getuid(), os.Getgid())}); got != want {
		t.Errorf("identity = %+v, want %+v", got, want)
	}
	if _, err := probeStageUser("stub-engine-that-does-not-exist"); err == nil {
		t.Error("a runtime that cannot be run must be refused, got no error")
	}
}
