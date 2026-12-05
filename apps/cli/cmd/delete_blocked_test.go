// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"strings"
	"testing"
)

// A delete or a release the control plane refuses because something still blocks it (#8834):
// `delete_blocked`, exit 7, and the blocker list in the console dialog's words — on stderr as rows for
// a person, and in the alethia.error/v1 envelope's `blockers` under --output json. Driven through the
// real cobra tree against the fake control plane, by `connector remove`, whose route answers it.

// blockedDisconnect is the 409 the disconnect route answers while an environment runs in the account
// (apps/console/lib/deletion/describe.ts deleteBlockedBody).
func blockedDisconnect() map[string]interface{} {
	return map[string]interface{}{
		"error": "shop/prod blocks disconnecting this cloud account. Destroy or release it first.",
		"code":  "delete_blocked",
		"blockers": []map[string]interface{}{{
			"kind": "environment", "ref": "shop/prod",
			"project_id": "p-1", "project_name": "shop", "environment_id": "e-1", "environment_name": "prod",
			"runner_id": nil, "status": "ACTIVE", "resources": 47, "resolve": []string{"destroy", "release"},
			"facts":  "47 resources",
			"reason": "This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.",
		}},
	}
}

// TestDeleteBlocked_JSONExitsSevenWithTheList: under --output json the refusal exits 7 with an
// envelope whose code is delete_blocked and whose blockers are the rows the server sent.
func TestDeleteBlocked_JSONExitsSevenWithTheList(t *testing.T) {
	run := connEnv(t, connFakeAPI{disconnectStatus: 409, disconnectBody: blockedDisconnect()})
	got := cloudsInvoke(t, run, "connector", "remove", "aws", "--yes", "--no-input", "--output", "json")
	if !got.exited || got.code != 7 {
		t.Fatalf("exited=%v code=%d, want exit 7\nstderr: %s", got.exited, got.code, got.stderr)
	}
	if got.stdout != "" {
		t.Errorf("a refusal wrote on stdout: %q", got.stdout)
	}
	var env struct {
		Error struct {
			Code     string `json:"code"`
			Class    string `json:"class"`
			ExitCode int    `json:"exit_code"`
			Blockers []struct {
				Ref       string   `json:"ref"`
				Status    string   `json:"status"`
				Resources int      `json:"resources"`
				Resolve   []string `json:"resolve"`
				Facts     string   `json:"facts"`
				Reason    string   `json:"reason"`
			} `json:"blockers"`
		} `json:"error"`
	}
	// The spinner's terminal codes can precede the envelope on stderr; the envelope is the last line.
	at := strings.Index(got.stderr, `{"error"`)
	if at < 0 {
		t.Fatalf("no envelope on stderr:\n%s", got.stderr)
	}
	envelope := got.stderr[at:]
	if err := json.Unmarshal([]byte(strings.TrimSpace(envelope)), &env); err != nil {
		t.Fatalf("stderr is not one envelope: %v\n%s", err, got.stderr)
	}
	if env.Error.Code != "delete_blocked" || env.Error.Class != "conflict" || env.Error.ExitCode != 7 {
		t.Errorf("envelope = %+v", env.Error)
	}
	if len(env.Error.Blockers) != 1 {
		t.Fatalf("blockers = %+v", env.Error.Blockers)
	}
	b := env.Error.Blockers[0]
	if b.Ref != "shop/prod" || b.Status != "ACTIVE" || b.Resources != 47 || b.Facts != "47 resources" ||
		strings.Join(b.Resolve, ",") != "destroy,release" || !strings.HasPrefix(b.Reason, "This environment is running") {
		t.Errorf("blocker = %+v", b)
	}
}

// TestDeleteBlocked_HumanPrintsEachBlocker: a person sees the sentence, then each blocker with what it
// holds, why it blocks and how to resolve it, and the process exits 7.
func TestDeleteBlocked_HumanPrintsEachBlocker(t *testing.T) {
	run := connEnv(t, connFakeAPI{disconnectStatus: 409, disconnectBody: blockedDisconnect()})
	got := cloudsInvoke(t, run, "connector", "remove", "aws", "--yes", "--no-input")
	if !got.exited || got.code != 7 {
		t.Fatalf("exited=%v code=%d, want exit 7\nstderr: %s", got.exited, got.code, got.stderr)
	}
	for _, want := range []string{
		"shop/prod blocks disconnecting this cloud account. Destroy or release it first.",
		"blocked by",
		"shop/prod  47 resources",
		"This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.",
		"resolve: destroy or release",
	} {
		if !strings.Contains(got.stderr, want) {
			t.Errorf("stderr is missing %q:\n%s", want, got.stderr)
		}
	}
}

// TestDeleteBlocked_APlainConflictPrintsNoList: a 409 under any other code still exits 7, with no
// list and a null `blockers`.
func TestDeleteBlocked_APlainConflictPrintsNoList(t *testing.T) {
	run := connEnv(t, connFakeAPI{disconnectStatus: 409})
	got := cloudsInvoke(t, run, "connector", "remove", "aws", "--yes", "--no-input", "--output", "json")
	if !got.exited || got.code != 7 {
		t.Fatalf("exited=%v code=%d, want exit 7", got.exited, got.code)
	}
	if !strings.Contains(got.stderr, `"blockers":null`) {
		t.Errorf("stderr = %s", got.stderr)
	}
}
