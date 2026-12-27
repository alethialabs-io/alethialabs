// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// rotatedToken is the token the fake hands out. Distinctive, so a search for it in a stream
// cannot match anything else.
const rotatedToken = "tok-rotated-9f8e7d"

// rotateFake is the control plane `runner rotate-token` talks to: two runners, and a record of
// which one was rotated.
type rotateFake struct {
	rotated []string
	err     error
}

// GetRunners answers two runners, the registered one SECOND so "took the first row" and
// "resolved the name" are different answers.
func (f *rotateFake) GetRunners() ([]api.Runner, error) {
	return []api.Runner{
		{ID: "r-other", Name: "other-box", Operator: "self", Provisioning: "registered"},
		{ID: "r-box", Name: "my-box-1", Operator: "self", Provisioning: "registered"},
	}, nil
}

// RotateRunnerToken records the id and answers the registration shape the route returns.
func (f *rotateFake) RotateRunnerToken(runnerID string) (*api.RunnerRegistration, error) {
	if f.err != nil {
		return nil, f.err
	}
	f.rotated = append(f.rotated, runnerID)
	return &api.RunnerRegistration{Runner: api.Runner{ID: runnerID, Name: "my-box-1"}, RunnerToken: rotatedToken}, nil
}

// noRunnerPick fails the test if the command asks which runner: every case here names one.
func noRunnerPick(t *testing.T) func() (string, error) {
	return func() (string, error) {
		t.Helper()
		t.Error("the picker was opened although the runner was named")
		return "", nil
	}
}

