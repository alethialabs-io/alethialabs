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
	"github.com/charmbracelet/huh"
)

// The `alethia sign-in-policy` commands (#8661). What is held here is the CLI's half: `get` prints
// the policy, `set` reads its flags or its form into only the settings that change, warns and asks
// before it tightens the policy, a dry run sends nothing, and each refusal of the console's leaves
// with a next step. The route's half is apps/console/tests/api/cli/sign-in-policy-routes.test.ts.

// sipMinutes is a lifetime in minutes, as the policy carries it.
func sipMinutes(m int) *int { return &m }

// sipBool is a switch value, as a change carries it.
func sipBool(b bool) *bool { return &b }

// sipClient is a fake whose organization holds the policy as given and whose caller is an owner.
func sipClient(p api.SignInPolicy) *fakeClient {
	p.CanEdit, p.SecondFactorEntitled, p.SessionPolicyEntitled = true, true, true
	return &fakeClient{fakeSignInPolicy: fakeSignInPolicy{sipPolicy: &p}}
}

// sipConfirm answers every confirmation with answer, and counts how many were asked.
func sipConfirm(t *testing.T, answer bool) *int {
	t.Helper()
	projTTY(t)
	prev := confirm
	n := 0
	confirm = func(string, string) bool { n++; return answer }
	t.Cleanup(func() { confirm = prev })
	return &n
}

// sipResult decodes the result a program reads.
func sipResult(t *testing.T, out *bytes.Buffer) MutationResult {
	t.Helper()
	var r MutationResult
	if err := json.Unmarshal(out.Bytes(), &r); err != nil {
		t.Fatalf("the result is not json: %v\n%s", err, out.String())
	}
	return r
}

func TestSignInPolicyError(t *testing.T) {
	asClierr := func(t *testing.T, err error) *clierr.Error {
		t.Helper()
		var e *clierr.Error
		if !errors.As(err, &e) {
			t.Fatalf("not a classified error: %v", err)
		}
		return e
	}
	cases := []struct {
		name   string
		err    *api.APIError
		inHint string
	}{
		{"the sign-in policy sends the person to the console and then alethia login",
			&api.APIError{StatusCode: http.StatusForbidden, Code: signInPolicyCode, Message: "Two-factor sign-in is required."}, "alethia login"},
		{"a caller who is not an owner is told who can change it",
			&api.APIError{StatusCode: http.StatusForbidden, Code: "forbidden", Message: "Only an owner of this organization can change its sign-in policy."}, "only an owner"},
		{"an organization without the plan can only relax it",
			&api.APIError{StatusCode: http.StatusPaymentRequired, Code: "plan_limit", Message: "Your plan does not include this setting."}, "only relax"},
		{"an owner without a factor is sent to the console to set one up",
			&api.APIError{StatusCode: http.StatusConflict, Code: sipCodeOwnerNeedsFactor, Message: "Set up a second factor for your own account before you require one."}, "in the console"},
		{"an owner without a passkey is sent to the console to add one",
			&api.APIError{StatusCode: http.StatusConflict, Code: sipCodeOwnerNeedsPasskey, Message: "Add a passkey or security key to your own account before you require one."}, "passkey or security key"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := asClierr(t, signInPolicyError(tc.err))
			if !strings.Contains(e.Hint, tc.inHint) {
				t.Errorf("hint = %q, want it to say %q", e.Hint, tc.inHint)
			}
		})
	}
	t.Run("the sign-in policy's message names the console", func(t *testing.T) {
		e := asClierr(t, signInPolicyError(cases[0].err))
		if !strings.Contains(e.Message, "complete sign-in in the console") || e.Hint != "alethia login" {
			t.Errorf("got %q / %q", e.Message, e.Hint)
		}
	})
	t.Run("a refusal with no next step keeps the console's sentence", func(t *testing.T) {
		msg := "The idle timeout is at least 15 minutes."
		e := asClierr(t, signInPolicyError(&api.APIError{StatusCode: http.StatusBadRequest, Code: "invalid_input", Message: msg}))
		if !strings.Contains(e.Message, msg) {
			t.Errorf("message = %q", e.Message)
		}
	})
	t.Run("no error stays no error", func(t *testing.T) {
		if signInPolicyError(nil) != nil {
			t.Error("made an error out of nil")
		}
	})
}

