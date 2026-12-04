// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import "fmt"

// The enforced SSO policy (#8657): the `/api/cli/sso-policy` route, which runs the console's own
// enforced single sign-on read and switch as the token's caller. These mirror the wire contract in
// apps/console/lib/validations/cli-sso-policy.ts; sso_policy_contract_test.go strict-decodes the
// generated fixtures into them.

// SsoPolicy is enforced single sign-on as the organization holds it, and what the caller may do with
// it.
type SsoPolicy struct {
	// Entitled reports whether the organization's plan includes enforced SSO.
	Entitled bool `json:"entitled"`
	// Enforced reports whether members must sign in through a verified identity provider.
	Enforced bool `json:"enforced"`
	// ReadOnly reports that the setting cannot be changed: no entitlement, or a lapsed licence.
	ReadOnly bool `json:"read_only"`
	// CanManage reports whether the caller may change it: an owner, on an entitled organization.
	CanManage bool `json:"can_manage"`
	// OwnerEmailCodeBypass is always true: owners keep their email-code entry while it is enforced.
	OwnerEmailCodeBypass bool `json:"owner_email_code_bypass"`
	// VerifiedProviders is how many providers have a verified domain. Switching on needs one.
	VerifiedProviders int `json:"verified_providers"`
	// VerifiedDomains are the verified domains, lowercased.
	VerifiedDomains []string `json:"verified_domains"`
}

// SsoPolicyUpdated is the switch's answer: the policy as it now stands, and whether the call changed
// it.
type SsoPolicyUpdated struct {
	Policy  SsoPolicy `json:"policy"`
	Changed bool      `json:"changed"`
}

// ssoPolicyURL is the enforced-SSO route below the API base.
func (c *Client) ssoPolicyURL() string {
	return fmt.Sprintf("%s/cli/sso-policy", c.baseURL)
}

// GetSsoPolicy returns the organization's enforced SSO policy.
func (c *Client) GetSsoPolicy() (*SsoPolicy, error) {
	var resp struct {
		Policy *SsoPolicy `json:"policy"`
	}
	if err := c.doGet(c.ssoPolicyURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the enforced SSO policy: %w", err)
	}
	return resp.Policy, nil
}

// SetSsoEnforcement turns enforced SSO on or off. Owners keep their email-code entry; the request
// says so rather than leaving it to a default.
func (c *Client) SetSsoEnforcement(enforced bool) (*SsoPolicyUpdated, error) {
	body := struct {
		Enforced             bool `json:"enforced"`
		OwnerEmailCodeBypass bool `json:"owner_email_code_bypass"`
	}{enforced, true}
	var resp SsoPolicyUpdated
	if err := c.doPut(c.ssoPolicyURL(), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to change the enforced SSO policy: %w", err)
	}
	return &resp, nil
}
