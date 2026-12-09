// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// envOf returns a getenv over a fixed map.
func envOf(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

// TestLoadEngineSettings_EngineSource covers each ALETHIA_ENGINE_SOURCE value at start-up.
func TestLoadEngineSettings_EngineSource(t *testing.T) {
	noStat := func(string) (os.FileInfo, error) {
		t.Fatal("stat called although TF_CLI_CONFIG_FILE is unset")
		return nil, nil
	}
	cases := []struct {
		raw  string
		want tofu.EngineSource
	}{
		{"", tofu.EngineSource{Kind: tofu.EngineSourceKindUpstream}},
		{"upstream", tofu.EngineSource{Kind: tofu.EngineSourceKindUpstream}},
		{"baked-only", tofu.EngineSource{Kind: tofu.EngineSourceKindBakedOnly}},
		{"mirror:https://mirror.example/tofu/", tofu.EngineSource{Kind: tofu.EngineSourceKindMirror, MirrorURL: "https://mirror.example/tofu"}},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			got, err := LoadEngineSettings(envOf(map[string]string{EngineSourceEnv: tc.raw}), noStat)
			if err != nil {
				t.Fatalf("LoadEngineSettings err = %v", err)
			}
			if got.Source != tc.want || got.CLIConfigFile != "" {
				t.Fatalf("LoadEngineSettings = %+v, want source %+v and no CLI config file", got, tc.want)
			}
		})
	}

	t.Run("invalid stops start-up", func(t *testing.T) {
		_, err := LoadEngineSettings(envOf(map[string]string{EngineSourceEnv: "mirror:http://mirror.example"}), noStat)
		want := `ALETHIA_ENGINE_SOURCE="mirror:http://mirror.example" is not valid. Use upstream, baked-only, or mirror:<https URL>.`
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v, want %q", err, want)
		}
	})
}

// TestLoadEngineSettings_CLIConfigFile covers the TF_CLI_CONFIG_FILE pass-through check: a readable
// file is kept, anything else stops start-up with the named text.
func TestLoadEngineSettings_CLIConfigFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "tofurc")
	if err := os.WriteFile(file, []byte("provider_installation {\n  network_mirror {\n    url = \"https://mirror.example/providers/\"\n  }\n}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("a readable file passes through", func(t *testing.T) {
		got, err := LoadEngineSettings(envOf(map[string]string{CLIConfigFileEnv: file}), os.Stat)
		if err != nil {
			t.Fatalf("LoadEngineSettings err = %v", err)
		}
		if got.CLIConfigFile != file || got.Source.Kind != tofu.EngineSourceKindUpstream {
			t.Fatalf("LoadEngineSettings = %+v, want CLIConfigFile %q and upstream", got, file)
		}
	})

	refused := []struct {
		name, path, reason string
	}{
		{"missing", filepath.Join(dir, "absent"), "no such file or directory"},
		{"a directory", dir, "it is not a regular file"},
		{"relative", "tofurc", "the path is not absolute"},
	}
	for _, tc := range refused {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadEngineSettings(envOf(map[string]string{CLIConfigFileEnv: tc.path}), os.Stat)
			prefix := "TF_CLI_CONFIG_FILE=" + tc.path + " cannot be read: "
			if err == nil || !strings.HasPrefix(err.Error(), prefix) || !strings.Contains(err.Error(), tc.reason) || !strings.HasSuffix(err.Error(), ".") {
				t.Fatalf("err = %v, want %q…%q.", err, prefix, tc.reason)
			}
		})
	}

	t.Run("an invalid engine source is reported before the file is read", func(t *testing.T) {
		_, err := LoadEngineSettings(envOf(map[string]string{EngineSourceEnv: "offline", CLIConfigFileEnv: file}), func(string) (os.FileInfo, error) {
			t.Fatal("stat called after an invalid engine source")
			return nil, nil
		})
		if err == nil || !strings.HasPrefix(err.Error(), `ALETHIA_ENGINE_SOURCE="offline" is not valid.`) {
			t.Fatalf("err = %v, want the engine-source refusal", err)
		}
	})
}
