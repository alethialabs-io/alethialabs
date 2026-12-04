// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// groupMappingClient is the slice of the control-plane client the alethia sso groups commands call.
//
// Empty on purpose (EDN-P0, #8649): apiClient (client.go) embeds it, so EDN-P-group-mapping (#8658) adds its methods
// here, beside the commands that call them, and never edits client.go. Each method it adds is a
// method of *api.Client, written in packages/core/api/group_mapping*.go; the compile-time check in client.go
// holds the two together.
type groupMappingClient interface{}
