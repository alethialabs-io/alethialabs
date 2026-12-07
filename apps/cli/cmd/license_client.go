// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// licenseClient is the slice of the control-plane client the alethia license commands call.
//
// apiClient (client.go) embeds it, so EDN-E4-F1 (#8937) adds its methods here, beside the commands
// that call them. Each method is a method of *api.Client, written in packages/core/api/license.go;
// the compile-time check in client.go holds the two together.
type licenseClient interface {
	GetLicenseStatus() (*api.LicenseStatus, error)
	CheckLicense(license string) (*api.LicenseCheck, error)
}
