// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeScim holds what the in-memory fake answers, and records, for the alethia scim commands.
// fakeClient (fake_test.go) embeds it; the fake methods below are on *fakeClient, so they can read
// the shared err field.
type fakeScim struct {
	scimStatus *api.ScimStatus
	scimConns  []api.ScimConnection
	scimEvents []api.ScimConnectionEvent

	// recorded calls
	scimCreated      *api.ScimConnectRequest
	scimIssuedFor    string
	scimIssuedReq    *api.ScimCredentialRequest
	scimRevoked      [2]string
	scimDisconnected string
	scimEventsFor    string
}

// scimFakeToken is the token the fake issues, so a test can find where it was printed.
const scimFakeToken = "scim-fake-token-0123456789"

func (f *fakeClient) GetScimStatus() (*api.ScimStatus, error) { return f.scimStatus, f.err }

func (f *fakeClient) ListScimConnections() ([]api.ScimConnection, error) { return f.scimConns, f.err }

func (f *fakeClient) ListScimConnectionEvents(connectionID string) ([]api.ScimConnectionEvent, error) {
	f.scimEventsFor = connectionID
	return f.scimEvents, f.err
}

func (f *fakeClient) CreateScimConnection(req api.ScimConnectRequest) (*api.ScimIssuedCredential, error) {
	f.scimCreated = &req
	if f.err != nil {
		return nil, f.err
	}
	issued := scimFakeIssued("ba_scim_connection_new", req.ScimCredentialRequest)
	name, mode := req.Name, req.AuthMode
	issued.Name, issued.AuthMode = &name, &mode
	return issued, nil
}

func (f *fakeClient) IssueScimCredential(connectionID string, req api.ScimCredentialRequest) (*api.ScimIssuedCredential, error) {
	f.scimIssuedFor, f.scimIssuedReq = connectionID, &req
	if f.err != nil {
		return nil, f.err
	}
	return scimFakeIssued(connectionID, req), nil
}

func (f *fakeClient) RevokeScimCredential(connectionID, credentialID string) error {
	f.scimRevoked = [2]string{connectionID, credentialID}
	return f.err
}

func (f *fakeClient) DecommissionScimConnection(connectionID string) error {
	f.scimDisconnected = connectionID
	return f.err
}

// scimFakeIssued is the credential the fake issues for connectionID.
func scimFakeIssued(connectionID string, req api.ScimCredentialRequest) *api.ScimIssuedCredential {
	return &api.ScimIssuedCredential{
		ConnectionID: connectionID, CredentialID: "ba_scim_credential_new",
		ExpiresAt: "2027-12-04T00:00:00Z", Scopes: req.Scopes, Token: scimFakeToken,
		BaseURL: "https://console.example/api/auth/scim/v2", TokenURL: "https://console.example/api/auth/scim/oauth/token",
	}
}
