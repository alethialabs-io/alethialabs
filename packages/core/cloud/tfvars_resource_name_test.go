// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import "testing"

// TestTfvarsProjectNameIsTheResourceName pins, on every cloud, the name every cloud object is
// derived from: a project with a resource name (its slug, frozen at create) sends that, and a
// project created before resource names existed sends its display name exactly as before, so no
// live resource of an existing project is renamed.
func TestTfvarsProjectNameIsTheResourceName(t *testing.T) {
	// Every provider that writes project_name, civo included (it is not a drift cloud).
	for _, cloudName := range append([]string{"civo"}, driftClouds...) {
		t.Run(cloudName, func(t *testing.T) {
			p, err := NewCloudProvider(cloudName)
			if err != nil {
				t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
			}

			withSlug := minimalConfig()
			withSlug.ProjectName = "Плащания"
			withSlug.ResourceName = "plashtaniya"
			if got := p.ProviderTfvars(withSlug)["project_name"]; got != "plashtaniya" {
				t.Errorf("project_name = %v, want the resource name %q", got, "plashtaniya")
			}

			legacy := minimalConfig()
			legacy.ProjectName = "Web Shop"
			if got := p.ProviderTfvars(legacy)["project_name"]; got != "Web Shop" {
				t.Errorf("project_name = %v, want the unchanged display name %q", got, "Web Shop")
			}
		})
	}
}
