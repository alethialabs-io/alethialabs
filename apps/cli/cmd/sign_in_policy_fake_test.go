// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeSignInPolicy holds what the in-memory fake answers, and records, for the alethia
// sign-in-policy commands. fakeClient (fake_test.go) embeds it; the fake methods below are on
// *fakeClient, so they can read the shared err field.
type fakeSignInPolicy struct {
	sipPolicy *api.SignInPolicy
	// sipSetErr, when set, is what the change answers instead of the shared err, so a test can let
	// the read succeed and the write fail.
	sipSetErr error

	// recorded calls
	sipSet []api.SignInPolicyChange
}

func (f *fakeClient) GetSignInPolicy() (*api.SignInPolicy, error) { return f.sipPolicy, f.err }

func (f *fakeClient) UpdateSignInPolicy(change api.SignInPolicyChange) (*api.SignInPolicyUpdated, error) {
	f.sipSet = append(f.sipSet, change)
	if f.sipSetErr != nil {
		return nil, f.sipSetErr
	}
	if f.err != nil {
		return nil, f.err
	}
	policy := api.SignInPolicy{CanEdit: true, SecondFactorEntitled: true, SessionPolicyEntitled: true}
	if f.sipPolicy != nil {
		policy = *f.sipPolicy
	}
	before := policy
	if change.RequireSecondFactor != nil {
		policy.RequireSecondFactor = *change.RequireSecondFactor
	}
	if change.PhishingResistantOnly != nil {
		policy.PhishingResistantOnly = *change.PhishingResistantOnly
	}
	if change.RequireIdpMfa != nil {
		policy.RequireIdpMfa = *change.RequireIdpMfa
	}
	if change.SessionMaxAge != nil {
		policy.SessionMaxAgeMinutes = fakeLifetime(change.SessionMaxAge)
	}
	if change.SessionIdle != nil {
		policy.SessionIdleMinutes = fakeLifetime(change.SessionIdle)
	}
	changed := policy.RequireSecondFactor != before.RequireSecondFactor ||
		policy.PhishingResistantOnly != before.PhishingResistantOnly ||
		policy.RequireIdpMfa != before.RequireIdpMfa ||
		!fakeSameMinutes(policy.SessionMaxAgeMinutes, before.SessionMaxAgeMinutes) ||
		!fakeSameMinutes(policy.SessionIdleMinutes, before.SessionIdleMinutes)
	return &api.SignInPolicyUpdated{Policy: policy, Changed: changed}, nil
}

// fakeLifetime is a lifetime as the policy stores it: nil for the default.
func fakeLifetime(l *api.Lifetime) *int {
	if l.Default {
		return nil
	}
	m := l.Minutes
	return &m
}

// fakeSameMinutes reports whether two stored lifetimes are the same.
func fakeSameMinutes(a, b *int) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
