// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build linux

// Package cgroupinit delegates a cgroup v2 subtree to the runner user, so the rootless podman
// inside the runner container can give each job container its own memory, pids and cpu limits.
//
// A container runs with its cgroup filesystem read-only, and rootless podman (crun) cannot create
// a cgroup there: every sandboxed job failed with "cannot set limits without cgroups". The standard
// arrangement for a nested container engine is a private cgroup namespace whose root is delegated:
//
//  1. the runner container starts as root, in a private cgroup namespace (compose `cgroup: private`)
//     with CAP_SYS_ADMIN, so /sys/fs/cgroup is this container's own cgroup and can be remounted
//     read-write;
//  2. every process moves into a leaf, /init: cgroup v2 lets a cgroup hand controllers to children
//     only while it holds no processes itself;
//  3. the memory, pids and cpu controllers are enabled for the root's children;
//  4. the root directory and the files a delegatee writes (cgroup.procs, cgroup.threads,
//     cgroup.subtree_control) are handed to the runner user — cgroup v2 delegation;
//  5. root privileges are dropped for good (setgroups, setgid, setuid) and the runner starts.
//
// The runner process has no capabilities left after step 5. The job containers it starts still drop
// every capability and set no-new-privileges.
package cgroupinit

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Root is where the cgroup v2 filesystem is mounted. A var so a test can point it at a directory.
var Root = "/sys/fs/cgroup"

// wantControllers are the controllers the job containers' limits need.
var wantControllers = []string{"cpu", "memory", "pids"}

// delegatedFiles are the root files a delegatee must be able to write (cgroup-v2.rst, "Delegation").
var delegatedFiles = []string{"cgroup.procs", "cgroup.threads", "cgroup.subtree_control"}

// hooks are the privileged operations, replaceable in tests.
var (
	remount = func(path string) error {
		return syscall.Mount("", path, "", syscall.MS_REMOUNT|syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC|syscall.MS_RELATIME, "")
	}
	chown  = os.Chown
	dropTo = dropPrivileges
	execve = syscall.Exec
	getuid = os.Getuid
)

// Main is the `cgroup-init` subcommand: `runner cgroup-init --user <name> -- <command> [args...]`.
func Main(args []string) error {
	name, argv, err := parseArgs(args)
	if err != nil {
		return err
	}
	if getuid() != 0 {
		return errors.New("cgroup-init must start as root: the runner container starts it as root and it drops to the runner user")
	}
	u, err := user.Lookup(name)
	if err != nil {
		return fmt.Errorf("look up user %q: %w", name, err)
	}
	uid, gid, err := ids(u)
	if err != nil {
		return err
	}
	if err := Delegate(uid, gid); err != nil {
		return err
	}
	path, err := exec.LookPath(argv[0])
	if err != nil {
		return fmt.Errorf("find %q: %w", argv[0], err)
	}
	env := withHome(os.Environ(), u.HomeDir)
	if err := dropTo(uid, gid); err != nil {
		return err
	}
	return execve(path, argv, env)
}

// parseArgs reads `--user <name> -- <command...>`.
func parseArgs(args []string) (string, []string, error) {
	var name string
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--user" && i+1 < len(args):
			name = args[i+1]
			i++
		case args[i] == "--":
			if name == "" {
				return "", nil, errors.New("cgroup-init: --user is required")
			}
			if i+1 >= len(args) {
				return "", nil, errors.New("cgroup-init: no command after --")
			}
			return name, args[i+1:], nil
		default:
			return "", nil, fmt.Errorf("cgroup-init: unknown argument %q (usage: cgroup-init --user <name> -- <command> [args...])", args[i])
		}
	}
	return "", nil, errors.New("cgroup-init: no command (usage: cgroup-init --user <name> -- <command> [args...])")
}

// Delegate makes the cgroup root writable, moves every process into the /init leaf, enables the
// job controllers for the root's children and hands the root to uid:gid. It fails, naming what is
// missing, rather than leave jobs without limits.
func Delegate(uid, gid int) error {
	if err := remount(Root); err != nil {
		return fmt.Errorf("remount %s read-write (the runner container needs a private cgroup namespace and CAP_SYS_ADMIN): %w", Root, err)
	}
	available, err := os.ReadFile(filepath.Join(Root, "cgroup.controllers"))
	if err != nil {
		return fmt.Errorf("read the available cgroup controllers (is this cgroup v2?): %w", err)
	}
	have := map[string]bool{}
	for _, c := range strings.Fields(string(available)) {
		have[c] = true
	}
	var enable []string
	for _, c := range wantControllers {
		if !have[c] {
			return fmt.Errorf("the %s controller is not delegated to the runner container (available: %q); the host must delegate cpu, memory and pids to it", c, strings.TrimSpace(string(available)))
		}
		enable = append(enable, "+"+c)
	}

	leaf := filepath.Join(Root, "init")
	if err := os.MkdirAll(leaf, 0o755); err != nil {
		return fmt.Errorf("create the %s leaf: %w", leaf, err)
	}
	procs, err := os.ReadFile(filepath.Join(Root, "cgroup.procs"))
	if err != nil {
		return fmt.Errorf("read the root's processes: %w", err)
	}
	for _, pid := range strings.Fields(string(procs)) {
		// A process may exit between the read and the move; that is not an error.
		if err := os.WriteFile(filepath.Join(leaf, "cgroup.procs"), []byte(pid), 0o644); err != nil && !errors.Is(err, syscall.ESRCH) {
			return fmt.Errorf("move process %s into %s: %w", pid, leaf, err)
		}
	}
	if err := os.WriteFile(filepath.Join(Root, "cgroup.subtree_control"), []byte(strings.Join(enable, " ")), 0o644); err != nil {
		return fmt.Errorf("enable %s for the job cgroups: %w", strings.Join(wantControllers, ", "), err)
	}
	for _, p := range append([]string{Root}, prefixed(Root, delegatedFiles)...) {
		if err := chown(p, uid, gid); err != nil {
			return fmt.Errorf("delegate %s to the runner user: %w", p, err)
		}
	}
	return nil
}

// prefixed joins each name onto dir.
func prefixed(dir string, names []string) []string {
	out := make([]string, len(names))
	for i, n := range names {
		out[i] = filepath.Join(dir, n)
	}
	return out
}

// ids returns u's numeric uid and gid.
func ids(u *user.User) (int, int, error) {
	uid, err := strconv.Atoi(u.Uid)
	if err != nil {
		return 0, 0, fmt.Errorf("uid %q: %w", u.Uid, err)
	}
	gid, err := strconv.Atoi(u.Gid)
	if err != nil {
		return 0, 0, fmt.Errorf("gid %q: %w", u.Gid, err)
	}
	return uid, gid, nil
}

// dropPrivileges leaves root for uid:gid, supplementary groups included, for every thread.
func dropPrivileges(uid, gid int) error {
	if err := syscall.Setgroups([]int{gid}); err != nil {
		return fmt.Errorf("setgroups: %w", err)
	}
	if err := syscall.Setgid(gid); err != nil {
		return fmt.Errorf("setgid: %w", err)
	}
	if err := syscall.Setuid(uid); err != nil {
		return fmt.Errorf("setuid: %w", err)
	}
	if syscall.Getuid() == 0 || syscall.Geteuid() == 0 {
		return errors.New("still root after dropping privileges")
	}
	return nil
}

// withHome sets HOME for the runner user in env.
func withHome(env []string, home string) []string {
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if strings.HasPrefix(kv, "HOME=") {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "HOME="+home)
}
