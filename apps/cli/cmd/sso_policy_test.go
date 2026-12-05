// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// The `alethia sso policy` commands (#8657). What is held here is the CLI's half: `get` prints the
// policy, `on` warns that it can lock members out and asks before it sends anything, `off` sends the
// switch, a dry run sends nothing, and each refusal of the console's leaves with a next step. The
// route's half is apps/console/tests/api/cli/sso-policy-routes.test.ts.

// The shared guard's table (hyg_cli_orgform_test.go) learns this family's commands here, so this unit
// adds its rows without editing a list another unit owns. None of them takes a value.
func init() {
	for _, path := range []string{"alethia sso policy get", "alethia sso policy on", "alethia sso policy off"} {
		orgFormLeafTakesInput[path] = false
	}
}

// spPrinter is a json Printer over buffers, so a test reads the result a program would and the
// warning a person would.
func spPrinter() (*Printer, *bytes.Buffer, *bytes.Buffer) {
	return newTestPrinter("json", Mode{})
}

// spClient is a fake whose organization is entitled, has one verified provider, and enforces
// single sign-on as given.
func spClient(enforced bool) *fakeClient {
	return &fakeClient{fakeSsoPolicy: fakeSsoPolicy{spPolicy: &api.SsoPolicy{
		Entitled: true, Enforced: enforced, CanManage: true, OwnerEmailCodeBypass: true,
		VerifiedProviders: 1, VerifiedDomains: []string{"acme.test"},
	}}}
}

// spConfirm answers every confirmation with answer, and counts how many were asked.
func spConfirm(t *testing.T, answer bool) *int {
	t.Helper()
	projTTY(t)
	prev := confirm
	n := 0
	confirm = func(string, string) bool { n++; return answer }
	t.Cleanup(func() { confirm = prev })
	return &n
}

// spResult decodes the result a program reads.
func spResult(t *testing.T, out *bytes.Buffer) MutationResult {
	t.Helper()
	var r MutationResult
	if err := json.Unmarshal(out.Bytes(), &r); err != nil {
		t.Fatalf("the result is not json: %v\n%s", err, out.String())
	}
	return r
}

func TestSsoPolicyError(t *testing.T) {
	asClierr := func(t *testing.T, err error) *clierr.Error {
		t.Helper()
		var e *clierr.Error
		if !errors.As(err, &e) {
			t.Fatalf("not a classified error: %v", err)
		}
		return e
	}
	t.Run("the sign-in policy sends the person to the console and then alethia login", func(t *testing.T) {
		e := asClierr(t, ssoPolicyError(&api.APIError{StatusCode: http.StatusForbidden, Code: signInPolicyCode, Message: "Sign in with SSO."}))
		if !strings.Contains(e.Message, "complete sign-in in the console") || !strings.Contains(e.Message, "alethia login") || e.Hint != "alethia login" {
			t.Errorf("got %q / %q", e.Message, e.Hint)
		}
	})
	t.Run("a caller who is not an owner is told who can change it", func(t *testing.T) {
		e := asClierr(t, ssoPolicyError(&api.APIError{StatusCode: http.StatusForbidden, Code: "forbidden", Message: "Only an owner of this organization can change enforced single sign-on."}))
		if !strings.Contains(e.Message, "Only an owner") || !strings.Contains(e.Hint, "only an owner") {
			t.Errorf("got %q / %q", e.Message, e.Hint)
		}
	})
	t.Run("an organization without the plan is read-only", func(t *testing.T) {
		e := asClierr(t, ssoPolicyError(&api.APIError{StatusCode: http.StatusPaymentRequired, Code: "plan_limit", Message: "Enforced single sign-on requires an Enterprise plan."}))
		if !strings.Contains(e.Hint, "read-only") || !strings.Contains(e.Hint, "alethia billing") {
			t.Errorf("hint = %q", e.Hint)
		}
	})
	t.Run("a switch-on with no verified provider keeps the console's sentence", func(t *testing.T) {
		msg := "Connect an identity provider and verify its domain before enforcing single sign-on."
		e := asClierr(t, ssoPolicyError(&api.APIError{StatusCode: http.StatusConflict, Code: "conflict", Message: msg}))
		if !strings.Contains(e.Message, msg) {
			t.Errorf("message = %q", e.Message)
		}
	})
	t.Run("no error stays no error", func(t *testing.T) {
		if ssoPolicyError(nil) != nil {
			t.Error("made an error out of nil")
		}
	})
}

