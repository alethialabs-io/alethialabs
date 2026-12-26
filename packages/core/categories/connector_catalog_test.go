// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package categories

import "testing"

// TestConnectorCatalog_ReadsEveryConnectorAndItsFields holds the client's reading of catalog.json:
// both arrays, unique slugs, and an API-key connector's secret field marked secret.
func TestConnectorCatalog_ReadsEveryConnectorAndItsFields(t *testing.T) {
	seen := map[string]bool{}
	for _, c := range Connectors() {
		if c.Slug == "" || c.Category == "" || c.AuthMethod == "" {
			t.Errorf("a connector with an empty slug, category or auth method: %+v", c)
		}
		if seen[c.Slug] {
			t.Errorf("slug %q appears twice; `alethia connector connect <slug>` could not tell them apart", c.Slug)
		}
		seen[c.Slug] = true
		for _, f := range c.Fields() {
			if f.Key == "" || f.Label == "" {
				t.Errorf("%s has a credential field with no key or label: %+v", c.Slug, f)
			}
		}
		if c.AuthMethod == "api_key" && c.Category != "cloud" && len(c.Fields()) == 0 {
			t.Errorf("API-key connector %q has no credential fields", c.Slug)
		}
	}
	cf, ok := ConnectorBySlug("cloudflare")
	if !ok || len(cf.Fields()) == 0 || !cf.Fields()[0].Secret || cf.Fields()[0].Key != "api_token" {
		t.Fatalf("cloudflare = %+v, %v", cf, ok)
	}
	if gh, ok := ConnectorBySlug("github"); !ok || gh.Category != "git" {
		t.Errorf("github = %+v, %v", gh, ok)
	}
	if _, ok := ConnectorBySlug("nope"); ok {
		t.Error("an unknown slug was found")
	}
}
