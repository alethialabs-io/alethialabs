// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// The operator's engine and provider source settings (docs/design/iac-engine-selection.md §6).
//
// ALETHIA_ENGINE_SOURCE says where an OpenTofu release the runner neither bakes nor caches may be
// downloaded from. TF_CLI_CONFIG_FILE is OpenTofu's own CLI configuration file: an operator who needs
// a provider mirror writes a `provider_installation` block (`network_mirror`, or `oci_mirror` from
// OpenTofu 1.10) there, and the runner passes the file through unchanged rather than inventing a
// provider-mirror setting of its own. Both come from the runner's environment only, never from a job.

const (
	// EngineSourceEnv is the operator's engine-source setting.
	EngineSourceEnv = "ALETHIA_ENGINE_SOURCE"
	// CLIConfigFileEnv is OpenTofu's CLI configuration file setting.
	CLIConfigFileEnv = "TF_CLI_CONFIG_FILE"
)

// EngineSettings are the operator's engine and provider source settings, read once at start-up.
type EngineSettings struct {
	Source        tofu.EngineSource
	CLIConfigFile string // "" when TF_CLI_CONFIG_FILE is unset
}

// LoadEngineSettings reads and validates ALETHIA_ENGINE_SOURCE and TF_CLI_CONFIG_FILE. An invalid
// engine source, or a CLI configuration file that is not an absolute path to a regular file the
// runner can stat, is an error the runner stops on. The path must be absolute because the container
// sandbox mounts the file at the same path, and a job's working directory is not the runner's.
func LoadEngineSettings(getenv func(string) string, stat func(string) (os.FileInfo, error)) (EngineSettings, error) {
	src, err := tofu.ParseEngineSource(getenv(EngineSourceEnv))
	if err != nil {
		return EngineSettings{}, err
	}
	settings := EngineSettings{Source: src}

	path := strings.TrimSpace(getenv(CLIConfigFileEnv))
	if path == "" {
		return settings, nil
	}
	unreadable := func(reason error) error {
		return fmt.Errorf("%s=%s cannot be read: %v.", CLIConfigFileEnv, path, reason)
	}
	if !filepath.IsAbs(path) {
		return EngineSettings{}, unreadable(fmt.Errorf("the path is not absolute"))
	}
	info, err := stat(path)
	if err != nil {
		return EngineSettings{}, unreadable(err)
	}
	if !info.Mode().IsRegular() {
		return EngineSettings{}, unreadable(fmt.Errorf("it is not a regular file"))
	}
	settings.CLIConfigFile = filepath.Clean(path)
	return settings, nil
}