func TestSignInPolicyGet(t *testing.T) {
	t.Run("prints the policy for a program", func(t *testing.T) {
		var out bytes.Buffer
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true, SessionMaxAgeMinutes: sipMinutes(720)})
		if err := runSignInPolicyGet(c, &out, ui.FormatJSON); err != nil {
			t.Fatal(err)
		}
		var got api.SignInPolicy
		if err := json.Unmarshal(out.Bytes(), &got); err != nil || !got.RequireSecondFactor || *got.SessionMaxAgeMinutes != 720 {
			t.Errorf("printed %s (%v)", out.String(), err)
		}
	})
	t.Run("the table reads the lifetimes as durations, and none as words", func(t *testing.T) {
		var out bytes.Buffer
		c := sipClient(api.SignInPolicy{SessionMaxAgeMinutes: sipMinutes(2880), SessionIdleMinutes: nil})
		if err := runSignInPolicyGet(c, &out, ui.FormatTable); err != nil {
			t.Fatal(err)
		}
		if s := out.String(); !strings.Contains(s, "2d") || !strings.Contains(s, "none") {
			t.Errorf("printed %s", s)
		}
	})
	t.Run("a refusal and an empty answer fail", func(t *testing.T) {
		var out bytes.Buffer
		if err := runSignInPolicyGet(&fakeClient{err: errBoom}, &out, ui.FormatJSON); err == nil {
			t.Error("a refused read succeeded")
		}
		if err := runSignInPolicyGet(&fakeClient{}, &out, ui.FormatJSON); err == nil {
			t.Error("an empty answer succeeded")
		}
	})
}

func TestSignInPolicyLifetimes(t *testing.T) {
	t.Run("reads durations, days, minutes and the words for no limit", func(t *testing.T) {
		for in, want := range map[string]api.Lifetime{
			"12h": {Minutes: 720}, "90m": {Minutes: 90}, "7d": {Minutes: 10080}, "45": {Minutes: 45},
			"default": {Default: true}, "NONE": {Default: true}, "1h30m": {Minutes: 90},
		} {
			got, err := sipParseLifetime("session-idle", in)
			if err != nil || got == nil || *got != want {
				t.Errorf("%q = %+v, %v; want %+v", in, got, err, want)
			}
		}
		if got, err := sipParseLifetime("session-idle", " "); got != nil || err != nil {
			t.Errorf("nothing = %+v, %v; want it left as it is", got, err)
		}
	})
	t.Run("refuses what is not a whole number of minutes, naming the flag", func(t *testing.T) {
		for _, in := range []string{"soon", "0", "-5", "30s", "xd", "0d", "-1h"} {
			if _, err := sipParseLifetime("session-max-age", in); err == nil || !strings.Contains(err.Error(), "--session-max-age") {
				t.Errorf("%q: err = %v", in, err)
			}
		}
		if err := sipValidLifetime(sipKeyIdle)("soon"); err == nil {
			t.Error("the form accepted a lifetime the flag refuses")
		}
		if err := sipValidLifetime(sipKeyIdle)("30m"); err != nil {
			t.Errorf("the form refused 30m: %v", err)
		}
	})
	t.Run("prints minutes as the largest whole unit", func(t *testing.T) {
		for m, want := range map[int]string{1440: "1d", 120: "2h", 45: "45m"} {
			if got := sipMinutesText(sipMinutes(m), "none"); got != want {
				t.Errorf("%d = %q, want %q", m, got, want)
			}
		}
		if got := sipMinutesCell(ui.FormatCSV, nil, "none"); got != "" {
			t.Errorf("a program reads %q for no lifetime", got)
		}
		if got := sipMinutesCell(ui.FormatCSV, sipMinutes(60), "none"); got != "60" {
			t.Errorf("a program reads %q for an hour", got)
		}
	})
}

