// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// allGateClouds is every cloud a provider exists for; each gate test asks every one of them.
var allGateClouds = []string{"aws", "azure", "gcp", "alibaba", "hetzner", "civo"}

// withSource returns the realistic config carrying one deployment service with the given source.
func withSource(src types.ProjectServiceSource) *types.ProjectConfig {
	c := realisticConfig()
	c.Services = []types.ProjectServiceConfig{{Name: "web", Type: types.ServiceWorkloadTypeDeployment, Source: src}}
	return c
}

// TestRepoSourcedServiceRefusedWhereNothingBuildsIt pins both directions on every cloud (ledger D18):
// a repository-sourced service is accepted where the build has a destination and refused everywhere
// else with a sentence naming the service and the way out; an image-sourced service is accepted on
// every cloud. Before the gate every cloud accepted the repository source and the BUILD failed later.
func TestRepoSourcedServiceRefusedWhereNothingBuildsIt(t *testing.T) {
	repo := types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/acme/web", Path: "."}
	image := types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/web@sha256:" + strings.Repeat("b", 64)}
	for _, cloudName := range allGateClouds {
		t.Run(cloudName, func(t *testing.T) {
			p, err := NewCloudProvider(cloudName)
			if err != nil {
				t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
			}
			if err := p.ValidateConfig(withSource(image)); err != nil {
				t.Errorf("%s refused an image-sourced service: %v", cloudName, err)
			}
			err = p.ValidateConfig(withSource(repo))
			if slices.Contains(BuildClouds, cloudName) {
				if err != nil {
					t.Errorf("%s refused a repository-sourced service, but it can build one: %v", cloudName, err)
				}
				return
			}
			if err == nil {
				t.Fatalf("%s accepted a repository-sourced service it has nowhere to build", cloudName)
			}
			for _, want := range []string{`service "web"'s source`, "set its source to a container image", displayCloud(cloudName)} {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("refusal %q does not say %q", err, want)
				}
			}
		})
	}
}

// TestBuildCloudsMatchTheTemplates holds BuildClouds to what the runner's build reads: the
// `ecr_repository_urls_map` output. A cloud whose template starts declaring a build destination under
// that name must join the list (and the gate lifts for it); a cloud in the list whose template drops
// it must leave.
func TestBuildCloudsMatchTheTemplates(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	const output = "ecr_repository_urls_map"
	build, err := os.ReadFile(filepath.Join(root, "apps/runner/internal/agent/build.go"))
	if err != nil {
		t.Fatalf("read the runner's build: %v", err)
	}
	if !strings.Contains(string(build), `"`+output+`"`) {
		t.Fatalf("the runner's build no longer reads %q — re-derive BuildClouds from what it reads now", output)
	}
	declares := regexp.MustCompile(`(?m)^output\s+"` + output + `"`)
	var have []string
	for _, cloudName := range allGateClouds {
		files, err := filepath.Glob(filepath.Join(root, "infra/templates/project", cloudName, "*.tf"))
		if err != nil || len(files) == 0 {
			t.Fatalf("no .tf files for %s: %v", cloudName, err)
		}
		for _, f := range files {
			src, err := os.ReadFile(f)
			if err != nil {
				t.Fatalf("read %s: %v", f, err)
			}
			if declares.Match(src) {
				have = append(have, cloudName)
				break
			}
		}
	}
	want := slices.Clone(BuildClouds)
	sort.Strings(want)
	sort.Strings(have)
	if !slices.Equal(have, want) {
		t.Errorf("templates declaring %s: %v, BuildClouds: %v", output, have, want)
	}
}
