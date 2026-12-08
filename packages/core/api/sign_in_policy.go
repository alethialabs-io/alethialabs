// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"strconv"
)

// The sign-in policy (#8661): the `/api/cli/sign-in-policy` route, which runs the console's own
// second-factor and session-lifetime read and its one write path as the token's caller. These mirror
// the wire contract in apps/console/lib/validations/cli-sign-in-policy.ts;
// sign_in_policy_contract_test.go strict-decodes the generated fixtures into them.

// SignInPolicy is the organization's second-factor and session-lifetime policy, what its plan
// includes, and whether the caller may change it.
type SignInPolicy struct {
	// RequireSecondFactor reports whether every member must prove a second factor to act.
	RequireSecondFactor bool `json:"require_second_factor"`
	// PhishingResistantOnly reports whether only a passkey or security key counts as that factor.
	PhishingResistantOnly bool `json:"second_factor_phishing_resistant_only"`
	// RequireIdpMfa reports whether a sign-in through the identity provider must have done MFA there.
	RequireIdpMfa bool `json:"require_idp_mfa_claim"`
	// SessionMaxAgeMinutes is the absolute session lifetime; nil is the instance default.
	SessionMaxAgeMinutes *int `json:"session_max_age_minutes"`
	// SessionIdleMinutes is the idle timeout; nil is none.
	SessionIdleMinutes *int `json:"session_idle_minutes"`
	// SecondFactorEntitled reports whether the plan includes the second-factor settings (Pro and up).
	SecondFactorEntitled bool `json:"second_factor_entitled"`
	// SessionPolicyEntitled reports whether the plan includes the session lifetimes (Enterprise).
	SessionPolicyEntitled bool `json:"session_policy_entitled"`
	// CanEdit reports whether the caller may change the policy: an active owner.
	CanEdit bool `json:"can_edit"`
	// WouldStepUp is who requiring a second factor would step up, counted under the current policy's
	// passkeys-only setting, or under the proposed one GetSignInPolicyStepUp sent; nil unless the
	// caller may manage members.
	WouldStepUp *SignInStepUp `json:"would_step_up"`
}

// SignInStepUp is the members requiring a second factor would step up: active members, owners
// included. Count is all of them; Members names the first 50, by name.
type SignInStepUp struct {
	// Count is how many members would be stepped up.
	Count int `json:"count"`
	// Members are the first of them, ordered by name then email.
	Members []SignInStepUpMember `json:"members"`
}

// SignInStepUpMember is one member requiring a second factor would step up, and why.
type SignInStepUpMember struct {
	// UserID is the member's user id.
	UserID string `json:"user_id"`
	// Name is the member's display name; empty when they never set one.
	Name string `json:"name"`
	// Email is the member's email address.
	Email string `json:"email"`
	// Reason is no_second_factor, or not_phishing_resistant (only an authenticator app, while only a
	// passkey or security key counts).
	Reason string `json:"reason"`
}

// SignInPolicyUpdated is a change's answer: the policy as it now stands, and whether the call
// changed it.
type SignInPolicyUpdated struct {
	Policy  SignInPolicy `json:"policy"`
	Changed bool         `json:"changed"`
}

// Lifetime is a session lifetime to set: Minutes, or the default when Default is true.
type Lifetime struct {
	Minutes int
	Default bool
}

// value is the lifetime as the request carries it: minutes, or null for the default.
func (l Lifetime) value() *int {
	if l.Default {
		return nil
	}
	m := l.Minutes
	return &m
}

// SignInPolicyChange is a change to the policy: every nil field is left as it is.
type SignInPolicyChange struct {
	RequireSecondFactor   *bool
	PhishingResistantOnly *bool
	RequireIdpMfa         *bool
	SessionMaxAge         *Lifetime
	SessionIdle           *Lifetime
}

// Body is the change as the route takes it: only the fields it names.
func (c SignInPolicyChange) Body() map[string]any {
	body := map[string]any{}
	if c.RequireSecondFactor != nil {
		body["require_second_factor"] = *c.RequireSecondFactor
	}
	if c.PhishingResistantOnly != nil {
		body["second_factor_phishing_resistant_only"] = *c.PhishingResistantOnly
	}
	if c.RequireIdpMfa != nil {
		body["require_idp_mfa_claim"] = *c.RequireIdpMfa
	}
	if c.SessionMaxAge != nil {
		body["session_max_age_minutes"] = c.SessionMaxAge.value()
	}
	if c.SessionIdle != nil {
		body["session_idle_minutes"] = c.SessionIdle.value()
	}
	return body
}

// signInPolicyURL is the sign-in policy route below the API base.
func (c *Client) signInPolicyURL() string {
	return fmt.Sprintf("%s/cli/sign-in-policy", c.baseURL)
}

// GetSignInPolicy returns the organization's sign-in policy.
func (c *Client) GetSignInPolicy() (*SignInPolicy, error) {
	var resp struct {
		Policy *SignInPolicy `json:"policy"`
	}
	if err := c.doGet(c.signInPolicyURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the sign-in policy: %w", err)
	}
	return resp.Policy, nil
}

// GetSignInPolicyStepUp returns the organization's sign-in policy with WouldStepUp counted as if
// only a passkey or security key counted (phishingResistantOnly true) or as if an authenticator app
// counted too (false): who a change to that setting would step up. The policy itself is as it stands.
func (c *Client) GetSignInPolicyStepUp(phishingResistantOnly bool) (*SignInPolicy, error) {
	var resp struct {
		Policy *SignInPolicy `json:"policy"`
	}
	endpoint := c.signInPolicyURL() + "?proposed_phishing_resistant_only=" + strconv.FormatBool(phishingResistantOnly)
	if err := c.doGet(endpoint, &resp); err != nil {
		return nil, fmt.Errorf("failed to read who the change would step up: %w", err)
	}
	return resp.Policy, nil
}

// UpdateSignInPolicy changes the settings the change names and leaves the rest as they are.
func (c *Client) UpdateSignInPolicy(change SignInPolicyChange) (*SignInPolicyUpdated, error) {
	var resp SignInPolicyUpdated
	if err := c.doPut(c.signInPolicyURL(), change.Body(), &resp); err != nil {
		return nil, fmt.Errorf("failed to change the sign-in policy: %w", err)
	}
	return &resp, nil
}
