// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeLicense holds what the in-memory fake answers, and records, for the alethia license commands.
// fakeClient (fake_test.go) embeds it; the fake methods below are on *fakeClient, so they can read
// the shared err field.
type fakeLicense struct {
	licStatus *api.LicenseStatus
	licCheck  *api.LicenseCheck

	// recorded calls: the text each check sent
	licChecked []string
}

func (f *fakeClient) GetLicenseStatus() (*api.LicenseStatus, error) { return f.licStatus, f.err }

func (f *fakeClient) CheckLicense(license string) (*api.LicenseCheck, error) {
	f.licChecked = append(f.licChecked, license)
	if f.err != nil {
		return nil, f.err
	}
	return f.licCheck, nil
}
