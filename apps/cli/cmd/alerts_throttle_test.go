// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"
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
