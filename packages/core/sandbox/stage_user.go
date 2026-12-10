// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// WHO THE STAGE RUNS AS (#9218).
//
// The runner creates everything the stage must touch as its own uid: the per-job workdir
// (os.MkdirTemp, mode 0700) and the activated credential files (0600). The stage has every
// capability dropped, CAP_DAC_OVERRIDE included, so it can open those only as their OWNER — the
// runner's own host uid. How the container's uid maps to a host uid is the engine's business:
//
//   - Rootless (podman as the fleet runs it, or rootless docker): the container runs in a user
//     namespace whose root IS the invoking user. The engine already maps the stage onto the
//     runner's uid; nothing is added and the image's default user is kept.
//   - Rootful (a docker daemon running as root, or podman run as root): there is no such mapping.
//     The container's root is real root, and without CAP_DAC_OVERRIDE it cannot read another uid's
//     0600 file. The stage is therefore started with `--user <runner uid>:<runner gid>`, which
//     makes it the owner of exactly what the runner gave it — and is strictly less privileged than
//     the image default of root.
//   - Rootful docker with userns-remap: the container's root maps to a subordinate uid range, and
//     so would any `--user`; no flag makes the runner's files readable. That configuration is
//     refused at start-up with a message naming it.

// runtimeInfoTimeout bounds each `<runtime> info` probe at start-up.
const runtimeInfoTimeout = 15 * time.Second

// infoFunc runs `<runtime> info --format <format>` and returns its standard output.
type infoFunc func(ctx context.Context, runtime, format string) (string, error)

// runtimeInfo is the real infoFunc: it execs the runtime CLI.
func runtimeInfo(ctx context.Context, runtime, format string) (string, error) {
	out, err := exec.CommandContext(ctx, runtime, "info", "--format", format).Output()
	return string(out), err
}

// probeStageUser is what NewContainerFromEnv calls to decide Container.User. A variable so the
// constructor's unit tests run without a container engine.
var probeStageUser = func(runtime string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), runtimeInfoTimeout)
	defer cancel()
	return stageUserFor(ctx, runtime, runtimeInfo, os.Getuid(), os.Getgid())
}

// engineMode is how a container engine maps the container's uids onto the host.
type engineMode int

const (
	// engineUnknown is the zero value, returned only alongside an error.
	engineUnknown engineMode = iota
	// engineRootless: the container's root is the invoking user.
	engineRootless
	// engineRootful: the container's uids are the host's uids.
	engineRootful
	// engineUsernsRemap: rootful docker with every container uid remapped to a subordinate range.
	engineUsernsRemap
)

// detectEngineMode asks the runtime how it maps container uids. podman answers
// `{{.Host.Security.Rootless}}` directly; docker does not have that field and instead lists
// `name=rootless` / `name=userns` among its `SecurityOptions`. A runtime that answers neither is an
// error: guessing would either break every job or run one as real root.
func detectEngineMode(ctx context.Context, runtime string, info infoFunc) (engineMode, error) {
	if out, err := info(ctx, runtime, "{{.Host.Security.Rootless}}"); err == nil {
		switch strings.TrimSpace(out) {
		case "true":
			return engineRootless, nil
		case "false":
			return engineRootful, nil
		}
	}
	out, err := info(ctx, runtime, "{{json .SecurityOptions}}")
	if err != nil {
		return engineUnknown, fmt.Errorf("cannot tell whether %s runs containers rootless: `%s info` failed: %w", runtime, runtime, err)
	}
	var opts []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &opts); err != nil {
		return engineUnknown, fmt.Errorf("cannot tell whether %s runs containers rootless: unrecognised `%s info` security options %q", runtime, runtime, strings.TrimSpace(out))
	}
	mode := engineRootful
	for _, opt := range opts {
		for _, field := range strings.Split(opt, ",") {
			switch strings.TrimSpace(field) {
			case "name=rootless":
				return engineRootless, nil
			case "name=userns":
				mode = engineUsernsRemap
			}
		}
	}
	return mode, nil
}

// stageUserFor returns the --user value the stage must run with on this runtime: empty on a
// rootless engine (the engine already maps the stage onto the runner's uid), "<uid>:<gid>" on a
// rootful one, and an error for docker userns-remap, which no --user can make work.
func stageUserFor(ctx context.Context, runtime string, info infoFunc, uid, gid int) (string, error) {
	mode, err := detectEngineMode(ctx, runtime, info)
	if err != nil {
		return "", err
	}
	switch mode {
	case engineRootless:
		return "", nil
	case engineRootful:
		return fmt.Sprintf("%d:%d", uid, gid), nil
	case engineUsernsRemap:
		return "", fmt.Errorf(
			"%s runs with userns-remap, which maps every container uid away from the runner's own uid %d, so the sandboxed stage could not read its workdir or credential files; "+
				"run the sandbox with rootless podman (ALETHIA_SANDBOX_RUNTIME=podman), rootless docker, or rootful docker without userns-remap",
			runtime, uid)
	case engineUnknown:
		return "", fmt.Errorf("cannot tell how %s maps container uids", runtime)
	default:
		return "", fmt.Errorf("cannot tell how %s maps container uids", runtime)
	}
}
