// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// TestProjectCreate_Shorthand drives `project create --template / --from-scan`: what reaches the
// wire (the template or the scans, stage production, no placement), and each combination refused
// before anything is sent — the same ones POST /api/cli/projects refuses.
func TestProjectCreate_Shorthand(t *testing.T) {
	s := &projServer{}
	h := projEnv(t, s)

	lastCreate := func() map[string]any {
		var body map[string]any
		for _, p := range s.posts {
			if p.Method == "POST" && strings.HasSuffix(p.Path, "/cli/projects") {
				body = p.Body
			}
		}
		return body
	}

	if h.run("project", "create", "shop", "--region", "ca-central-1", "--cloud-account", "ci1",
		"--template", "standard", "--no-manifest", "--no-input", "--output", "json") {
		t.Fatal("project create --template exited fatally")
	}
	body := lastCreate()
	if body["template"] != "standard" || body["stage"] != "production" || body["region"] != "ca-central-1" {
		t.Errorf("template create on the wire = %#v", body)
	}
	if _, present := body["placement_mode"]; present {
		t.Errorf("placement_mode sent with a template: %#v", body)
	}

	if h.run("project", "create", "shop", "--region", "ca-central-1", "--cloud-account", "ci1",
		"--from-scan", "s-1", "--from-scan", "s-2", "--no-manifest", "--no-input", "--output", "json") {
		t.Fatal("project create --from-scan exited fatally")
	}
	if scans, _ := lastCreate()["from_scans"].([]any); len(scans) != 2 || scans[1] != "s-2" {
		t.Errorf("from_scans on the wire = %#v", lastCreate())
	}

	before := len(s.posts)
	for name, args := range map[string][]string{
		"template and scans":     {"--template", "standard", "--from-scan", "s-1"},
		"template and stage":     {"--template", "standard", "--stage", "development"},
		"template and placement": {"--template", "ai", "--placement-mode", "namespace"},
		"template and size":      {"--template", "ai", "--node-size", "4x16"},
		"unknown template":       {"--template", "huge"},
	} {
		argv := append([]string{"project", "create", "x", "--region", "eu-west-1", "--cloud-account", "ci1",
			"--no-manifest", "--no-input", "--output", "json"}, args...)
		if !h.run(argv...) {
			t.Errorf("%s: must be refused", name)
		}
	}
	for _, p := range s.posts[before:] {
		if strings.HasSuffix(p.Path, "/cli/projects") {
			t.Errorf("a refused shorthand reached the control plane: %+v", p)
		}
	}
}

// TestCreateReplayArgs_CarriesTheShorthand: the template and every scan change the project, so the
// replay line names them.
func TestCreateReplayArgs_CarriesTheShorthand(t *testing.T) {
	line := strings.Join(createReplayArgs(api.CreateProjectParams{
		ProjectName: "shop", Region: "eu-west-1", Stage: "production", FromScans: []string{"s-1", "s-2"},
	}, "acct", ""), " ")
	if !strings.Contains(line, "--from-scan s-1 --from-scan s-2") {
		t.Errorf("replay = %q, want both scans", line)
	}
	line = strings.Join(createReplayArgs(api.CreateProjectParams{ProjectName: "shop", Template: "ai"}, "acct", ""), " ")
	if !strings.Contains(line, "--template ai") {
		t.Errorf("replay = %q, want --template ai", line)
	}
}
