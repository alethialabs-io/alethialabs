// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestGenerateAppManifests_ReadOnlyProviderEmptyRepo pins #6641: an empty apps repo on a provider
// whose linked token is read-only (GitLab, Bitbucket) is not pushed to and does not fail the deploy;
// the operator gets one notice naming what to commit. GitHub, and a console that names no provider,
// still get the scaffold pushed. The fixture repo is writable, so "no new commit" proves the
// generator chose not to push rather than that a push was refused.
func TestGenerateAppManifests_ReadOnlyProviderEmptyRepo(t *testing.T) {
	tests := []struct {
		name        string
		provider    string
		appsPath    string
		seedFiles   map[string]string
		wantCommits int
		wantNotice  []string // substrings of the single returned warning; nil → no warnings
		wantFiles   []string
	}{
		{
			name:        "gitlab: empty repo is not pushed to and the operator is told what to commit",
			provider:    git.ProviderGitLab,
			wantCommits: 1,
			wantNotice:  []string{"GitLab", "the repository root", "web, api", "Deployment and a Service"},
		},
		{
			name:        "bitbucket: empty apps_path is not pushed to and the notice names the path",
			provider:    git.ProviderBitbucket,
			appsPath:    "deploy/apps",
			wantCommits: 1,
			wantNotice:  []string{"Bitbucket", "deploy/apps/", "web, api"},
		},
		{
			name:        "gitlab: a bring-your-own repo is still left untouched without a notice",
			provider:    git.ProviderGitLab,
			seedFiles:   map[string]string{"deployment.yaml": "kind: Deployment\n"},
			wantCommits: 1,
		},
		{
			name:        "github: the scaffold is pushed as before",
			provider:    git.ProviderGitHub,
			wantCommits: 2,
			wantFiles:   []string{"alethia/services/web/web.yaml", "alethia/services/api/api.yaml"},
		},
		{
			name:        "no provider named (older console): the scaffold is pushed as before",
			provider:    "",
			wantCommits: 2,
			wantFiles:   []string{"alethia/services/web/web.yaml", "alethia/services/api/api.yaml"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			bare := newBareAppsRepo(t, tc.seedFiles)
			vc := &types.ProjectConfig{ProjectName: "acme"}
			vc.Repositories.AppsDestinationRepo = "file://" + bare
			vc.Repositories.AppsPath = tc.appsPath
			vc.Services = []types.ProjectServiceConfig{imageService("web", "nginx:1.27"), imageService("api", "api:1.0")}
			if tc.provider != "" {
				vc.GitProviders = map[string]string{vc.Repositories.AppsDestinationRepo: tc.provider}
			}

			var out, errb bytes.Buffer
			warnings, keyless, err := generateAppManifests(t.Context(), vc, nil, "tok", nil, &out, &errb)
			if err != nil {
				t.Fatalf("generateAppManifests must not fail the deploy: %v", err)
			}
			if len(keyless) != 0 {
				t.Errorf("no keyless binding reaches the cluster, got %v", keyless)
			}
			if got := commitCount(t, bare); got != tc.wantCommits {
				t.Errorf("commit count = %d, want %d", got, tc.wantCommits)
			}

			if tc.wantNotice == nil {
				if len(warnings) != 0 {
					t.Errorf("expected no warnings, got %v", warnings)
				}
			} else {
				if len(warnings) != 1 {
					t.Fatalf("expected exactly one notice, got %v", warnings)
				}
				for _, sub := range tc.wantNotice {
					if !strings.Contains(warnings[0], sub) {
						t.Errorf("notice %q does not mention %q", warnings[0], sub)
					}
				}
				if !strings.Contains(out.String(), warnings[0]) {
					t.Errorf("the notice must also be in the deploy log, got %q", out.String())
				}
				if strings.Contains(warnings[0], "tok") {
					t.Errorf("the notice must never carry the token: %q", warnings[0])
				}
			}

			files := readBareRepo(t, bare)
			for _, want := range tc.wantFiles {
				if _, ok := files[want]; !ok {
					t.Errorf("expected %s in the apps repo, got %v", want, keysOf(files))
				}
			}
		})
	}
}
