// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"fmt"
	"os"
	"strings"
)

// OVHcloud has no keyless federation for an external workload: its OAuth2 flows are authorization
// code and client credentials only, and its one identity-provider integration is SAML for people.
// So an OVH connection is an OAuth2 SERVICE ACCOUNT (client id + secret) whose rights come from an
// IAM policy the customer scopes to one Public Cloud project. The ovh OpenTofu provider exchanges
// the pair for a short-lived access token itself; the runner only exports it for the job.

// ovhDefaultEndpoint is the OVH API region a connection uses when it names none.
const ovhDefaultEndpoint = "ovh-eu"

// ovhEndpoints are the API endpoints an OAuth2 service account can be issued on.
var ovhEndpoints = map[string]bool{"ovh-eu": true, "ovh-ca": true, "ovh-us": true}

// ovhEnvVars are the variables the ovh provider reads, in the order they are exported.
var ovhEnvVars = []string{"OVH_CLIENT_ID", "OVH_CLIENT_SECRET", "OVH_ENDPOINT", "OVH_CLOUD_PROJECT_SERVICE"}

// OVHCredentials is what an OVH connection hands the runner for one job.
type OVHCredentials struct {
	ClientID     string
	ClientSecret string
	Endpoint     string
	ProjectID    string
}

// ActivateOVH exports an OVH service account to the environment the ovh provider reads and returns
// a cleanup that restores every variable's previous value. In self-managed mode Alethia supplies
// nothing: the self-hosted runner must already carry OVH_CLIENT_ID and OVH_CLIENT_SECRET, and they
// are left untouched.
func ActivateOVH(creds OVHCredentials, selfManaged bool) (func(), error) {
	if selfManaged {
		if os.Getenv("OVH_CLIENT_ID") == "" || os.Getenv("OVH_CLIENT_SECRET") == "" {
			return nil, fmt.Errorf("self-managed ovh: expected OVH_CLIENT_ID and OVH_CLIENT_SECRET to be set in this runner's environment")
		}
		return func() {}, nil
	}
	if creds.ClientID == "" || creds.ClientSecret == "" {
		return nil, fmt.Errorf("ovh: the connection delivered no service-account client id and secret")
	}
	if creds.ProjectID == "" {
		return nil, fmt.Errorf("ovh: the connection names no Public Cloud project")
	}
	endpoint := strings.TrimSpace(creds.Endpoint)
	if endpoint == "" {
		endpoint = ovhDefaultEndpoint
	}
	if !ovhEndpoints[endpoint] {
		return nil, fmt.Errorf("ovh: unknown API endpoint %q (want ovh-eu, ovh-ca or ovh-us)", endpoint)
	}
	values := map[string]string{
		"OVH_CLIENT_ID":             creds.ClientID,
		"OVH_CLIENT_SECRET":         creds.ClientSecret,
		"OVH_ENDPOINT":              endpoint,
		"OVH_CLOUD_PROJECT_SERVICE": creds.ProjectID,
	}
	prior := make(map[string]string, len(ovhEnvVars))
	for _, e := range ovhEnvVars {
		prior[e] = os.Getenv(e)
		_ = os.Setenv(e, values[e])
	}
	return func() {
		for _, e := range ovhEnvVars {
			if prev := prior[e]; prev != "" {
				_ = os.Setenv(e, prev)
			} else {
				_ = os.Unsetenv(e)
			}
		}
	}, nil
}
