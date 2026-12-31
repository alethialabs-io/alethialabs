// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
)

// DECISIONS A-18: in agent mode the console approval is the only confirmation for an apply. A-27:
// `alethia plan` says that it shows no cost and points at `alethia project preview`.

// The rule, cell by cell: only an agent with a person's own sign-in skips --yes.
func TestApplyApprovalConfirms(t *testing.T) {
	for name, tc := range map[string]struct {
		mode   Mode
		source credentialSource
		want   bool
	}{
		"an agent with a sign-in":           {Mode{Agent: true, NoInput: true}, "", true},
		"an agent with ALETHIA_TOKEN":       {Mode{Agent: true, NoInput: true}, credentialFromEnv, false},
		"an agent with --token":             {Mode{Agent: true, NoInput: true}, credentialFromFlag, false},
		"a script under --no-input":         {Mode{NoInput: true}, "", false},
		"a person at a terminal":            {Mode{}, "", false},
		"a pipeline with a token, no agent": {Mode{NoInput: true}, credentialFromEnv, false},
	} {
		if got := applyApprovalConfirms(tc.mode, tc.source); got != tc.want {
			t.Errorf("%s: applyApprovalConfirms = %v, want %v", name, got, tc.want)
		}
	}
}

// An agent's apply with a sign-in needs no --yes: it writes the records, asks for each deploy's
// approval, and says that the approval is the confirmation.
func TestApplyAgent_TheApprovalIsTheOnlyConfirmation(t *testing.T) {
	t.Setenv(ServiceTokenEnv, "")
	s := &projServer{envs: applyDemoEnvs(), queuedStatus: jobStatusAwaitingApproval}
	h := applyEnv(t, s)
	path := applyWriteManifest(t, applyDemoManifest)

	code, stdout, stderr := projExitCode(t, h, "apply", "--file", path, "--runner", "primary", "--agent", "yes", "--no-wait")
	if code != 0 {
		t.Fatalf("apply exited %d, want 0 without --yes in agent mode\n%s", code, stderr)
	}
	if strings.Contains(stderr, clierr.CodeConfirmationRequired) {
		t.Errorf("an agent with a sign-in was asked for --yes:\n%s", stderr)
	}
	if !strings.Contains(stderr, applyApprovalIsTheConfirmation) {
		t.Errorf("the apply did not say the approval is the confirmation:\n%s", stderr)
	}
	got := applyResultOf(t, stdout)
	if len(got.Jobs) == 0 {
		t.Fatalf("no deploy was asked for: %s", stdout)
	}
	for _, j := range got.Jobs {
		if !j.AwaitingApproval {
			t.Errorf("a deploy went ahead without a person's approval: %+v", j)
		}
	}
}

// An agent with a service token still passes --yes: the token may deploy without an approval, so
// the console might ask nobody. Nothing is written before the refusal.
func TestApplyAgent_AServiceTokenStillNeedsYes(t *testing.T) {
	s := &projServer{envs: applyDemoEnvs()}
	h := applyEnv(t, s)
	t.Setenv(ServiceTokenEnv, "svc-token-for-the-test")
	path := applyWriteManifest(t, applyDemoManifest)

	code, stdout, stderr := projExitCode(t, h, "apply", "--file", path, "--agent", "yes")
	if code != clierr.ExitInputRequired {
		t.Fatalf("exit %d, want %d\n%s", code, clierr.ExitInputRequired, stderr)
	}
	if stdout != "" {
		t.Errorf("a refusal wrote on stdout: %q", stdout)
	}
	env := lastErrorEnvelope(t, stderr)
	if env.Error.Code != clierr.CodeConfirmationRequired || !strings.Contains(env.Error.Message, "service token") {
		t.Errorf("error = %+v", env.Error)
	}
	if len(s.posts) != 0 {
		t.Errorf("a refused run wrote to the control plane: %+v", s.posts)
	}
}

// `alethia plan` says, under every plan and in every format, that it shows no cost, and where the
// priced plan is; stdout stays the plan.
func TestPlan_SaysItShowsNoCost(t *testing.T) {
	for _, format := range []string{"table", "json"} {
		t.Run(format, func(t *testing.T) {
			s := &projServer{envs: applyDemoEnvs()}
			h := applyEnv(t, s)
			path := applyWriteManifest(t, applyDemoManifest)
			code, stdout, stderr := projExitCode(t, h, "plan", "--file", path, "--no-input", "--output", format)
			if code != 0 {
				t.Fatalf("plan exited %d\n%s", code, stderr)
			}
			if !strings.Contains(stderr, "shows no cost") || !strings.Contains(stderr, "alethia project preview") {
				t.Errorf("plan did not say it shows no cost, or where the priced plan is:\n%s", stderr)
			}
			if strings.Contains(stdout, "shows no cost") {
				t.Errorf("the note is in the plan on stdout:\n%s", stdout)
			}
		})
	}
}
