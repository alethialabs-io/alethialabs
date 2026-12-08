// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// signInPolicyClient is the slice of the control-plane client the alethia sign-in-policy commands call.
//
// apiClient (client.go) embeds it, so EDN-P-sign-in-policy (#8661) adds its methods here, beside the
// commands that call them, and never edits client.go. Each method is a method of *api.Client,
// written in packages/core/api/sign_in_policy.go; the compile-time check in client.go holds the two
// together.
type signInPolicyClient interface {
	GetSignInPolicy() (*api.SignInPolicy, error)
	GetSignInPolicyStepUp(phishingResistantOnly bool) (*api.SignInPolicy, error)
	UpdateSignInPolicy(change api.SignInPolicyChange) (*api.SignInPolicyUpdated, error)
}