func TestSignInPolicySwitches(t *testing.T) {
	for in, want := range map[string]bool{"on": true, "TRUE": true, "yes": true, "off": false, "false": false, "no": false} {
		got, err := sipParseSwitch("require-second-factor", in)
		if err != nil || got == nil || *got != want {
			t.Errorf("%q = %v, %v", in, got, err)
		}
	}
	if _, err := sipParseSwitch("require-idp-mfa", "maybe"); err == nil || !strings.Contains(err.Error(), "--require-idp-mfa") {
		t.Errorf("err = %v", err)
	}
	for _, in := range []sipInput{{SecondFactor: "x"}, {PasskeyOnly: "x"}, {IdpMfa: "x"}, {MaxAge: "x"}, {Idle: "x"}} {
		if _, err := parseSignInPolicyInput(in); err == nil {
			t.Errorf("%+v was accepted", in)
		}
	}
}

func TestSignInPolicyTightens(t *testing.T) {
	current := &api.SignInPolicy{RequireSecondFactor: true, SessionMaxAgeMinutes: sipMinutes(720), SessionIdleMinutes: sipMinutes(60)}
	tighter := []api.SignInPolicyChange{
		{PhishingResistantOnly: sipBool(true)},
		{RequireIdpMfa: sipBool(true)},
		{SessionMaxAge: &api.Lifetime{Minutes: 60}},
		{SessionIdle: &api.Lifetime{Minutes: 30}},
	}
	for _, c := range tighter {
		if !sipTightens(c, current) {
			t.Errorf("%s does not read as tightening", sipChangeSentence(c))
		}
	}
	looser := []api.SignInPolicyChange{
		{RequireSecondFactor: sipBool(false)},
		{RequireSecondFactor: sipBool(true)},
		{SessionMaxAge: &api.Lifetime{Default: true}},
		{SessionIdle: &api.Lifetime{Minutes: 120}},
	}
	for _, c := range looser {
		if sipTightens(c, current) {
			t.Errorf("%s reads as tightening", sipChangeSentence(c))
		}
	}
	if !sipSameLifetime(&api.Lifetime{Default: true}, nil) || sipSameLifetime(&api.Lifetime{Default: true}, sipMinutes(30)) {
		t.Error("a default lifetime is the same as none, and only as none")
	}
	if !sipTightens(api.SignInPolicyChange{SessionIdle: &api.Lifetime{Minutes: 30}}, &api.SignInPolicy{}) {
		t.Error("an idle timeout where there was none does not read as tightening")
	}
}

