// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux

package cgroupinit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeRoot lays out a cgroup root in a temp dir and stubs the privileged hooks.
func fakeRoot(t *testing.T, controllers, procs string) (dir string, chowned *[]string, remounted *bool) {
	t.Helper()
	dir = t.TempDir()
	for name, body := range map[string]string{
		"cgroup.controllers": controllers, "cgroup.procs": procs,
		"cgroup.threads": "", "cgroup.subtree_control": "",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var c []string
	var r bool
	oldRoot, oldRemount, oldChown := Root, remount, chown
	Root = dir
	remount = func(string) error { r = true; return nil }
	chown = func(p string, _, _ int) error { c = append(c, p); return nil }
	t.Cleanup(func() { Root, remount, chown = oldRoot, oldRemount, oldChown })
	return dir, &c, &r
}

// TestDelegate pins the delegation: remount, every process into /init, the job controllers
// enabled for children, and the root plus its delegated files handed to the runner user.
func TestDelegate(t *testing.T) {
	dir, chowned, remounted := fakeRoot(t, "cpuset cpu io memory hugetlb pids rdma", "1\n7\n")
	if err := Delegate(1000, 1000); err != nil {
		t.Fatalf("Delegate: %v", err)
	}
	if !*remounted {
		t.Error("the cgroup root was not remounted read-write")
	}
	// The fake leaf's cgroup.procs is a plain file: the last write wins, which is enough to see a move.
	if b, _ := os.ReadFile(filepath.Join(dir, "init", "cgroup.procs")); strings.TrimSpace(string(b)) != "7" {
		t.Errorf("processes were not moved into /init: %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "cgroup.subtree_control")); string(b) != "+cpu +memory +pids" {
		t.Errorf("subtree_control = %q", b)
	}
	want := []string{dir, filepath.Join(dir, "cgroup.procs"), filepath.Join(dir, "cgroup.threads"), filepath.Join(dir, "cgroup.subtree_control")}
	if strings.Join(*chowned, ",") != strings.Join(want, ",") {
		t.Errorf("chowned %v, want %v", *chowned, want)
	}
}

// TestDelegate_RefusesWithoutAController: a controller the host did not delegate is an error naming
// it, never a silent start without that limit.
func TestDelegate_RefusesWithoutAController(t *testing.T) {
	fakeRoot(t, "cpu memory", "1\n")
	if err := Delegate(1000, 1000); err == nil || !strings.Contains(err.Error(), "pids controller") {
		t.Fatalf("want the missing pids controller named, got %v", err)
	}
}

// TestParseArgs pins the command line.
func TestParseArgs(t *testing.T) {
	name, argv, err := parseArgs([]string{"--user", "runner", "--", "runner", "sandbox-canary"})
	if err != nil || name != "runner" || strings.Join(argv, " ") != "runner sandbox-canary" {
		t.Fatalf("got %q %v %v", name, argv, err)
	}
	for _, bad := range [][]string{nil, {"--", "x"}, {"--user", "r", "--"}, {"--bogus"}, {"--user", "r"}} {
		if _, _, err := parseArgs(bad); err == nil {
			t.Errorf("%v must be refused", bad)
		}
	}
}

// TestMain_RefusesWithoutRoot: started as anything but root it changes nothing and says why.
func TestMain_RefusesWithoutRoot(t *testing.T) {
	old := getuid
	getuid = func() int { return 1000 }
	t.Cleanup(func() { getuid = old })
	if err := Main([]string{"--user", "runner", "--", "true"}); err == nil || !strings.Contains(err.Error(), "must start as root") {
		t.Fatalf("got %v", err)
	}
}

// TestWithHome: HOME is the runner user's.
func TestWithHome(t *testing.T) {
	env := withHome([]string{"HOME=/root", "PATH=/bin"}, "/home/runner")
	if strings.Join(env, " ") != "PATH=/bin HOME=/home/runner" {
		t.Errorf("env = %v", env)
	}
}