func TestSsoPolicyGet(t *testing.T) {
	t.Run("prints the policy", func(t *testing.T) {
		var out bytes.Buffer
		if err := runSsoPolicyGet(spClient(true), &out, ui.FormatJSON); err != nil {
			t.Fatal(err)
		}
		var got api.SsoPolicy
		if err := json.Unmarshal(out.Bytes(), &got); err != nil || !got.Enforced || got.VerifiedDomains[0] != "acme.test" {
			t.Errorf("printed %s (%v)", out.String(), err)
		}
	})
	t.Run("the table says the owners' entry is always kept", func(t *testing.T) {
		var out bytes.Buffer
		if err := runSsoPolicyGet(spClient(false), &out, ui.FormatTable); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "always kept") || !strings.Contains(out.String(), "acme.test") {
			t.Errorf("printed %s", out.String())
		}
	})
	t.Run("no domain is a dash", func(t *testing.T) {
		rows := ssoPolicyRows(&api.SsoPolicy{}, ui.FormatTable)
		if last := rows[len(rows)-1]; last[1] != ui.OrDash("") {
			t.Errorf("verified domains = %q", last[1])
		}
	})
	t.Run("a refusal and an empty answer fail", func(t *testing.T) {
		var out bytes.Buffer
		if err := runSsoPolicyGet(&fakeClient{err: errBoom}, &out, ui.FormatJSON); err == nil {
			t.Error("a refused read succeeded")
		}
		if err := runSsoPolicyGet(&fakeClient{}, &out, ui.FormatJSON); err == nil {
			t.Error("an empty answer succeeded")
		}
	})
}

func TestSsoPolicyOn(t *testing.T) {
	t.Run("warns, asks, then sends the switch", func(t *testing.T) {
		asked := spConfirm(t, true)
		c := spClient(false)
		p, out, errOut := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, false, false); err != nil {
			t.Fatal(err)
		}
		if *asked != 1 || len(c.spSet) != 1 || !c.spSet[0] {
			t.Errorf("asked %d, sent %v", *asked, c.spSet)
		}
		if w := errOut.String(); !strings.Contains(w, "lock members out") || !strings.Contains(w, "acme.test") || !strings.Contains(w, "alethia login") {
			t.Errorf("warning = %q", w)
		}
		if r := spResult(t, out); r.Kind != govKindSsoPolicy || r.Action != ResultUpdated || r.DryRun {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("a no sends nothing", func(t *testing.T) {
		spConfirm(t, false)
		c := spClient(false)
		p, out, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.spSet) != 0 || out.Len() != 0 {
			t.Errorf("a refused confirmation sent %v and printed %q", c.spSet, out.String())
		}
	})
	t.Run("nobody to ask and no --yes is refused, naming --yes", func(t *testing.T) {
		gmNoTTY(t)
		c := spClient(false)
		p, _, _ := spPrinter()
		err := runSsoPolicySwitch(c, p, true, false, false)
		var e *clierr.Error
		if !errors.As(err, &e) || e.Exit != clierr.ExitInputRequired || e.Hint != spCmdOn+" --yes" {
			t.Errorf("err = %v", err)
		}
		if len(c.spSet) != 0 {
			t.Errorf("sent %v without a confirmation", c.spSet)
		}
	})
	t.Run("--yes sends it with nobody to ask, and still warns", func(t *testing.T) {
		gmNoTTY(t)
		c := spClient(false)
		p, _, errOut := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, true, false); err != nil {
			t.Fatal(err)
		}
		if len(c.spSet) != 1 || !strings.Contains(errOut.String(), "lock members out") {
			t.Errorf("sent %v, warned %q", c.spSet, errOut.String())
		}
	})
	t.Run("already on asks nothing and reports it unchanged", func(t *testing.T) {
		gmNoTTY(t)
		c := spClient(true)
		p, out, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, false, false); err != nil {
			t.Fatal(err)
		}
		if r := spResult(t, out); r.Action != ResultUnchanged {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("a refused read sends nothing", func(t *testing.T) {
		c := &fakeClient{err: errBoom}
		p, _, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, true, false); err == nil || len(c.spSet) != 0 {
			t.Errorf("err = %v, sent %v", err, c.spSet)
		}
		empty := &fakeClient{}
		if err := runSsoPolicySwitch(empty, p, true, true, false); err == nil || len(empty.spSet) != 0 {
			t.Errorf("an empty read: err = %v, sent %v", err, empty.spSet)
		}
	})
	t.Run("the console's refusal fails the command", func(t *testing.T) {
		c := spClient(false)
		c.spSetErr = &api.APIError{StatusCode: http.StatusConflict, Message: "Connect an identity provider and verify its domain before enforcing single sign-on."}
		p, _, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, true, false); err == nil {
			t.Error("a refused switch succeeded")
		}
	})
	t.Run("a domainless warning names the identity provider", func(t *testing.T) {
		w := ssoPolicyLockoutWarning(&api.SsoPolicy{})
		if !strings.Contains(w, "identity provider.") {
			t.Errorf("warning = %q", w)
		}
	})
	t.Run("the warning names who it would lock out before it asks", func(t *testing.T) {
		asked := spConfirm(t, false)
		c := spClient(false)
		c.spPolicy.WouldLockOut = &api.SsoLockout{Count: 2, Members: []api.SsoLockoutMember{
			{UserID: "u1", Name: "Ana", Email: "ana@gmail.test", Reason: "outside_verified_domains"},
			{UserID: "u2", Email: "bo@acme.test", Reason: "no_sso_identity"},
		}}
		p, _, errOut := spPrinter()
		if err := runSsoPolicySwitch(c, p, true, false, false); err != nil {
			t.Fatal(err)
		}
		want := "2 members would be locked out: Ana <ana@gmail.test> (email outside the verified domains), " +
			"bo@acme.test (never signed in through the identity provider)."
		if *asked != 1 || !strings.Contains(errOut.String(), want) {
			t.Errorf("asked %d, warning = %q", *asked, errOut.String())
		}
	})
}

