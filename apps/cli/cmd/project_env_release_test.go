// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// `alethia project env release` (#6927) over a scripted client. Who waits for a person is the
// control plane's decision; what is pinned here is what the command does with each answer: a
// person's release is sent once and reported, an approval_required answer exits 9 under --no-wait
// or agent mode and otherwise waits for the decision and sends the SAME release again, the bundle
// is written before anything is released and never over a file, and a refusal (a non-owner) leaves
// nothing behind.

const releaseTestDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// scriptedRelease is a releaseClient whose release answers `answers` in turn.
type scriptedRelease struct {
	downloadErr error
	answers     []*api.ReleaseResponse
	reads       []string
	downloads   int
	releases    []api.ReleaseRequest
	polls       int
}

func (s *scriptedRelease) ListEnvironments(string) ([]api.Environment, error) { return nil, nil }

func (s *scriptedRelease) RequestApproval(string, string, string) (*api.ApprovalResponse, error) {
	return nil, errors.New("a release never requests an approval through the plan flow")
}

func (s *scriptedRelease) GetApproval(id string) (*api.ApprovalResponse, error) {
	status := api.ApprovalStatusApproved
	if len(s.reads) > 0 {
		status = s.reads[min(s.polls, len(s.reads)-1)]
	}
	s.polls++
	return &api.ApprovalResponse{Approval: releaseTestApproval(status)}, nil
}

func (s *scriptedRelease) DownloadHandoverBundle(project, env string) (*api.HandoverBundle, error) {
	s.downloads++
	if s.downloadErr != nil {
		return nil, s.downloadErr
	}
	return &api.HandoverBundle{
		Bytes: []byte("tar"), SHA256: releaseTestDigest, Resources: 47,
		FileName: "shop-prod-handover.tar.gz", Ref: "shop/prod",
	}, nil
}

func (s *scriptedRelease) ReleaseEnvironment(project string, body api.ReleaseRequest) (*api.ReleaseResponse, error) {
	s.releases = append(s.releases, body)
	return s.answers[min(len(s.releases)-1, len(s.answers)-1)], nil
}

// releaseTestApproval is a release approval in `status`.
func releaseTestApproval(status string) api.Approval {
	return api.Approval{
		ID: testApprovalID, Status: status, Operation: api.ApprovalOperationRelease, ProjectID: "p1",
		EnvironmentID: "e1", PlanJobID: "j1", DigestPrefix: "aaaaaaaa", ExpiresAt: "2026-12-04T12:00:00Z",
	}
}

// released is the answer of a release that happened.
func released(approvalID *string) *api.ReleaseResponse {
	n := 47
	return &api.ReleaseResponse{Status: api.ReleaseStatusReleased, BundleSHA256: releaseTestDigest, Resources: &n, ApprovalID: approvalID}
}

// approvalNeeded is the answer of a release that waits for a person.
func approvalNeeded() *api.ReleaseResponse {
	a := releaseTestApproval(api.ApprovalStatusPending)
	return &api.ReleaseResponse{
		Status: api.ReleaseStatusApprovalRequired, BundleSHA256: releaseTestDigest,
		Approval: &a, ApprovePath: "/acme/~/approvals?selected=" + testApprovalID,
	}
}

// releaseOpts are the options of a scripted, non-interactive release writing into dir.
func releaseOpts(dir string) envReleaseOptions {
	return envReleaseOptions{
		Project: "shop", Env: "prod", Reason: "Managed by our own pipeline now", Yes: true,
		Out: filepath.Join(dir, "bundle.tar.gz"),
	}
}

func TestEnvRelease_APersonsReleaseIsSentOnceWithTheBundlesDigest(t *testing.T) {
	dir := t.TempDir()
	c := &scriptedRelease{answers: []*api.ReleaseResponse{released(nil)}}
	p, out := approvalTestPrinter(Mode{})

	if err := releaseEnvironment(context.Background(), p, c, releaseOpts(dir)); err != nil {
		t.Fatalf("release: %v", err)
	}
	want := api.ReleaseRequest{Env: "prod", Confirm: "shop/prod", Reason: "Managed by our own pipeline now", BundleSHA256: releaseTestDigest}
	if len(c.releases) != 1 || c.releases[0] != want {
		t.Fatalf("releases sent = %+v, want exactly %+v", c.releases, want)
	}
	if !strings.Contains(out.String(), "Released shop/prod") {
		t.Errorf("the result does not say what was released:\n%s", out)
	}
	info, err := os.Stat(filepath.Join(dir, "bundle.tar.gz"))
	if err != nil {
		t.Fatalf("the bundle was not written: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("the bundle holds a state that can carry secrets; mode = %v, want 0600", info.Mode().Perm())
	}
}

func TestEnvRelease_ApprovalRequiredExitsNineUnderNoWaitAndAgentMode(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mode   Mode
		noWait bool
	}{
		{"--no-wait", Mode{}, true},
		{"agent mode", Mode{Agent: true, NoInput: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &scriptedRelease{answers: []*api.ReleaseResponse{approvalNeeded()}}
			p, out := approvalTestPrinter(tc.mode)
			o := releaseOpts(t.TempDir())
			o.NoWait = tc.noWait

			err := releaseEnvironment(context.Background(), p, c, o)
			if code := clierr.From(err).Code; code != clierr.CodeApprovalRequired {
				t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeApprovalRequired)
			}
			if len(c.releases) != 1 || c.polls != 0 {
				t.Errorf("sent %d release(s) and polled %d time(s); want one release and no wait", len(c.releases), c.polls)
			}
			if !strings.Contains(out.String(), "aaaaaaaa") || !strings.Contains(err.Error(), "nothing was released") {
				t.Errorf("the page and the digest prefix must be printed, and the error must say nothing was released:\n%s\n%v", out, err)
			}
		})
	}
}

