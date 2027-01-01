// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import "testing"

// TestCredentialSecretOutputKey pins the (cloud, binding kind) → credential-secret output mapping.
// Before #10683 it ignored the cloud and answered the AWS RDS output everywhere, so an Azure or GCP
// database binding referenced a Secret that never existed (service ledger D5). Each output named here
// is emitted by that cloud's project template: infra/templates/project/aws/outputs.tf (RDS),
// aws/outputs_credentials.tf (Redis), azure/outputs_credentials.tf (database and cache) and
// gcp/outputs.tf (Cloud SQL).
func TestCredentialSecretOutputKey(t *testing.T) {
	cases := []struct{ provider, kind, want string }{
		{"aws", "database", "rds_master_credentials_secret_name"},
		{"aws", "cache", "redis_credentials_secret_name"},
		{"azure", "database", "azure_db_credentials_secret_name"},
		{"azure", "cache", "azure_cache_credentials_secret_name"},
		{"gcp", "database", "cloud_sql_credentials_secret"},
		{"gcp", "cache", ""},
		{"hetzner", "database", ""},
		{"hetzner", "cache", ""},
		{"aws", "bucket", ""},
		{"aws", "secret", ""},
		{"aws", "queue", ""},
		{"", "database", ""},
	}
	for _, c := range cases {
		if got := CredentialSecretOutputKey(c.provider, c.kind); got != c.want {
			t.Errorf("CredentialSecretOutputKey(%q, %q) = %q, want %q", c.provider, c.kind, got, c.want)
		}
	}
}