func TestSignInPolicySet(t *testing.T) {
	t.Run("sends only the settings named, without asking when it loosens", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true})
		p, out, errOut := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "off", Idle: "none"}, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.sipSet) != 1 || *c.sipSet[0].RequireSecondFactor || c.sipSet[0].PhishingResistantOnly != nil || c.sipSet[0].SessionIdle == nil {
			t.Errorf("sent %+v", c.sipSet)
		}
		if errOut.Len() != 0 {
			t.Errorf("warned %q", errOut.String())
		}
		if r := sipResult(t, out); r.Kind != govKindSignInPolicy || r.Action != ResultUpdated {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("tightening warns, asks, then sends", func(t *testing.T) {
		asked := sipConfirm(t, true)
		c := sipClient(api.SignInPolicy{})
		p, out, errOut := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on", MaxAge: "12h"}, false, false); err != nil {
			t.Fatal(err)
		}
		if *asked != 1 || len(c.sipSet) != 1 {
			t.Errorf("asked %d, sent %v", *asked, c.sipSet)
		}
		if w := errOut.String(); !strings.Contains(w, "steps members up") || !strings.Contains(w, "alethia login") {
			t.Errorf("warning = %q", w)
		}
		if r := sipResult(t, out); r.Action != ResultUpdated || r.DryRun {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("the warning names who it would step up before it asks (#8848)", func(t *testing.T) {
		asked := sipConfirm(t, false)
		c := sipClient(api.SignInPolicy{})
		c.sipPolicy.WouldStepUp = &api.SignInStepUp{Count: 2, Members: []api.SignInStepUpMember{
			{UserID: "u1", Name: "Ana", Email: "ana@acme.test", Reason: "no_second_factor"},
			{UserID: "u2", Email: "bo@acme.test", Reason: "no_second_factor"},
		}}
		p, _, errOut := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		want := "2 members would be stepped up: Ana <ana@acme.test> (no second factor), bo@acme.test (no second factor)."
		if *asked != 1 || !strings.Contains(errOut.String(), want) {
			t.Errorf("asked %d, warning = %q", *asked, errOut.String())
		}
	})
	t.Run("a no sends nothing", func(t *testing.T) {
		sipConfirm(t, false)
		c := sipClient(api.SignInPolicy{})
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.sipSet) != 0 || out.Len() != 0 {
			t.Errorf("a refused confirmation sent %v and printed %q", c.sipSet, out.String())
		}
	})
	t.Run("tightening with nobody to ask and no --yes is refused, naming --yes", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{})
		p, _, _ := newTestPrinter("json", Mode{})
		err := runSignInPolicySet(c, p, sipInput{PasskeyOnly: "on"}, false, false)
		var e *clierr.Error
		if !errors.As(err, &e) || e.Exit != clierr.ExitInputRequired || e.Hint != sipCmdSet+" --yes" {
			t.Errorf("err = %v", err)
		}
		if len(c.sipSet) != 0 {
			t.Errorf("sent %v without a confirmation", c.sipSet)
		}
	})
	t.Run("--yes sends it with nobody to ask, and still warns", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{})
		p, _, errOut := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{IdpMfa: "on"}, true, false); err != nil {
			t.Fatal(err)
		}
		if len(c.sipSet) != 1 || !strings.Contains(errOut.String(), "steps members up") {
			t.Errorf("sent %v, warned %q", c.sipSet, errOut.String())
		}
	})
	t.Run("a change the policy already holds reports unchanged", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true})
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		if r := sipResult(t, out); r.Action != ResultUnchanged {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("a bad value is refused before anything is read", func(t *testing.T) {
		c := sipClient(api.SignInPolicy{})
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{MaxAge: "soon"}, true, false); err == nil || len(c.sipSet) != 0 {
			t.Errorf("err = %v, sent %v", err, c.sipSet)
		}
	})
	t.Run("a refused or empty read sends nothing", func(t *testing.T) {
		c := &fakeClient{err: errBoom}
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, true, false); err == nil || len(c.sipSet) != 0 {
			t.Errorf("err = %v, sent %v", err, c.sipSet)
		}
		empty := &fakeClient{}
		if err := runSignInPolicySet(empty, p, sipInput{SecondFactor: "on"}, true, false); err == nil || len(empty.sipSet) != 0 {
			t.Errorf("an empty read: err = %v, sent %v", err, empty.sipSet)
		}
	})
	t.Run("the console's refusal fails the command", func(t *testing.T) {
		c := sipClient(api.SignInPolicy{})
		c.sipSetErr = &api.APIError{StatusCode: http.StatusConflict, Code: sipCodeOwnerNeedsFactor, Message: "Set up a second factor for your own account before you require one."}
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, true, false); err == nil {
			t.Error("a refused change succeeded")
		}
	})
	t.Run("an empty answer fails", func(t *testing.T) {
		c := sipClient(api.SignInPolicy{})
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(&sipNilUpdateClient{c}, p, sipInput{SecondFactor: "off"}, false, false); err == nil {
			t.Error("an empty answer succeeded")
		}
	})
	t.Run("an answer that changed nothing reports unchanged", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{SessionIdleMinutes: sipMinutes(30)})
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{Idle: "30m"}, false, false); err != nil {
			t.Fatal(err)
		}
		if r := sipResult(t, out); r.Action != ResultUnchanged {
			t.Errorf("result = %+v", r)
		}
	})
}

func TestSignInPolicySet_ADryRunSendsNothing(t *testing.T) {
	c := sipClient(api.SignInPolicy{})
	p, out, _ := newTestPrinter("json", Mode{})
	in := sipInput{SecondFactor: "on", PasskeyOnly: "off", IdpMfa: "on", MaxAge: "7d", Idle: "none"}
	if err := runSignInPolicySet(c, p, in, false, true); err != nil {
		t.Fatal(err)
	}
	if len(c.sipSet) != 0 {
		t.Errorf("a dry run sent %v", c.sipSet)
	}
	r := sipResult(t, out)
	if !r.DryRun {
		t.Errorf("result = %+v", r)
	}
	raw, _ := json.Marshal(r.Object)
	if !strings.Contains(string(raw), `"session_idle_minutes":null`) || !strings.Contains(string(raw), `"session_max_age_minutes":10080`) {
		t.Errorf("the planned request is %s", raw)
	}
}

