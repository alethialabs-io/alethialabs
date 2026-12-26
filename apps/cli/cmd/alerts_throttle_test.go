// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// TestValidThrottle pins the form's throttle rule: blank (the default) and whole seconds of 0 or
// more pass; a negative number, a fraction and text are refused.
func TestValidThrottle(t *testing.T) {
	for _, ok := range []string{"", "  ", "0", "300", " 900 "} {
		if err := validThrottle(ok); err != nil {
			t.Errorf("validThrottle(%q) = %v, want nil", ok, err)
		}
	}
	for _, bad := range []string{"-1", "1.5", "five", "300s"} {
		if err := validThrottle(bad); err == nil {
			t.Errorf("validThrottle(%q) accepted a value that is not whole seconds, 0 or more", bad)
		}
	}
}

// TestParseThrottleAnswer pins how a form answer becomes seconds: blank keeps the control plane's
// default, a number is taken as given (0 included), and anything else is refused with the value
// named rather than silently defaulted.
func TestParseThrottleAnswer(t *testing.T) {
	cases := []struct {
		in   string
		want int
	}{
		{"", defaultAlertThrottleSeconds},
		{"   ", defaultAlertThrottleSeconds},
		{"0", 0},
		{" 900 ", 900},
	}
	for _, c := range cases {
		got, err := parseThrottleAnswer(c.in)
		if err != nil || got != c.want {
			t.Errorf("parseThrottleAnswer(%q) = %d, %v; want %d", c.in, got, err, c.want)
		}
	}
	for _, bad := range []string{"-5", "soon"} {
		_, err := parseThrottleAnswer(bad)
		if err == nil || !strings.Contains(err.Error(), bad) {
			t.Errorf("parseThrottleAnswer(%q) = %v, want a refusal naming the value", bad, err)
		}
	}
}

// TestNotificationForms_AFormErrorIsReturned pins that every notification form hands back the
// error its form returned (an aborted or failed form) instead of creating from a half-answered draft.
func TestNotificationForms_AFormErrorIsReturned(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return errBoom }

	if _, err := askAlertDraft(alertDraft{}, []govRef{{ID: "ch1", Name: "Ops on-call"}}, true); !errors.Is(err, errBoom) {
		t.Errorf("alerts create form: got %v, want the form's error", err)
	}
	if _, err := askChannelDraft(channelDraft{}); !errors.Is(err, errBoom) {
		t.Errorf("channels create form: got %v, want the form's error", err)
	}
	for _, typ := range []string{"email", "pagerduty", "webhook"} {
		if _, err := askChannelDestination(channelDraft{Name: "n", Type: typ}); !errors.Is(err, errBoom) {
			t.Errorf("channels create destination (%s): got %v, want the form's error", typ, err)
		}
	}
}

// TestAskAlertDraft_TheThrottleDefaultSurvivesAnUntouchedForm pins that a form submitted without
// touching the throttle keeps the default, and a complete draft comes back unchanged otherwise.
func TestAskAlertDraft_TheThrottleDefaultSurvivesAnUntouchedForm(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }

	draft := alertDraft{Name: "r", Events: []string{"system.deploy.failed"}, ChannelIDs: []string{"ch1"},
		Severity: "warning", ThrottleSeconds: defaultAlertThrottleSeconds}
	got, err := askAlertDraft(draft, nil, true)
	if err != nil || got.ThrottleSeconds != defaultAlertThrottleSeconds {
		t.Errorf("askAlertDraft = %+v, %v; want the default throttle kept", got, err)
	}
}

// TestRunChannelsCreate_ACSVWriteFailureIsReturned pins that a csv result that cannot be written is
// an error, and the signing secret is not then printed as if the row had been.
func TestRunChannelsCreate_ACSVWriteFailureIsReturned(t *testing.T) {
	var said strings.Builder
	p := &Printer{Out: failWriter{}, Err: &said, Format: "csv"}
	draft := channelDraft{Name: "hook", Type: "webhook", URL: "https://hooks.example.com"}
	if err := runChannelsCreate(&fakeClient{createdChanSecret: "whsec_abc"}, p, draft, false); err == nil {
		t.Fatal("a csv row that could not be written was reported as a success")
	}
	if strings.Contains(said.String(), "whsec_abc") {
		t.Errorf("the secret was printed although the row was not: %q", said.String())
	}
}

// TestAskAlertDraft_AnInvalidThrottleAnswerIsRefused pins that a throttle answer that is not a
// number of seconds, 0 or more, is refused after the form rather than sent to the control plane.
func TestAskAlertDraft_AnInvalidThrottleAnswerIsRefused(t *testing.T) {
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }

	draft := alertDraft{Name: "r", Events: []string{"system.deploy.failed"}, ChannelIDs: []string{"ch1"},
		Severity: "warning", ThrottleSeconds: -5}
	if _, err := askAlertDraft(draft, nil, true); err == nil {
		t.Fatal("a negative throttle answer was accepted")
	}
}

// noChannelClient answers a channel create with no channel in it.
type noChannelClient struct{ *fakeClient }

// CreateChannel returns a result that carries no channel.
func (noChannelClient) CreateChannel(string, string, map[string]interface{}) (*api.CreatedChannel, error) {
	return &api.CreatedChannel{}, nil
}

// TestRunChannelsCreate_AnAnswerWithNoChannelIsAnError pins that a create the control plane
// answered without a channel is reported as an error, not printed as a success.
func TestRunChannelsCreate_AnAnswerWithNoChannelIsAnError(t *testing.T) {
	var out strings.Builder
	p := &Printer{Out: &out, Err: &out, Format: "json"}
	draft := channelDraft{Name: "hook", Type: "webhook", URL: "https://hooks.example.com"}
	if err := runChannelsCreate(noChannelClient{&fakeClient{}}, p, draft, false); err == nil {
		t.Fatalf("an answer with no channel was reported as a success: %q", out.String())
	}
}