func TestRotateRunnerToken(t *testing.T) {
	t.Cleanup(func() { runnerRotateRef = "" })

	t.Run("a name reaches that runner; stdout is the two assignments and nothing else", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, out, errOut := splitPrinter(ui.FormatTable)
		f := &rotateFake{}
		if err := rotateRunnerToken(f, p, noRunnerPick(t), "", false); err != nil {
			t.Fatalf("rotateRunnerToken: %v", err)
		}
		if len(f.rotated) != 1 || f.rotated[0] != "r-box" {
			t.Fatalf("rotated %v, want [r-box]", f.rotated)
		}
		want := "ALETHIA_RUNNER_ID=r-box\nALETHIA_RUNNER_TOKEN=" + rotatedToken + "\n"
		if out.String() != want {
			t.Errorf("stdout = %q, want %q", out.String(), want)
		}
		said := errOut.String()
		for _, need := range []string{"old token no longer works", "shown once", "Restart the runner"} {
			if !strings.Contains(said, need) {
				t.Errorf("stderr missing %q:\n%s", need, said)
			}
		}
		if strings.Contains(said, rotatedToken) {
			t.Errorf("the token is repeated on stderr:\n%s", said)
		}
	})

	t.Run("json carries the id and the token as fields, the token once, nothing on stderr", func(t *testing.T) {
		runnerRotateRef = ""
		p, out, errOut := splitPrinter(ui.FormatJSON)
		if err := rotateRunnerToken(&rotateFake{}, p, noRunnerPick(t), "r-box", false); err != nil {
			t.Fatalf("rotateRunnerToken: %v", err)
		}
		var doc map[string]any
		if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
			t.Fatalf("stdout is not one json document: %v\n%s", err, out.String())
		}
		if doc["id"] != "r-box" || doc["token"] != rotatedToken {
			t.Errorf("document = %v", doc)
		}
		if n := strings.Count(out.String(), rotatedToken); n != 1 {
			t.Errorf("the token appears %d times, want 1:\n%s", n, out.String())
		}
		if errOut.Len() != 0 {
			t.Errorf("stderr is not empty under json:\n%s", errOut.String())
		}
	})

	t.Run("a dry run sends nothing and names the request", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, out, _ := splitPrinter(ui.FormatJSON)
		f := &rotateFake{}
		if err := rotateRunnerToken(f, p, noRunnerPick(t), "", true); err != nil {
			t.Fatalf("rotateRunnerToken: %v", err)
		}
		if len(f.rotated) != 0 {
			t.Fatalf("a dry run rotated %v", f.rotated)
		}
		if !strings.Contains(out.String(), `"/api/cli/runners/r-box/rotate-token"`) || !strings.Contains(out.String(), `"dry_run": true`) {
			t.Errorf("dry-run document = %s", out.String())
		}
	})

	t.Run("a name and an id together are refused before anything is sent", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, _, _ := splitPrinter(ui.FormatTable)
		f := &rotateFake{}
		err := rotateRunnerToken(f, p, noRunnerPick(t), "r-other", false)
		if err == nil || len(f.rotated) != 0 {
			t.Fatalf("err = %v, rotated = %v; want a refusal and nothing sent", err, f.rotated)
		}
	})

	t.Run("the server's refusal of a deployed runner is passed through as a conflict", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, out, _ := splitPrinter(ui.FormatTable)
		f := &rotateFake{err: &api.APIError{StatusCode: 409, Message: "not registered"}}
		err := rotateRunnerToken(f, p, noRunnerPick(t), "", false)
		if err == nil {
			t.Fatal("want an error")
		}
		if got := clierr.From(err).Class; got != clierr.ClassConflict {
			t.Errorf("class = %v, want conflict", got)
		}
		if out.Len() != 0 {
			t.Errorf("stdout carries output on a refusal: %q", out.String())
		}
	})

	t.Run("with no runner named, the picker decides", func(t *testing.T) {
		runnerRotateRef = ""
		p, _, _ := splitPrinter(ui.FormatTable)
		f := &rotateFake{}
		picked := 0
		pick := func() (string, error) { picked++; return "r-other", nil }
		if err := rotateRunnerToken(f, p, pick, "", false); err != nil {
			t.Fatalf("rotateRunnerToken: %v", err)
		}
		if picked != 1 || len(f.rotated) != 1 || f.rotated[0] != "r-other" {
			t.Errorf("picked %d time(s), rotated %v", picked, f.rotated)
		}
	})

	t.Run("a runner list failure is reported and nothing is sent", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, _, _ := splitPrinter(ui.FormatTable)
		f := &rotateFakeListFails{}
		if err := rotateRunnerToken(f, p, noRunnerPick(t), "", false); err == nil || !strings.Contains(err.Error(), "list runners") {
			t.Fatalf("err = %v, want the list failure", err)
		}
		if f.rotated != nil {
			t.Errorf("rotated %v after a failed list", f.rotated)
		}
	})

	t.Run("a picker that fails is the answer, and nothing is sent", func(t *testing.T) {
		runnerRotateRef = ""
		p, _, _ := splitPrinter(ui.FormatTable)
		f := &rotateFake{}
		want := clierr.New(clierr.CodeInputRequired, "no runner")
		if err := rotateRunnerToken(f, p, func() (string, error) { return "", want }, "", false); err != want {
			t.Fatalf("err = %v, want the picker's", err)
		}
		if len(f.rotated) != 0 {
			t.Errorf("rotated %v", f.rotated)
		}
	})

	t.Run("a not-found refusal carries the list command as its hint", func(t *testing.T) {
		runnerRotateRef = ""
		p, _, _ := splitPrinter(ui.FormatTable)
		f := &rotateFake{err: &api.APIError{StatusCode: 404, Message: "Runner not found"}}
		err := rotateRunnerToken(f, p, noRunnerPick(t), "r-gone", false)
		if got := clierr.From(err); got.Class != clierr.ClassNotFound || got.Hint != "alethia runner list" {
			t.Errorf("refusal = %+v", got)
		}
	})

	t.Run("an answer with no token is an internal error, not an empty credential", func(t *testing.T) {
		runnerRotateRef = "my-box-1"
		p, out, _ := splitPrinter(ui.FormatTable)
		err := rotateRunnerToken(&rotateFakeNoToken{}, p, noRunnerPick(t), "", false)
		if err == nil || out.Len() != 0 {
			t.Fatalf("err = %v, stdout = %q", err, out.String())
		}
	})
}

// rotateFakeListFails cannot list runners.
type rotateFakeListFails struct{ rotateFake }

// GetRunners fails.
func (f *rotateFakeListFails) GetRunners() ([]api.Runner, error) {
	return nil, errors.New("boom")
}

// rotateFakeNoToken answers a rotation with no token in it.
type rotateFakeNoToken struct{ rotateFake }

// RotateRunnerToken answers the runner and an empty token.
func (f *rotateFakeNoToken) RotateRunnerToken(runnerID string) (*api.RunnerRegistration, error) {
	return &api.RunnerRegistration{Runner: api.Runner{ID: runnerID}}, nil
}

// TestRunnerRotateToken_ThePositionalIdReachesTheRoute drives the real cobra command with the id as
// its argument, the form scripts that already hold an id pass.
func TestRunnerRotateToken_ThePositionalIdReachesTheRoute(t *testing.T) {
	s, run := runnerEnv(t)
	if got := run("runner", "rotate-token", "r-eu", "--no-input"); got != 0 {
		t.Fatalf("exit code = %d, want 0; requests = %v", got, s.seen())
	}
	if !s.saw("POST", "/api/cli/runners/r-eu/rotate-token") {
		t.Fatalf("no rotation of r-eu; requests = %v", s.seen())
	}
}