func TestSignInPolicySet_Form(t *testing.T) {
	t.Run("nothing named with nobody to ask is refused, naming every flag", func(t *testing.T) {
		gmNoTTY(t)
		c := sipClient(api.SignInPolicy{})
		p, _, _ := newTestPrinter("json", Mode{})
		err := runSignInPolicySet(c, p, sipInput{}, false, false)
		if err == nil || !strings.Contains(err.Error(), "--require-second-factor") || !strings.Contains(err.Error(), "--session-idle") {
			t.Errorf("err = %v", err)
		}
		if len(c.sipSet) != 0 {
			t.Errorf("sent %v", c.sipSet)
		}
	})
	t.Run("a form left as it was changes nothing and sends nothing", func(t *testing.T) {
		forms := gmForms(t)
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true, SessionMaxAgeMinutes: sipMinutes(720), SessionIdleMinutes: sipMinutes(45)})
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{}, false, false); err != nil {
			t.Fatal(err)
		}
		if *forms != 1 || len(c.sipSet) != 0 {
			t.Errorf("opened %d forms, sent %v", *forms, c.sipSet)
		}
		if r := sipResult(t, out); r.Action != ResultUnchanged {
			t.Errorf("result = %+v", r)
		}
	})
	t.Run("a form that fails, or a read that fails, sends nothing", func(t *testing.T) {
		projTTY(t)
		prev := runHuhForm
		t.Cleanup(func() { runHuhForm = prev })
		runHuhForm = func(...*huh.Group) error { return errBoom }
		c := sipClient(api.SignInPolicy{})
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{}, false, false); !errors.Is(err, errBoom) {
			t.Errorf("err = %v", err)
		}
		failing := &fakeClient{err: errBoom}
		if err := runSignInPolicySet(failing, p, sipInput{}, false, false); err == nil {
			t.Error("a refused read opened a form")
		}
		if len(c.sipSet)+len(failing.sipSet) != 0 {
			t.Error("sent a change")
		}
	})
}

// sipNilUpdateClient answers a change with no record, as a broken control plane might.
type sipNilUpdateClient struct{ *fakeClient }

func (n *sipNilUpdateClient) UpdateSignInPolicy(api.SignInPolicyChange) (*api.SignInPolicyUpdated, error) {
	return nil, nil
}

