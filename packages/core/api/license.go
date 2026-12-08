// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import "fmt"

// The instance license of a self-managed instance (#8937): the `/api/cli/license` routes, which run
// the console License page's own read and Check a license's own check as the token's caller. These
// mirror the wire contract in apps/console/lib/validations/cli-license.ts; license_contract_test.go
// strict-decodes the generated fixtures into them.

// LicenseStatus is the instance license as the License page shows it, to the caller who asked. The
// instants are ISO 8601 strings; a field the license does not carry is empty.
type LicenseStatus struct {
	// Build is "enterprise" when the enterprise build runs, "community" otherwise.
	Build string `json:"build"`
	// State is active, expiring, grace, expired, invalid, none or unknown.
	State string `json:"state"`
	// LicensedTo is who it is issued to; empty for a caller without license:manage, and when unknown.
	LicensedTo string `json:"licensed_to"`
	// Tier is the licensed tier, as the license spells it.
	Tier string `json:"tier"`
	// ExpiresAt is when it ends; empty for a license with no end, and for none.
	ExpiresAt string `json:"expires_at"`
	// GraceEndsAt is when the grace period after ExpiresAt ends.
	GraceEndsAt string `json:"grace_ends_at"`
	// Capabilities are the features it unlocks now, in display order. Empty unless its state grants.
	Capabilities []string `json:"capabilities"`
	// CanManage reports whether the caller holds license:manage at instance scope.
	CanManage bool `json:"can_manage"`
}

// LicenseCheckReplaces is the installed license a checked one would replace.
type LicenseCheckReplaces struct {
	// ExpiresAt is when the installed license ends; empty when it has no end.
	ExpiresAt string `json:"expires_at"`
}

// LicenseCheck is what checking a license came to. Nothing was stored.
type LicenseCheck struct {
	// Kind is valid, installed, expired, unusable, not-a-license or failed.
	Kind string `json:"kind"`
	// LicensedTo is who it is issued to; set for valid and expired.
	LicensedTo string `json:"licensed_to"`
	// Tier is the licensed tier; set for valid.
	Tier string `json:"tier"`
	// ExpiresAt is when it ends; empty for one with no end.
	ExpiresAt string `json:"expires_at"`
	// GraceEndsAt is when its grace period ends.
	GraceEndsAt string `json:"grace_ends_at"`
	// Capabilities is what installing it would unlock, in display order. Empty unless valid.
	Capabilities []string `json:"capabilities"`
	// CapabilityDelta is how many more (negative: fewer) features than the instance has now; nil
	// unless valid.
	CapabilityDelta *int `json:"capability_delta"`
	// Replaces is the license it would replace; nil when none is installed, and unless valid.
	Replaces *LicenseCheckReplaces `json:"replaces"`
}

// licenseURL is the instance-license route below the API base.
func (c *Client) licenseURL() string {
	return fmt.Sprintf("%s/cli/license", c.baseURL)
}

// GetLicenseStatus returns the instance license, as the caller may see it.
func (c *Client) GetLicenseStatus() (*LicenseStatus, error) {
	var resp struct {
		License *LicenseStatus `json:"license"`
	}
	if err := c.doGet(c.licenseURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the instance license: %w", err)
	}
	return resp.License, nil
}

// CheckLicense verifies license text on the instance and returns what installing it would do. It
// stores nothing.
func (c *Client) CheckLicense(license string) (*LicenseCheck, error) {
	body := struct {
		License string `json:"license"`
	}{license}
	var resp struct {
		Result *LicenseCheck `json:"result"`
	}
	if err := c.doPost(c.licenseURL()+"/check", body, &resp); err != nil {
		return nil, fmt.Errorf("failed to check the license: %w", err)
	}
	return resp.Result, nil
}
