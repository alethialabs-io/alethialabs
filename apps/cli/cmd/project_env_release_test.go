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
	"github.com/charmbracelet/huh"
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
	releaseErr  error
	// noRef drops the project/environment reference from the downloaded bundle.
	noRef bool
	// envs and listErr answer the environment picker.
	envs      []api.Environment
	listErr   error
	answers   []*api.ReleaseResponse
	reads     []string
	downloads int
	releases  []api.ReleaseRequest
	polls     int
}

func (s *scriptedRelease) ListEnvironments(string) ([]api.Environment, error) {
	return s.envs, s.listErr
}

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
	ref := "shop/prod"
	if s.noRef {
		ref = ""
	}
	return &api.HandoverBundle{
		Bytes: []byte("tar"), SHA256: releaseTestDigest, Resources: 47,
		FileName: "shop-prod-handover.tar.gz", Ref: ref,
	}, nil
}

func (s *scriptedRelease) ReleaseEnvironment(project string, body api.ReleaseRequest) (*api.ReleaseResponse, error) {
	s.releases = append(s.releases, body)
	if s.releaseErr != nil && len(s.releases) == len(s.answers)+1 {
		return nil, s.releaseErr
	}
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

// answerLines stubs askLine with answers, in turn, and records the titles it was asked.
func answerLines(t *testing.T, answers ...string) *[]string {
	t.Helper()
	var asked []string
	prev := askLine
	askLine = func(title, _ string) (string, error) {
		asked = append(asked, title)
		if len(asked) > len(answers) {
			return "", errors.New("asked more than the test answers")
		}
		return answers[len(asked)-1], nil
	}
	t.Cleanup(func() { askLine = prev })
	return &asked
}

func TestEnvRelease_OnATerminalAsksTheReasonAndTheTypedReference(t *testing.T) {
	clustersSetNoInput(t, false)
	asked := answerLines(t, "Managed by our own pipeline now", "shop/prod")
	c := &scriptedRelease{answers: []*api.ReleaseResponse{released(nil)}}
	p, _ := approvalTestPrinter(Mode{})
	o := releaseOpts(t.TempDir())
	o.Reason, o.Yes = "", false

	if err := releaseEnvironment(context.Background(), p, c, o); err != nil {
		t.Fatalf("release: %v", err)
	}
	if len(*asked) != 2 || len(c.releases) != 1 || c.releases[0].Reason != "Managed by our own pipeline now" {
		t.Fatalf("asked %v, sent %+v", *asked, c.releases)
	}
}

func TestEnvRelease_AWrongTypedReferenceReleasesNothing(t *testing.T) {
	clustersSetNoInput(t, false)
	answerLines(t, "prod")
	c := &scriptedRelease{answers: []*api.ReleaseResponse{released(nil)}}
	p, out := approvalTestPrinter(Mode{})
	o := releaseOpts(t.TempDir())
	o.Yes = false

	if err := releaseEnvironment(context.Background(), p, c, o); err != nil {
		t.Fatalf("a cancelled release is not an error: %v", err)
	}
	if len(c.releases) != 0 || !strings.Contains(out.String(), "nothing was released") {
		t.Fatalf("sent %d release(s); output:\n%s", len(c.releases), out)
	}
}

func TestEnvRelease_AnUnansweredQuestionStopsTheRelease(t *testing.T) {
	clustersSetNoInput(t, false)
	answerLines(t) // every question fails
	for _, edit := range []func(*envReleaseOptions){
		func(o *envReleaseOptions) { o.Reason = "" },
		func(o *envReleaseOptions) { o.Yes = false },
	} {
		c := &scriptedRelease{answers: []*api.ReleaseResponse{released(nil)}}
		p, _ := approvalTestPrinter(Mode{})
		o := releaseOpts(t.TempDir())
		edit(&o)
		if err := releaseEnvironment(context.Background(), p, c, o); err == nil || len(c.releases) != 0 {
			t.Fatalf("err = %v, releases = %d; want an error and no release", err, len(c.releases))
		}
	}
}

func TestEnvRelease_AnswersThatCannotBeTrustedAreRefused(t *testing.T) {
	for _, tc := range []struct {
		name string
		c    *scriptedRelease
		code string
	}{
		{"a bundle with no reference to confirm", &scriptedRelease{noRef: true}, clierr.CodeInternal},
		{"a release the control plane refused", &scriptedRelease{releaseErr: &api.APIError{StatusCode: http.StatusConflict, Code: "stale_bundle", Message: "download it again"}}, "stale_bundle"},
		{"an answer that is neither outcome", &scriptedRelease{answers: []*api.ReleaseResponse{{Status: "queued"}}}, clierr.CodeInternal},
		{"approval_required with no approval", &scriptedRelease{answers: []*api.ReleaseResponse{{Status: api.ReleaseStatusApprovalRequired}}}, clierr.CodeInternal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _ := approvalTestPrinter(Mode{})
			err := releaseEnvironment(context.Background(), p, tc.c, releaseOpts(t.TempDir()))
			if code := clierr.From(err).Code; code != tc.code {
				t.Fatalf("code = %q (%v), want %q", code, err, tc.code)
			}
		})
	}
}