func TestSignInPolicyStepUpList(t *testing.T) {
	member := func(i int, reason string) api.SignInStepUpMember {
		return api.SignInStepUpMember{UserID: fmt.Sprint(i), Email: fmt.Sprintf("m%d@acme.test", i), Reason: reason}
	}
	on := api.SignInPolicyChange{RequireSecondFactor: sipBool(true)}
	list := func(count int, ms ...api.SignInStepUpMember) *api.SignInPolicy {
		return &api.SignInPolicy{WouldStepUp: &api.SignInStepUp{Count: count, Members: ms}}
	}
	t.Run("no list for a caller who may not manage members", func(t *testing.T) {
		if got := signInPolicyStepUpList(on, &api.SignInPolicy{}); got != "" {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("nobody named when the change requires no factor", func(t *testing.T) {
		lifetime := api.SignInPolicyChange{SessionIdle: &api.Lifetime{Minutes: 30}}
		if got := signInPolicyStepUpList(lifetime, list(1, member(1, "no_second_factor"))); got != "" {
			t.Errorf("list = %q", got)
		}
		required := list(1, member(1, "no_second_factor"))
		required.RequireSecondFactor = true
		if got := signInPolicyStepUpList(lifetime, required); got != "" {
			t.Errorf("an unchanged requirement named %q", got)
		}
		passkeysOnly := api.SignInPolicyChange{PhishingResistantOnly: sipBool(true)}
		if got := signInPolicyStepUpList(passkeysOnly, list(1, member(1, "no_second_factor"))); got != "" {
			t.Errorf("passkeys-only without the requirement named %q", got)
		}
	})
	t.Run("nobody stepped up says so", func(t *testing.T) {
		if got := signInPolicyStepUpList(on, list(0)); got != " No current member lacks a compliant second factor." {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("one member is singular", func(t *testing.T) {
		got := signInPolicyStepUpList(on, list(1, member(1, "no_second_factor")))
		if got != " 1 member would be stepped up: m1@acme.test (no second factor)." {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("names ten and counts the rest, past what the read named", func(t *testing.T) {
		current := list(73)
		for i := 0; i < 50; i++ {
			current.WouldStepUp.Members = append(current.WouldStepUp.Members, member(i, "no_second_factor"))
		}
		got := signInPolicyStepUpList(on, current)
		if !strings.HasPrefix(got, " 73 members would be stepped up: m0@acme.test") ||
			!strings.Contains(got, "m9@acme.test") || strings.Contains(got, "m10@acme.test") ||
			!strings.HasSuffix(got, ", and 63 more.") {
			t.Errorf("list = %q", got)
		}
	})
	t.Run("passkeys-only on a required policy names who holds only an authenticator app", func(t *testing.T) {
		current := list(1, api.SignInStepUpMember{UserID: "u", Name: "Ana", Email: "a@acme.test", Reason: "not_phishing_resistant"})
		current.RequireSecondFactor = true
		got := signInPolicyStepUpList(api.SignInPolicyChange{PhishingResistantOnly: sipBool(true)}, current)
		if got != " 1 member would be stepped up: Ana <a@acme.test> (only an authenticator app, no passkey)." {
			t.Errorf("list = %q", got)
		}
	})
}

// TestSignInPolicySet_CountsUnderTheProposedSetting holds `set` to naming who the change itself steps
// up when it flips passkeys-only (#8656 Q11): the list is read again under the proposed setting, as
// the console's confirmation reads it, and a change that leaves the setting alone reads nothing more.
func TestSignInPolicySet_CountsUnderTheProposedSetting(t *testing.T) {
	appOnly := api.SignInStepUpMember{UserID: "u1", Name: "Ana", Email: "ana@acme.test", Reason: "not_phishing_resistant"}
	none := api.SignInStepUpMember{UserID: "u2", Email: "bo@acme.test", Reason: "no_second_factor"}
	t.Run("turning passkeys-only on names who holds only an app", func(t *testing.T) {
		asked := sipConfirm(t, false)
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true})
		c.sipPolicy.WouldStepUp = &api.SignInStepUp{Count: 1, Members: []api.SignInStepUpMember{none}}
		c.sipProposed = map[bool]*api.SignInStepUp{true: {Count: 2, Members: []api.SignInStepUpMember{appOnly, none}}}
		p, _, errOut := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{PasskeyOnly: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		want := "2 members would be stepped up: Ana <ana@acme.test> (only an authenticator app, no passkey), bo@acme.test (no second factor)."
		if *asked != 1 || len(c.sipProposes) != 1 || !c.sipProposes[0] || !strings.Contains(errOut.String(), want) {
			t.Errorf("asked %d, proposed %v, warning = %q", *asked, c.sipProposes, errOut.String())
		}
		if strings.Contains(errOut.String(), "Counted against") {
			t.Errorf("the warning still hedges about the current policy: %q", errOut.String())
		}
	})
	t.Run("requiring a factor without touching passkeys-only reads the list once", func(t *testing.T) {
		sipConfirm(t, false)
		c := sipClient(api.SignInPolicy{})
		c.sipPolicy.WouldStepUp = &api.SignInStepUp{Count: 1, Members: []api.SignInStepUpMember{none}}
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{SecondFactor: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.sipProposes) != 0 {
			t.Errorf("read the proposed list %v for a change that leaves passkeys-only alone", c.sipProposes)
		}
	})
	t.Run("a caller told no names is not asked for them again", func(t *testing.T) {
		sipConfirm(t, false)
		c := sipClient(api.SignInPolicy{RequireSecondFactor: true})
		p, _, _ := newTestPrinter("json", Mode{})
		if err := runSignInPolicySet(c, p, sipInput{PasskeyOnly: "on"}, false, false); err != nil {
			t.Fatal(err)
		}
		if len(c.sipProposes) != 0 {
			t.Errorf("read the proposed list %v though the read carried none", c.sipProposes)
		}
	})
}
