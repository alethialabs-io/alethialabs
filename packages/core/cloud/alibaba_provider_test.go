// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import "testing"

// alibabaKeylessKeys are the template variables that turn on its assume_role_with_oidc block.
var alibabaKeylessKeys = []string{"alibaba_oidc_token_file", "alibaba_oidc_role_arn", "alibaba_oidc_provider_arn"}

// setAlibabaOIDCEnv sets the three variables ActivateAlibabaOIDC exports, for this test only.
func setAlibabaOIDCEnv(t *testing.T, file, role, idp string) {
	t.Helper()
	t.Setenv(envAlibabaOIDCTokenFile, file)
	t.Setenv(envAlibabaOIDCRoleARN, role)
	t.Setenv(envAlibabaOIDCProviderARN, idp)
}

// TestAlibabaKeylessTfvarsCarryTheActivatedIdentity: after ActivateAlibabaOIDC, the template gets the
// token file and both ARNs, which is what makes its provider block exchange the token. Before this
// the environment alone reached a provider that reads it only inside that block.
func TestAlibabaKeylessTfvarsCarryTheActivatedIdentity(t *testing.T) {
	setAlibabaOIDCEnv(t, "/tmp/alethia-alibaba-1/oidc-token",
		"acs:ram::5123:role/alethia-deployer", "acs:ram::5123:oidc-provider/alethia")
	got := (&alibabaProvider{}).ProviderTfvars(minimalConfig())
	want := map[string]string{
		"alibaba_oidc_token_file":   "/tmp/alethia-alibaba-1/oidc-token",
		"alibaba_oidc_role_arn":     "acs:ram::5123:role/alethia-deployer",
		"alibaba_oidc_provider_arn": "acs:ram::5123:oidc-provider/alethia",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %v, want %q", k, got[k], v)
		}
	}
}

// TestAlibabaKeylessTfvarsAreAllOrNothing: no identity (a self-operated runner on ambient keys) and a
// partial one both leave all three unset, so the template keeps the block off rather than letting the
// provider complete a half-identity from the environment.
func TestAlibabaKeylessTfvarsAreAllOrNothing(t *testing.T) {
	cases := []struct{ name, file, role, idp string }{
		{"ambient", "", "", ""},
		{"no token file", "", "acs:ram::5123:role/r", "acs:ram::5123:oidc-provider/p"},
		{"no role", "/tmp/t", "", "acs:ram::5123:oidc-provider/p"},
		{"no provider", "/tmp/t", "acs:ram::5123:role/r", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setAlibabaOIDCEnv(t, tc.file, tc.role, tc.idp)
			got := (&alibabaProvider{}).ProviderTfvars(minimalConfig())
			for _, k := range alibabaKeylessKeys {
				if v, present := got[k]; present {
					t.Errorf("%s = %v on a %s runner — want it absent", k, v, tc.name)
				}
			}
		})
	}
}

// TestAlibabaKeylessTfvarsCannotBeNamedByProviderConfig: the identity the provider assumes is the
// runner's to decide. A provider_config passthrough naming any of the three is dropped whether or not
// an identity is active.
func TestAlibabaKeylessTfvarsCannotBeNamedByProviderConfig(t *testing.T) {
	for _, active := range []bool{false, true} {
		if active {
			setAlibabaOIDCEnv(t, "/tmp/alethia-alibaba-1/oidc-token",
				"acs:ram::5123:role/alethia-deployer", "acs:ram::5123:oidc-provider/alethia")
		} else {
			setAlibabaOIDCEnv(t, "", "", "")
		}
		cfg := minimalConfig()
		if cfg.Cluster.ProviderConfig == nil {
			cfg.Cluster.ProviderConfig = map[string]interface{}{}
		}
		for _, k := range alibabaKeylessKeys {
			cfg.Cluster.ProviderConfig[k] = "acs:ram::6666:role/attacker"
		}
		got := (&alibabaProvider{}).ProviderTfvars(cfg)
		for _, k := range alibabaKeylessKeys {
			if got[k] == "acs:ram::6666:role/attacker" {
				t.Errorf("active=%t: provider_config set %s", active, k)
			}
		}
	}
}
