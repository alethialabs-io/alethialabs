// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package categories

import (
	"encoding/json"
	"fmt"
)

// The connector catalogue as a client reads it: every connector's slug, name, category, how it
// authenticates, and — for an API-key connector — the fields its credential has. `alethia connector
// connect` builds its form and its flag checks from this, the same catalog.json the console's
// connect form is generated from (apps/console/scripts/gen-connectors.mjs), so the two ask for the
// same fields. Which field is secret is the catalogue's word, and a secret field is never taken from
// a flag value.

// CredentialField is one field of a connector's credential.
type CredentialField struct {
	Key      string `json:"key"`
	Label    string `json:"label"`
	Type     string `json:"type"`
	Secret   bool   `json:"secret"`
	Required bool   `json:"required"`
	Help     string `json:"help"`
}

// CatalogConnector is one connector of the catalogue.
type CatalogConnector struct {
	Slug     string `json:"slug"`
	Name     string `json:"name"`
	Category string `json:"category"`
	// AuthMethod is api_key, oauth, iam_role, service_account, service_principal or ram_role.
	AuthMethod string `json:"auth_method"`
	Credential struct {
		Fields []CredentialField `json:"fields"`
	} `json:"credential"`
}

// Fields are the connector's credential fields, in catalogue order. Empty for a connector that is not
// connected with an API key.
func (c CatalogConnector) Fields() []CredentialField {
	return c.Credential.Fields
}

// catalogConnectors is the catalogue, read once: the pluggable providers, then the built-in cloud and
// git connectors.
var catalogConnectors = func() []CatalogConnector {
	var c struct {
		Builtin   []CatalogConnector `json:"builtin"`
		Providers []CatalogConnector `json:"providers"`
	}
	if err := json.Unmarshal(catalogJSON, &c); err != nil {
		panic(fmt.Sprintf("categories: invalid catalog.json: %v", err))
	}
	return append(c.Providers, c.Builtin...)
}()

// Connectors returns every connector of the catalogue, in its order. The slice is a copy.
func Connectors() []CatalogConnector {
	return append([]CatalogConnector(nil), catalogConnectors...)
}

// ConnectorBySlug returns the catalogue's connector with that slug.
func ConnectorBySlug(slug string) (CatalogConnector, bool) {
	for _, c := range catalogConnectors {
		if c.Slug == slug {
			return c, true
		}
	}
	return CatalogConnector{}, false
}