func TestEnvRelease_WaitsForThePersonThenSendsTheSameReleaseAgain(t *testing.T) {
	fastApprovalPolls(t)
	id := testApprovalID
	c := &scriptedRelease{
		answers: []*api.ReleaseResponse{approvalNeeded(), released(&id)},
		reads:   []string{api.ApprovalStatusPending, api.ApprovalStatusApproved},
	}
	p, _ := approvalTestPrinter(Mode{})

	if err := releaseEnvironment(context.Background(), p, c, releaseOpts(t.TempDir())); err != nil {
		t.Fatalf("release: %v", err)
	}
	if len(c.releases) != 2 || c.releases[0] != c.releases[1] {
		t.Fatalf("want the same release sent twice (before and after the approval), got %+v", c.releases)
	}
	if c.downloads != 1 {
		t.Errorf("the bundle was downloaded %d times; the approved release is bound to the first", c.downloads)
	}
}

func TestEnvRelease_ARejectedApprovalReleasesNothing(t *testing.T) {
	fastApprovalPolls(t)
	c := &scriptedRelease{
		answers: []*api.ReleaseResponse{approvalNeeded()},
		reads:   []string{api.ApprovalStatusRejected},
	}
	p, _ := approvalTestPrinter(Mode{})

	err := releaseEnvironment(context.Background(), p, c, releaseOpts(t.TempDir()))
	if code := clierr.From(err).Code; code != clierr.CodeApprovalRejected {
		t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeApprovalRejected)
	}
	if len(c.releases) != 1 {
		t.Errorf("a rejected approval must not be followed by a second release; sent %d", len(c.releases))
	}
}

func TestEnvRelease_DownloadOnlyWritesTheBundleAndReleasesNothing(t *testing.T) {
	dir := t.TempDir()
	c := &scriptedRelease{}
	p, _ := approvalTestPrinter(Mode{NoInput: true})
	o := envReleaseOptions{Project: "shop", Env: "prod", DownloadOnly: true, Out: filepath.Join(dir, "b.tar.gz")}

	if err := releaseEnvironment(context.Background(), p, c, o); err != nil {
		t.Fatalf("download-only: %v", err)
	}
	if len(c.releases) != 0 {
		t.Fatalf("--download-only sent a release: %+v", c.releases)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "b.tar.gz")); string(got) != "tar" {
		t.Errorf("bundle written = %q", got)
	}
}

func TestEnvRelease_ANonOwnerIsRefusedAndNothingIsWrittenOrReleased(t *testing.T) {
	dir := t.TempDir()
	c := &scriptedRelease{downloadErr: &api.APIError{StatusCode: http.StatusForbidden, Code: "forbidden",
		Message: "Releasing an environment needs the Release environments permission (project:release) on this project."}}
	p, _ := approvalTestPrinter(Mode{})

	err := releaseEnvironment(context.Background(), p, c, releaseOpts(dir))
	if code := clierr.From(err).Code; code != clierr.CodeForbidden {
		t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeForbidden)
	}
	if len(c.releases) != 0 {
		t.Errorf("a refused download must not be followed by a release")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Errorf("a refused download wrote %d file(s)", len(entries))
	}
}

func TestEnvRelease_NeverWritesOverAFile(t *testing.T) {
	dir := t.TempDir()
	o := releaseOpts(dir)
	if err := os.WriteFile(o.Out, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := &scriptedRelease{answers: []*api.ReleaseResponse{released(nil)}}
	p, _ := approvalTestPrinter(Mode{})

	err := releaseEnvironment(context.Background(), p, c, o)
	if code := clierr.From(err).Code; code != clierr.CodeAlreadyExists {
		t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeAlreadyExists)
	}
	if got, _ := os.ReadFile(o.Out); string(got) != "mine" || len(c.releases) != 0 {
		t.Errorf("the existing file was overwritten (%q) or a release was sent (%d)", got, len(c.releases))
	}
}

func TestEnvRelease_WhatNobodyCanBeAskedIsRefusedBeforeTheDownload(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*envReleaseOptions)
		code string
	}{
		{"no reason", func(o *envReleaseOptions) { o.Reason = "" }, clierr.CodeInputRequired},
		{"no --yes", func(o *envReleaseOptions) { o.Yes = false }, clierr.CodeConfirmationRequired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clustersSetNoInput(t, true)
			c := &scriptedRelease{}
			p, _ := approvalTestPrinter(Mode{NoInput: true})
			o := releaseOpts(t.TempDir())
			tc.edit(&o)
			err := releaseEnvironment(context.Background(), p, c, o)
			if code := clierr.From(err).Code; code != tc.code {
				t.Fatalf("code = %q (%v), want %q", code, err, tc.code)
			}
			if c.downloads != 0 || len(c.releases) != 0 {
				t.Errorf("downloaded %d and released %d time(s) before refusing", c.downloads, len(c.releases))
			}
		})
	}
}
