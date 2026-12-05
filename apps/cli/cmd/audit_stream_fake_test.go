// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeAuditStream holds what the in-memory fake answers, and records, for the alethia audit-stream
// commands. fakeClient (fake_test.go) embeds it; the fake methods below are on *fakeClient, so they
// can read the shared err field.
type fakeAuditStream struct {
	asStatus       *api.AuditStreamStatus
	asDestinations []api.AuditStreamDestination
	// asNoRecord makes every write answer success with no destination.
	asNoRecord bool

	// recorded calls
	asCreated     *api.AuditStreamDestinationRequest
	asUpdatedID   string
	asUpdated     *api.AuditStreamDestinationRequest
	asRevalidated string
	asEnabled     map[string]bool
	asDeleted     string
}

// asFakeAnswer is the destination a write answers for id: the listed one, or a new one.
func (f *fakeClient) asFakeAnswer(id string) *api.AuditStreamDestination {
	if f.asNoRecord {
		return nil
	}
	for _, d := range f.asDestinations {
		if d.ID == id {
			return &d
		}
	}
	return &api.AuditStreamDestination{ID: id, Name: "new", Kind: asKindWebhook, Enabled: true, State: "active"}
}

func (f *fakeClient) GetAuditStreamStatus() (*api.AuditStreamStatus, error) {
	return f.asStatus, f.err
}

func (f *fakeClient) ListAuditStreamDestinations() ([]api.AuditStreamDestination, error) {
	return f.asDestinations, f.err
}

func (f *fakeClient) CreateAuditStreamDestination(req api.AuditStreamDestinationRequest) (*api.AuditStreamDestination, error) {
	f.asCreated = &req
	if f.err != nil {
		return nil, f.err
	}
	return f.asFakeAnswer("00000000-0000-4000-8000-0000000000ff"), nil
}

func (f *fakeClient) UpdateAuditStreamDestination(id string, req api.AuditStreamDestinationRequest) (*api.AuditStreamDestination, error) {
	f.asUpdatedID, f.asUpdated = id, &req
	if f.err != nil {
		return nil, f.err
	}
	return f.asFakeAnswer(id), nil
}

func (f *fakeClient) RevalidateAuditStreamDestination(id string) (*api.AuditStreamDestination, error) {
	f.asRevalidated = id
	if f.err != nil {
		return nil, f.err
	}
	return f.asFakeAnswer(id), nil
}

func (f *fakeClient) SetAuditStreamDestinationEnabled(id string, enabled bool) (*api.AuditStreamDestination, error) {
	if f.asEnabled == nil {
		f.asEnabled = map[string]bool{}
	}
	f.asEnabled[id] = enabled
	if f.err != nil {
		return nil, f.err
	}
	return f.asFakeAnswer(id), nil
}

func (f *fakeClient) DeleteAuditStreamDestination(id string) error {
	f.asDeleted = id
	return f.err
}
