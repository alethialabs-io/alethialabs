// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import "testing"

// TestCredentialSecretOutputKey pins the binding-kind → credential-secret output mapping where it now
// lives (moved from the provisioner by the beta seams change, #10663): a database reads the RDS
// master-credentials secret output, and every other kind has none, so its facet fails closed.
func TestCredentialSecretOutputKey(t *testing.T) {
	cases := map[string]string{
		"database": "rds_master_credentials_secret_name",
		"cache":    "",
		"secret":   "",
		"":         "",
	}
	for kind, want := range cases {
		if got := CredentialSecretOutputKey(kind); got != want {
			t.Errorf("CredentialSecretOutputKey(%q) = %q, want %q", kind, got, want)
		}
	}
}
