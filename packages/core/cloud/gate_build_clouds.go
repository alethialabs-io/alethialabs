// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"slices"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The image-build gate, in its own file so the lane that gives each cloud a build destination
// (RUN-BUILD) lifts it by editing this file and its test alone.
//
// A service whose source is a repository has no image until a BUILD job makes one. The console queues
// that BUILD after every successful infrastructure deploy (apps/console/lib/jobs/finalize-build.ts),
// on every cloud. The runner's build (apps/runner/internal/agent/build.go) pushes only to the
// environment's `ecr_repository_urls_map` output, and only the AWS template has one. On every other
// cloud the BUILD fails after the infrastructure is already up, and the service never runs.
// TestBuildCloudsMatchTheTemplates holds this list to the templates that declare that output.

// BuildClouds are the clouds whose project template gives the in-cluster build somewhere to push.
var BuildClouds = []string{"aws"}

// validateServiceBuildCloud refuses a repository-sourced service on a cloud where Alethia cannot build
// its image, before anything is provisioned, with a sentence that names the service and the way out.
// An image-sourced service needs no build and runs on every cloud.
func validateServiceBuildCloud(config *types.ProjectConfig, cloud string) error {
	if slices.Contains(BuildClouds, cloud) {
		return nil
	}
	for _, s := range config.Services {
		if s.Source.Kind != "repo" {
			continue
		}
		return configError(
			fmt.Sprintf("service %q's source", s.Name), "a repository",
			fmt.Sprintf("Alethia builds images from a repository only on AWS today, and %s has nowhere "+
				"to push the image, so this service would never run; set its source to a container "+
				"image you have built", displayCloud(cloud)))
	}
	return nil
}

// displayCloud is how a refusal names any cloud: the display name where one is recorded, else the id.
func displayCloud(cloud string) string {
	if name, ok := cloudDisplayName[cloud]; ok {
		return name
	}
	return cloud
}
