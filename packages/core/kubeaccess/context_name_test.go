// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package kubeaccess

import "testing"

// TestContextNameFollowsTheResourceName pins the two paths: a project with a resource name is named
// from it, and one without keeps the name-derived context already in people's kubeconfigs.
func TestContextNameFollowsTheResourceName(t *testing.T) {
	cases := []struct {
		target Target
		want   string
	}{
		{Target{Project: "Web Shop", Env: "prod"}, "alethia-web-shop-prod"},
		{Target{Project: "Плащания", ResourceName: "plashtaniya", Env: "prod"}, "alethia-plashtaniya-prod"},
		{Target{Project: "Тест", ResourceName: "test", Env: "prod"}, "alethia-test-prod"},
	}
	for _, c := range cases {
		got, err := c.target.ContextName()
		if err != nil || got != c.want {
			t.Errorf("ContextName(%+v) = %q, %v; want %q", c.target, got, err, c.want)
		}
	}
}

// TestContextNameRefusesAProjectWithNoName pins that a name the slugifier empties, with no resource
// name to fall back on, is refused rather than producing `alethia--prod`.
func TestContextNameRefusesAProjectWithNoName(t *testing.T) {
	if got, err := (Target{Project: "Плащания", Env: "prod"}).ContextName(); err == nil {
		t.Errorf("ContextName with no usable name = %q, want an error", got)
	}
}
