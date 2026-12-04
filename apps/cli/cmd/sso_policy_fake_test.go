// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeSsoPolicy holds what the in-memory fake answers, and records, for the alethia sso policy
// commands. fakeClient (fake_test.go) embeds it; the fake methods below are on *fakeClient, so they
// can read the shared err field.
type fakeSsoPolicy struct {
	spPolicy *api.SsoPolicy
	// spSetErr, when set, is what the switch answers instead of the shared err, so a test can let
	// the read succeed and the write fail.
	spSetErr error

	// recorded calls
	spSet []bool
}

func (f *fakeClient) GetSsoPolicy() (*api.SsoPolicy, error) { return f.spPolicy, f.err }

func (f *fakeClient) SetSsoEnforcement(enforced bool) (*api.SsoPolicyUpdated, error) {
	f.spSet = append(f.spSet, enforced)
	if f.spSetErr != nil {
		return nil, f.spSetErr
	}
	if f.err != nil {
		return nil, f.err
	}
	changed := f.spPolicy == nil || f.spPolicy.Enforced != enforced
	policy := api.SsoPolicy{Entitled: true, Enforced: enforced, CanManage: true, OwnerEmailCodeBypass: true}
	if f.spPolicy != nil {
		policy = *f.spPolicy
		policy.Enforced = enforced
	}
	return &api.SsoPolicyUpdated{Policy: policy, Changed: changed}, nil
}
