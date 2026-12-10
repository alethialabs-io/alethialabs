// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// sandboxEngineCache is the runner host's engine cache as the container backend uses it
// (docs/design/iac-engine-selection.md §5.5): the stage reads one version's directory, read-only, and
// the runner alone verifies a version into the cache (tofu.EnsureCachedEngine). It returns nil when
// this host has no engine cache, which leaves each stage to resolve its engine on its own.
func sandboxEngineCache() *sandbox.EngineCache {
	dir := tofu.EngineCacheDir()
	if dir == "" {
		return nil
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil
	}
	return &sandbox.EngineCache{Dir: abs, Ensure: tofu.EnsureCachedEngine}
}
