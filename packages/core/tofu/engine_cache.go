// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The engine cache and the per-job container sandbox (docs/design/iac-engine-selection.md §5.5).
//
// The runner host's engine cache is written by the runner and nothing else. A stage running in the
// container sandbox resolves its engine itself (the module it resolves over is cloned inside the
// stage), so the runner cannot know the version before the container starts. The stage therefore
// never downloads: when the version is neither baked into the image nor on PATH nor in the cache
// directory the runner mounted, it stops with an EngineNeededError, before any `tofu` command has
// run. The runner verifies that version into its cache (EnsureCachedEngine: a cache hit, or the one
// verified download) and starts the stage again with exactly that version's directory mounted
// read-only at its own path.

// StageEngineCacheDirEnv is set in a sandboxed stage's environment, by the runner, to the host
// engine cache's root. When it is set, ensureBinary reads that root as the engine cache and never
// downloads: it returns an EngineNeededError instead. The sandbox package sets it under the same
// name (sandbox.EnvEngineCacheDir); a runner test holds the two equal.
const StageEngineCacheDirEnv = "ALETHIA_STAGE_ENGINE_CACHE_DIR"

// EngineNeededError is a sandboxed stage's request for an engine it does not have: Version is not
// baked into the image, not on PATH, and not in the mounted cache directory. The runner answers it
// with EnsureCachedEngine and a restart; it is not a failure of the job.
type EngineNeededError struct {
	Version string
}

// Error names the version and who provides it.
func (e *EngineNeededError) Error() string {
	return fmt.Sprintf("OpenTofu %s is not in this sandbox: the runner verifies it into its engine cache and mounts it read-only", e.Version)
}

// stageEngineCacheDir is the cache root the runner named for this sandboxed stage, or "" when this
// process is not a sandboxed stage.
func stageEngineCacheDir() string {
	return strings.TrimSpace(os.Getenv(StageEngineCacheDirEnv))
}

// EngineCacheDir is the runner host's engine cache root ($ALETHIA_ENGINE_CACHE_DIR, else
// ~/.alethia/engines/tofu), or "" when there is none.
func EngineCacheDir() string {
	return engineCacheDir()
}

// EnsureCachedEngine makes the runner host's engine cache hold a verified, runnable binary for
// exactly version, and returns the version's directory (<cache>/<version>). It runs on the runner,
// never inside a stage: a cache entry that runs and reports the version is used as it is, and
// otherwise the version is downloaded and verified (download.go) and renamed into place
// atomically. The version comes from a stage's request, so it must be one exact version and must
// not be denied; the engine source must allow the cache (not baked-only).
func EnsureCachedEngine(ctx context.Context, version string) (string, error) {
	if stageEngineCacheDir() != "" {
		return "", fmt.Errorf("the engine cache is written by the runner, never by a stage")
	}
	v := normalizeVersion(version)
	if !exactVersionRe.MatchString(v) {
		return "", fmt.Errorf("%q is not one exact OpenTofu version", version)
	}
	cat, catErr := loadCatalog()
	if catErr == nil {
		if rule, denied := cat.Denied(v); denied {
			return "", deniedError(v, rule, cat.Default)
		}
	}
	cacheDir := engineCacheDir()
	src, srcErr := engineSource()
	if cacheDir == "" || srcErr != nil || !src.ReadsCache() {
		return "", notAvailableError(v, bakedEngineDir(), engineSourceSetting(src, srcErr))
	}
	dir := filepath.Join(cacheDir, v)
	if p := filepath.Join(dir, "tofu"); cachedBinaryUsable(ctx, p) {
		if ran, err := probeVersion(ctx, p); err == nil && SameVersion(v, ran) {
			return dir, nil
		}
	}
	if _, err := downloadEngine(ctx, v, cat, catErr, bakedEngineDir()); err != nil {
		return "", err
	}
	return dir, nil
}

// bakedEngineDir is where the image bakes its engines ($ALETHIA_ENGINE_DIR, else DefaultEngineDir).
func bakedEngineDir() string {
	if d := strings.TrimSpace(os.Getenv(EngineDirEnv)); d != "" {
		return d
	}
	return DefaultEngineDir
}

// engineSourceSetting renders the engine source for a refusal: the parsed value, or the raw setting
// when it does not parse.
func engineSourceSetting(src EngineSource, srcErr error) string {
	if srcErr != nil {
		return strings.TrimSpace(os.Getenv(engineSourceEnv))
	}
	return src.String()
}

// notAvailableError is §5.1 step 6: nothing on the runner carries v and the source does not allow
// downloading it.
func notAvailableError(v, bakedDir, source string) error {
	return fmt.Errorf("OpenTofu %s is not available on this runner: it is not baked into the image (%s), not in the engine cache, and %s=%s does not allow downloading it. Bake it into the runner image, or set %s to upstream or mirror:<url>", v, bakedDir, engineSourceEnv, source, engineSourceEnv)
}
