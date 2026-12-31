// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
)

// DECISIONS A-20: `agent setup` writes no access feature by default.

// The CLI's tool groups are the server's TOOL_GROUPS, in the server's order, read from the source,
// and the access group's name is the server's ACCESS_GROUP. A group added to the server fails here
// until setup knows it, so a default written by setup never silently drops a new group.
func TestAgentSetup_ToolGroupsAreTheServers(t *testing.T) {
	root := docsRepoRoot()
	surface, err := os.ReadFile(filepath.Join(root, "apps", "console", "lib", "ai", "mcp", "surface.ts"))
	if err != nil {
		t.Fatalf("read surface.ts: %v", err)
	}
	contract, err := os.ReadFile(filepath.Join(root, "apps", "console", "lib", "ai", "mcp", "identity", "contract.ts"))
	if err != nil {
		t.Fatalf("read identity/contract.ts: %v", err)
	}
	access := regexp.MustCompile(`export const ACCESS_GROUP = "([a-z_]+)";`).FindSubmatch(contract)
	if access == nil || string(access[1]) != agentSetupAccessGroup {
		t.Fatalf("the server's ACCESS_GROUP is not %q", agentSetupAccessGroup)
	}
	block := regexp.MustCompile(`(?s)export const TOOL_GROUPS = \[(.*?)\] as const;`).FindSubmatch(surface)
	if block == nil {
		t.Fatal("surface.ts declares no TOOL_GROUPS")
	}
	var server []string
	for _, entry := range strings.Split(string(block[1]), ",") {
		entry = strings.TrimSpace(entry)
		switch {
		case entry == "":
		case entry == "ACCESS_GROUP":
			server = append(server, agentSetupAccessGroup)
		case strings.HasPrefix(entry, `"`) && strings.HasSuffix(entry, `"`):
			server = append(server, strings.Trim(entry, `"`))
		default:
			t.Fatalf("TOOL_GROUPS entry %q is neither a string nor ACCESS_GROUP", entry)
		}
	}
	if !slices.Equal(server, agentSetupToolGroups) {
		t.Errorf("TOOL_GROUPS = %v, setup knows %v", server, agentSetupToolGroups)
	}
}

// --features resolves to the default (everything but access), every group, or the named groups in
// the server's order; an unknown group is refused.
func TestAgentSetup_FeatureList(t *testing.T) {
	def, err := agentSetupFeatureList(nil)
	if err != nil || slices.Contains(def, agentSetupAccessGroup) || len(def) != len(agentSetupToolGroups)-1 {
		t.Errorf("the default = %v, %v; want every group but access", def, err)
	}
	if all, err := agentSetupFeatureList([]string{"all"}); err != nil || all != nil {
		t.Errorf("all = %v, %v; want no features parameter", all, err)
	}
	if named, err := agentSetupFeatureList([]string{"jobs", " ACCESS ", "docs"}); err != nil ||
		!slices.Equal(named, []string{"docs", "jobs", "access"}) {
		t.Errorf("named = %v, %v; want the server's order", named, err)
	}
	_, err = agentSetupFeatureList([]string{"billing"})
	if e := clierr.From(err); e.Code != clierr.CodeInvalidFlag || !strings.Contains(e.Message, "billing") {
		t.Errorf("an unknown group = %v", err)
	}
}

// The command writes the default into every configuration, and --features all writes none.
func TestAgentSetup_TheCommandLeavesAccessOut(t *testing.T) {
	for name, tc := range map[string]struct {
		args []string
		want string
		not  string
	}{
		"by default":     {nil, "features=" + strings.Join(agentSetupDefaultFeatures(), ","), "access"},
		"--features all": {[]string{"--features", "all"}, "/api/mcp\"", "features="},
		"named":          {[]string{"--features", "access"}, "features=access", ""},
	} {
		t.Run(name, func(t *testing.T) {
			agentSetupReset(t)
			h := projEnv(t, &projServer{})
			dir := t.TempDir()
			args := append([]string{"agent", "setup", "--client", "claude-code", "--dir", dir, "--no-input", "--output", "json"}, tc.args...)
			code, stdout, stderr := projExitCode(t, h, args...)
			if code != 0 {
				t.Fatalf("exit %d:\n%s", code, stderr)
			}
			var got struct {
				Object agentSetupResult `json:"object"`
			}
			if err := json.Unmarshal([]byte(stdout), &got); err != nil {
				t.Fatalf("%v: %s", err, stdout)
			}
			b, err := os.ReadFile(filepath.Join(dir, ".mcp.json"))
			if err != nil {
				t.Fatal(err)
			}
			config := string(b)
			if !strings.Contains(config, tc.want) {
				t.Errorf(".mcp.json does not carry %q:\n%s", tc.want, config)
			}
			if tc.not != "" && strings.Contains(got.Object.MCPURL, tc.not) {
				t.Errorf("the server URL %q carries %q", got.Object.MCPURL, tc.not)
			}
		})
	}
}

// An unknown --features value is refused before anything is written.
func TestAgentSetup_TheCommandRefusesAnUnknownGroup(t *testing.T) {
	agentSetupReset(t)
	h := projEnv(t, &projServer{})
	dir := t.TempDir()
	code, _, stderr := projExitCode(t, h, "agent", "setup", "--client", "claude-code", "--dir", dir,
		"--features", "billing", "--no-input", "--output", "json")
	if code != clierr.ExitUsage || !strings.Contains(stderr, "billing") {
		t.Errorf("exit %d\n%s", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(dir, ".mcp.json")); err == nil {
		t.Error("a refused setup wrote the configuration")
	}
}