func TestSsoPolicyLockoutList(t *testing.T) {
	member := func(i int) api.SsoLockoutMember {
		return api.SsoLockoutMember{UserID: fmt.Sprint(i), Email: fmt.Sprintf("m%d@acme.test", i), Reason: "no_sso_identity"}
	}
	t.Run("no list for a caller who may not manage members", func(t *testing.T) {
		if got := ssoPolicyLockoutList(nil); got != "" {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("nobody locked out says so", func(t *testing.T) {
		if got := ssoPolicyLockoutList(&api.SsoLockout{}); got != " No current member would be locked out." {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("one member is singular", func(t *testing.T) {
		got := ssoPolicyLockoutList(&api.SsoLockout{Count: 1, Members: []api.SsoLockoutMember{member(1)}})
		if got != " 1 member would be locked out: m1@acme.test (never signed in through the identity provider)." {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("names ten and counts the rest, past what the read named", func(t *testing.T) {
		l := &api.SsoLockout{Count: 73}
		for i := 0; i < 50; i++ {
			l.Members = append(l.Members, member(i))
		}
		got := ssoPolicyLockoutList(l)
		if !strings.HasPrefix(got, " 73 members would be locked out: m0@acme.test") ||
			!strings.Contains(got, "m9@acme.test") || strings.Contains(got, "m10@acme.test") ||
			!strings.HasSuffix(got, ", and 63 more.") {
			t.Errorf("list = %q", got)
		}
	})
}

func TestSsoPolicyOff(t *testing.T) {
	t.Run("sends the switch without asking", func(t *testing.T) {
		gmNoTTY(t)
		c := spClient(true)
		p, out, errOut := spPrinter()
		if err := runSsoPolicySwitch(c, p, false, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.spSet) != 1 || c.spSet[0] || errOut.Len() != 0 {
			t.Errorf("sent %v, warned %q", c.spSet, errOut.String())
		}
		if r := spResult(t, out); r.Action != ResultUpdated {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("already off is unchanged", func(t *testing.T) {
		c := spClient(false)
		p, out, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, false, false, false); err != nil {
			t.Fatal(err)
		}
		if r := spResult(t, out); r.Action != ResultUnchanged {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("an empty answer fails", func(t *testing.T) {
		c := spClient(true)
		p, _, _ := spPrinter()
		if err := runSsoPolicySwitch(&nilSwitchClient{c}, p, false, false, false); err == nil {
			t.Error("an empty answer succeeded")
		}
	})
}

func TestSsoPolicy_ADryRunSendsNothing(t *testing.T) {
	for _, enforced := range []bool{true, false} {
		gmNoTTY(t)
		c := spClient(!enforced)
		p, out, _ := spPrinter()
		if err := runSsoPolicySwitch(c, p, enforced, false, true); err != nil {
			t.Fatal(err)
		}
		if len(c.spSet) != 0 {
			t.Errorf("a dry run sent %v", c.spSet)
		}
		if r := spResult(t, out); !r.DryRun {
			t.Errorf("result = %+v", r)
		}
	}
}

// nilSwitchClient answers the switch with no record, as a broken control plane might.
type nilSwitchClient struct{ *fakeClient }

func (n *nilSwitchClient) SetSsoEnforcement(bool) (*api.SsoPolicyUpdated, error) { return nil, nil }
