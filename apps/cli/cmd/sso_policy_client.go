// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// ssoPolicyClient is the slice of the control-plane client the alethia sso policy commands call.
//
// apiClient (client.go) embeds it, so EDN-P-sso-policy (#8657) adds its methods here, beside the
// commands that call them, and never edits client.go. Each method is a method of *api.Client,
// written in packages/core/api/sso_policy.go; the compile-time check in client.go holds the two
// together.
type ssoPolicyClient interface {
	GetSsoPolicy() (*api.SsoPolicy, error)
	SetSsoEnforcement(enforced bool) (*api.SsoPolicyUpdated, error)
}
