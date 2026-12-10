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

// WHO THE STAGE RUNS AS (#9218, #9230).
//
// The runner creates everything the stage must touch as its own uid: the per-job workdir
// (os.MkdirTemp, mode 0700) and the activated credential files (0600). The stage has every
// capability dropped, CAP_DAC_OVERRIDE included, so it can open those only as their OWNER — the
// runner's own host uid. So the stage must run as whichever container uid the engine maps onto
// the runner's host uid, and never as the image's default user: the runner image's default is
// `runner` (uid 1000), which under a rootless engine is a SUBORDINATE host uid that owns nothing
// the runner wrote (#9230). The decision table:
//
//   - Rootless podman (the fleet): `--userns keep-id --user <runner uid>:<runner gid>`. keep-id
//     maps the runner's host uid to the same uid inside the container, so the stage runs as the
//     runner and is NOT root even inside its own user namespace. Preferred over `--user 0:0`
//     (which would also be the runner on the host) because a root-in-namespace process owns the
//     whole image filesystem and the namespace itself; keep-id gives it neither, and every other
//     isolation flag (cap-drop ALL, no-new-privileges, the network) is unchanged.
//   - Rootless docker: `--user 0:0`. Rootless docker maps only the container's root onto the
//     invoking user and has no keep-id, so root inside the namespace is the one container uid the
//     runner owns. With every capability dropped and no-new-privileges it holds no privilege
//     beyond the runner's own.
//   - Rootful (a docker daemon running as root, or podman run as root): there is no mapping. The
//     container's root is real root, and without CAP_DAC_OVERRIDE it cannot read another uid's
//     0600 file. `--user <runner uid>:<runner gid>` makes the stage the owner of exactly what the
//     runner gave it — and is strictly less privileged than the image default.
//   - Rootful docker with userns-remap: the container's root maps to a subordinate uid range, and
//     so would any `--user`; no flag makes the runner's files readable. That configuration is
//     refused at start-up with a message naming it.

// stageIdentity is the uid mapping the stage is started with: the --user and --userns values.
// Empty fields emit no flag.
type stageIdentity struct {
	// User is the --user value.
	User string
	// Userns is the --userns value ("keep-id" on rootless podman).
	Userns string
}

// runtimeInfoTimeout bounds each `<runtime> info` probe at start-up.
const runtimeInfoTimeout = 15 * time.Second

// infoFunc runs `<runtime> info --format <format>` and returns its standard output.
type infoFunc func(ctx context.Context, runtime, format string) (string, error)

// runtimeInfo is the real infoFunc: it execs the runtime CLI.
func runtimeInfo(ctx context.Context, runtime, format string) (string, error) {
	out, err := exec.CommandContext(ctx, runtime, "info", "--format", format).Output()
	return string(out), err
}

// probeStageUser is what NewContainerFromEnv calls to decide Container.User and Container.Userns.
// A variable so the constructor's unit tests run without a container engine.
var probeStageUser = func(runtime string) (stageIdentity, error) {
	ctx, cancel := context.WithTimeout(context.Background(), runtimeInfoTimeout)
	defer cancel()
	return stageUserFor(ctx, runtime, runtimeInfo, os.Getuid(), os.Getgid())
}

// engineMode is how a container engine maps the container's uids onto the host.
type engineMode int

const (
	// engineUnknown is the zero value, returned only alongside an error.
	engineUnknown engineMode = iota
	// engineRootlessPodman: rootless podman; the container's root is the invoking user, and
	// keep-id can map the invoking user's own uid instead.
	engineRootlessPodman
	// engineRootlessDocker: rootless docker; only the container's root is the invoking user.
	engineRootlessDocker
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
			return engineRootlessPodman, nil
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
				return engineRootlessDocker, nil
			case "name=userns":
				mode = engineUsernsRemap
			}
		}
	}
	return mode, nil
}

// stageUserFor returns the uid mapping the stage must run with on this runtime (the decision
// table above): keep-id plus the runner's uid:gid on rootless podman, 0:0 on rootless docker, the
// runner's uid:gid on a rootful engine, and an error for docker userns-remap, which no flag can
// make work. It never returns an empty identity, so the image's default user is never used.
func stageUserFor(ctx context.Context, runtime string, info infoFunc, uid, gid int) (stageIdentity, error) {
	mode, err := detectEngineMode(ctx, runtime, info)
	if err != nil {
		return stageIdentity{}, err
	}
	runner := fmt.Sprintf("%d:%d", uid, gid)
	switch mode {
	case engineRootlessPodman:
		return stageIdentity{User: runner, Userns: "keep-id"}, nil
	case engineRootlessDocker:
		return stageIdentity{User: "0:0"}, nil
	case engineRootful:
		return stageIdentity{User: runner}, nil
	case engineUnknown, engineUsernsRemap:
		// engineUnknown comes only with an error, handled above; refuse it all the same.
	}
	return stageIdentity{}, fmt.Errorf(
		"%s runs with userns-remap, which maps every container uid away from the runner's own uid %d, so the sandboxed stage could not read its workdir or credential files; "+
			"run the sandbox with rootless podman (ALETHIA_SANDBOX_RUNTIME=podman), rootless docker, or rootful docker without userns-remap",
		runtime, uid)
}
