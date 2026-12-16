// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// stageReportedKeys is a deploy stage's report whose issuer and keys differ from the cluster's own.
const stageReportedKeys = `{"ClusterName":"prod","GitRefresher":{"issuer":"https://stage.example","jwks":{"keys":[{"kty":"RSA","kid":"stage"}]},"applied":true,"repos":["https://github.com/acme/apps"]}}`

// TestCompleteGitopsBinding_TakesTheKeysFromTheReader (#9522): with a key reader, the binding records
// the reader's issuer and keys for the cluster the stage named, never the ones the stage reported.
func TestCompleteGitopsBinding_TakesTheKeysFromTheReader(t *testing.T) {
	binding := &provisioner.GitCredentialRefresher{BindingID: "bind-1", Repos: []string{"https://github.com/acme/apps"}}
	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, api)
	var asked []string
	reader := func(clusterName string) (string, json.RawMessage, error) {
		asked = append(asked, clusterName)
		return "https://oidc.eks.eu-west-1.amazonaws.com/id/REAL", json.RawMessage(`{"keys":[{"kty":"RSA","kid":"real"}]}`), nil
	}
	w.completeGitopsBinding("job-1", binding, writePlanResult(t, stageReportedKeys), reader, &bytes.Buffer{})
	if len(asked) != 1 || asked[0] != "prod" {
		t.Fatalf("reader asked for %v, want the stage's cluster once", asked)
	}
	if len(api.requests) != 1 || api.requests[0].Issuer != "https://oidc.eks.eu-west-1.amazonaws.com/id/REAL" ||
		!strings.Contains(string(api.requests[0].JWKS), `"kid":"real"`) || strings.Contains(string(api.requests[0].JWKS), "stage") {
		t.Fatalf("registered %+v, want the reader's keys only", api.requests)
	}
}

// TestCompleteGitopsBinding_AFailedReadRegistersNoKeys (#9522): when the reader fails, nothing is
// registered — the stage's report is not a fallback — and the job log says the refresher cannot renew.
func TestCompleteGitopsBinding_AFailedReadRegistersNoKeys(t *testing.T) {
	binding := &provisioner.GitCredentialRefresher{BindingID: "bind-1", Repos: []string{"https://github.com/acme/apps"}}
	api := &bindingAPI{mockAPI: &mockAPI{}}
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, api)
	var stderr bytes.Buffer
	reader := func(string) (string, json.RawMessage, error) { return "", nil, errors.New("cluster not found") }
	w.completeGitopsBinding("job-1", binding, writePlanResult(t, stageReportedKeys), reader, &stderr)
	if len(api.requests) != 0 {
		t.Fatalf("registered %+v after a failed read", api.requests)
	}
	if !strings.Contains(stderr.String(), "cluster not found") || !strings.Contains(stderr.String(), "cannot renew") {
		t.Errorf("a failed read must warn: %q", stderr.String())
	}
}

// TestClusterKeyReaderFor: a templates deploy keeps its stage's read (no reader); a bring-your-own IaC
// deploy gets one.
func TestClusterKeyReaderFor(t *testing.T) {
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, &mockAPI{})
	var out bytes.Buffer
	if w.clusterKeyReaderFor(context.Background(), "job-1", "aws", &types.ProjectConfig{}, &out, &out) != nil {
		t.Error("a templates deploy must keep the stage's own read")
	}
	if w.clusterKeyReaderFor(context.Background(), "job-1", "aws", nil, &out, &out) != nil {
		t.Error("no config must give no reader")
	}
	byo := &types.ProjectConfig{IacSource: &types.ProjectIacSourceConfig{RepoURL: "https://github.com/acme/infra"}}
	if w.clusterKeyReaderFor(context.Background(), "job-1", "aws", byo, &out, &out) == nil {
		t.Error("a bring-your-own IaC deploy must read the keys in a stage of their own")
	}
}

// stubClusterKeysRead replaces the core read for one test, recording what it was asked.
func stubClusterKeysRead(t *testing.T, err error) *[]provisioner.ClusterKeysParams {
	t.Helper()
	prev := readClusterKeysByName
	t.Cleanup(func() { readClusterKeysByName = prev })
	var calls []provisioner.ClusterKeysParams
	readClusterKeysByName = func(_ context.Context, p provisioner.ClusterKeysParams) (string, json.RawMessage, error) {
		calls = append(calls, p)
		if err != nil {
			return "", nil, err
		}
		return "https://oidc.example/id/1", json.RawMessage(`{"keys":[{"kty":"RSA","kid":"k1"}]}`), nil
	}
	return &calls
}

// TestReadClusterKeysInOwnStage runs the cluster_keys stage end to end on the in-process backend: the
// core read gets the named cluster and the job's account, and its answer comes back through the new
// stage's own result.json. A failed read is an error, never empty keys.
func TestReadClusterKeysInOwnStage(t *testing.T) {
	calls := stubClusterKeysRead(t, nil)
	w := NewWithAPI(Config{AlethiaURL: "https://c.example"}, &mockAPI{})
	w.sandbox = sandbox.Passthrough{}
	vc := &types.ProjectConfig{CloudAccountID: "123456789012", Region: "eu-west-1", GitAccessToken: "secret"}
	var out bytes.Buffer

	issuer, jwks, err := w.readClusterKeysInOwnStage(context.Background(), "job-1", "aws", vc, "prod", &out, &out)
	if err != nil || issuer != "https://oidc.example/id/1" || !strings.Contains(string(jwks), `"kid":"k1"`) {
		t.Fatalf("got %q %s %v", issuer, jwks, err)
	}
	if len(*calls) != 1 {
		t.Fatalf("core read called %d times", len(*calls))
	}
	got := (*calls)[0]
	if got.Provider != "aws" || got.ClusterName != "prod" || got.ProjectConfig.CloudAccountID != "123456789012" || got.ProjectConfig.GitAccessToken != "" {
		t.Fatalf("core read got %+v / %+v", got, got.ProjectConfig)
	}
	if vc.GitAccessToken != "secret" {
		t.Error("the payload must not change the caller's config")
	}

	stubClusterKeysRead(t, errors.New("cluster not found"))
	if _, _, err := w.readClusterKeysInOwnStage(context.Background(), "job-1", "aws", vc, "prod", &out, &out); err == nil {
		t.Fatal("a failed read must be an error")
	}
}

// TestClusterKeysPayloadRoundTrips: the payload the container child reconstructs keeps the cluster,
// provider and account, and carries no git token or connector credential.
func TestClusterKeysPayloadRoundTrips(t *testing.T) {
	vc := &types.ProjectConfig{CloudAccountID: "acct", GitAccessToken: "ghs_payloadtoken",
		ConnectorCredentials: []types.ConnectorCredential{{}}}
	stage, err := newStage(sandbox.StageClusterKeys, buildClusterKeysPayload(vc, "gcp", "prod", "job-1"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stage.Payload), "ghs_payloadtoken") {
		t.Fatalf("payload carries the git token: %s", stage.Payload)
	}
	var p stageClusterKeysPayload
	if err := json.Unmarshal(stage.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Provider != "gcp" || p.ClusterName != "prod" || p.CloudAccountID != "acct" || p.JobID != "job-1" {
		t.Fatalf("round-tripped %+v", p)
	}
	if len(vc.ConnectorCredentials) != 1 {
		t.Error("the payload must not change the caller's config")
	}
}