func TestEnvRelease_AfterTheApprovalTheReleaseMustHappen(t *testing.T) {
	fastApprovalPolls(t)
	t.Run("answered approval_required again", func(t *testing.T) {
		c := &scriptedRelease{answers: []*api.ReleaseResponse{approvalNeeded(), approvalNeeded()}}
		p, _ := approvalTestPrinter(Mode{})
		err := releaseEnvironment(context.Background(), p, c, releaseOpts(t.TempDir()))
		if code := clierr.From(err).Code; code != clierr.CodeApprovalInvalid {
			t.Fatalf("code = %q (%v), want %q", code, err, clierr.CodeApprovalInvalid)
		}
	})
	t.Run("the second release failed", func(t *testing.T) {
		c := &scriptedRelease{answers: []*api.ReleaseResponse{approvalNeeded()},
			releaseErr: &api.APIError{StatusCode: http.StatusConflict, Code: "stale_bundle", Message: "download it again"}}
		p, _ := approvalTestPrinter(Mode{})
		err := releaseEnvironment(context.Background(), p, c, releaseOpts(t.TempDir()))
		if code := clierr.From(err).Code; code != "stale_bundle" || len(c.releases) != 2 {
			t.Fatalf("code = %q (%v) after %d release(s), want stale_bundle after 2", code, err, len(c.releases))
		}
	})
}

func TestWriteHandoverBundle_NamesTheFileItWrites(t *testing.T) {
	t.Chdir(t.TempDir())
	b := &api.HandoverBundle{Bytes: []byte("tar"), FileName: "shop-prod-handover.tar.gz"}
	if path, err := writeHandoverBundle(b, ""); err != nil || path != "shop-prod-handover.tar.gz" {
		t.Fatalf("suggested name: %q, %v", path, err)
	}
	b.FileName = ""
	if path, err := writeHandoverBundle(b, ""); err != nil || path != "handover.tar.gz" {
		t.Fatalf("fallback name: %q, %v", path, err)
	}
	if _, err := writeHandoverBundle(b, filepath.Join("missing", "dir", "b.tar.gz")); err == nil {
		t.Fatal("a path in a directory that does not exist must fail")
	}
}

func TestAskReleaseEnvironment_PicksFromTheProjectsEnvironments(t *testing.T) {
	opened := projFormCounter(t)
	if _, err := askReleaseEnvironment(&scriptedRelease{envs: []api.Environment{{Name: "prod", Stage: "production", Status: "ACTIVE"}}}, "shop"); err != nil || *opened != 1 {
		t.Fatalf("err = %v, forms opened = %d; want the picker", err, *opened)
	}
	if _, err := askReleaseEnvironment(&scriptedRelease{}, "shop"); clierr.From(err).Code != clierr.CodeNotFound {
		t.Fatalf("an empty project must be refused not_found, got %v", err)
	}
	if _, err := askReleaseEnvironment(&scriptedRelease{listErr: errors.New("down")}, "shop"); err == nil {
		t.Fatal("a failed list must fail the question")
	}
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return errors.New("dismissed") }
	t.Cleanup(func() { runHuhForm = prev })
	if _, err := askReleaseEnvironment(&scriptedRelease{envs: []api.Environment{{Name: "prod"}}}, "shop"); err == nil {
		t.Fatal("a dismissed picker must fail the question")
	}
}

func TestProjectEnvRelease_NamesTheEnvironmentOrAsksForIt(t *testing.T) {
	t.Run("no environment and nobody to ask", func(t *testing.T) {
		h := projEnv(t, &projServer{})
		if exited := h.run("project", "env", "release", "--project", "web", "--no-input"); !exited {
			t.Fatal("a release that names no environment must be refused with --no-input")
		}
	})
	t.Run("no project and nobody to ask", func(t *testing.T) {
		h := projEnv(t, &projServer{})
		if exited := h.run("project", "env", "release", "prod", "--no-input"); !exited {
			t.Fatal("a release that names no project must be refused with --no-input")
		}
	})
	t.Run("no environment on a terminal, in a project that has none", func(t *testing.T) {
		h := projEnv(t, &projServer{})
		projTTY(t)
		if exited := h.run("project", "env", "release", "--project", "web"); !exited {
			t.Fatal("a project with no environment to release must be refused")
		}
	})
	t.Run("no environment on a terminal", func(t *testing.T) {
		h := projEnv(t, &projServer{envs: projSampleEnvs()})
		projTTY(t)
		opened := projFormCounter(t)
		h.run("project", "env", "release", "--project", "web", "--out", filepath.Join(t.TempDir(), "b.tar.gz"))
		if *opened == 0 {
			t.Fatal("the environment picker was not opened")
		}
	})
}
