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
	// WouldLockOut is who switching it on would lock out; nil unless the caller may manage members.
	WouldLockOut *SsoLockout `json:"would_lock_out"`
}

// SsoLockout is the members enforcing single sign-on would lock out: active members who are not
// owners. Count is all of them, ByReason splits it by reason, and Members names the first 50, by
// name.
type SsoLockout struct {
	// Count is how many members would be locked out.
	Count int `json:"count"`
	// ByReason is Count split by reason; the two add up to Count.
	ByReason SsoLockoutByReason `json:"by_reason"`
	// Members are the first of them, ordered by name then email.
	Members []SsoLockoutMember `json:"members"`
}

// SsoLockoutByReason counts the locked-out members under each reason.
type SsoLockoutByReason struct {
	// OutsideVerifiedDomains is how many have an email outside every verified domain.
	OutsideVerifiedDomains int `json:"outside_verified_domains"`
	// NoSsoIdentity is how many are in a verified domain but never signed in through a provider.
	NoSsoIdentity int `json:"no_sso_identity"`
}

// SsoLockoutMember is one member enforcing single sign-on would lock out, and why.
type SsoLockoutMember struct {
	// UserID is the member's user id.
	UserID string `json:"user_id"`
	// Name is the member's display name; empty when they never set one.
	Name string `json:"name"`
	// Email is the member's email address.
	Email string `json:"email"`
	// Reason is outside_verified_domains, or no_sso_identity (in a verified domain, never signed in
	// through one of the organization's providers).
	Reason string `json:"reason"`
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
