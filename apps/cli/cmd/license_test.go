// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// The `alethia license` commands (#8937). What is held here is the CLI's half: `status` prints the
// rows the console's status card draws, in its words, with the licensee only for someone who manages
// the license; `check` prints what installing a license would do, every refusal is the console's one
// sentence with a non-zero exit, and the file comes from the argument, standard input or a prompt.
// The routes' half is apps/console/tests/app/api/cli/license-routes.test.ts.

// licTestNow is the clock the distances in these tests are counted from: 6 Dec 2026, 12:00 UTC.
var licTestNow = time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)

// licExpiring is the issue's example license: Enterprise, ending 24 Dec 2026, sixteen features.
func licExpiring(canManage bool) *api.LicenseStatus {
	s := &api.LicenseStatus{
		Build: "enterprise", State: "expiring", Tier: "enterprise",
		ExpiresAt: "2026-12-24T00:00:00.000Z", GraceEndsAt: "2027-01-23T00:00:00.000Z",
		Capabilities: make([]string, 16), CanManage: canManage,
	}
	if canManage {
		s.LicensedTo = "Example GmbH"
	}
	return s
}

// licAsClierr returns err as a classified error, failing the test when it is not one.
func licAsClierr(t *testing.T, err error) *clierr.Error {
	t.Helper()
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("not a classified error: %v", err)
	}
	return e
}

func TestLicenseStatusRows(t *testing.T) {
	t.Run("a license holder sees the issue's card, in the console's words", func(t *testing.T) {
		got := licenseStatusRows(licExpiring(true), licTestNow)
		want := [][]string{
			{"Status", "Expires soon"},
			{"Licensed to", "Example GmbH"},
			{"Tier", "Enterprise"},
			{"Expires", "24 Dec 2026 (in 18 days)"},
			{"Unlocks", "16 features"},
		}
		if !rowsEqual(got, want) {
			t.Errorf("rows = %v\nwant   %v", got, want)
		}
	})
	t.Run("anyone else gets no Licensed to row at all", func(t *testing.T) {
		for _, r := range licenseStatusRows(licExpiring(false), licTestNow) {
			if r[0] == "Licensed to" {
				t.Errorf("a member without license:manage was shown %v", r)
			}
		}
	})
	t.Run("an invalid license shows no claims", func(t *testing.T) {
		s := licExpiring(true)
		s.State = "invalid"
		want := [][]string{{"Status", "Not valid"}, {"Licensed to", "—"}, {"Unlocks", "Nothing. Enterprise features are off."}}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("an unknown status shows no claims and no licensee", func(t *testing.T) {
		s := licExpiring(true)
		s.State = "unknown"
		want := [][]string{{"Status", "Unknown"}, {"Unlocks", "Nothing until the status can be read."}}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("a license in its grace period names both ends", func(t *testing.T) {
		s := licExpiring(false)
		s.State, s.ExpiresAt, s.GraceEndsAt = "grace", "2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z"
		want := [][]string{
			{"Status", "Ended · grace period"}, {"Tier", "Enterprise"},
			{"Ended", "1 Dec 2026 (6 days ago)"}, {"Grace ends", "31 Dec 2026 (in 25 days)"},
			{"Unlocks", "16 features"},
		}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("an expired license was unlocking, and unlocks nothing", func(t *testing.T) {
		s := licExpiring(false)
		s.State, s.ExpiresAt, s.GraceEndsAt, s.Capabilities = "expired", "2026-10-01T00:00:00.000Z", "2026-10-31T00:00:00.000Z", nil
		want := [][]string{
			{"Status", "Expired"}, {"Tier", "Enterprise"},
			{"Ended", "1 Oct 2026 · grace ended 31 Oct 2026"},
			{"Was unlocking", "Nothing until a new license is installed."},
		}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("a license with no end says so", func(t *testing.T) {
		s := licExpiring(false)
		s.State, s.ExpiresAt, s.GraceEndsAt, s.Capabilities = "active", "", "", []string{"sso"}
		want := [][]string{{"Status", "Active"}, {"Tier", "Enterprise"}, {"Expires", "No end date"}, {"Unlocks", "1 feature"}}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("the community build says which build it is and nothing else", func(t *testing.T) {
		s := &api.LicenseStatus{Build: "community", State: "none"}
		want := [][]string{{"Status", "No license"}, {"Build", "Self-managed · Community build"}}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
	t.Run("no license on the enterprise build unlocks nothing", func(t *testing.T) {
		s := &api.LicenseStatus{Build: "enterprise", State: "none", CanManage: true}
		want := [][]string{{"Status", "No license"}, {"Licensed to", "—"}, {"Unlocks", "0 features"}}
		if got := licenseStatusRows(s, licTestNow); !rowsEqual(got, want) {
			t.Errorf("rows = %v", got)
		}
	})
}

// rowsEqual reports whether two card row sets are the same rows in the same order.
func rowsEqual(a, b [][]string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if strings.Join(a[i], "\x00") != strings.Join(b[i], "\x00") {
			return false
		}
	}
	return true
}

func TestLicenseDateWithDistance(t *testing.T) {
	cases := map[string]string{
		"2026-12-24T00:00:00.000Z": "24 Dec 2026 (in 18 days)",
		"2026-12-07T00:00:00.000Z": "7 Dec 2026 (in 1 day)",
		"2026-12-06T12:00:00.000Z": "6 Dec 2026 (today)",
		"2026-12-05T00:00:00.000Z": "5 Dec 2026 (2 days ago)",
		"not a date":               "not a date",
	}
	for iso, want := range cases {
		if got := licenseDateWithDistance(iso, licTestNow); got != want {
			t.Errorf("%s: got %q, want %q", iso, got, want)
		}
	}
}

func TestLicenseStatus(t *testing.T) {
	t.Run("prints the license as json for a program", func(t *testing.T) {
		var out bytes.Buffer
		if err := runLicenseStatus(&fakeClient{fakeLicense: fakeLicense{licStatus: licExpiring(true)}}, &out, ui.FormatJSON); err != nil {
			t.Fatal(err)
		}
		var got api.LicenseStatus
		if err := json.Unmarshal(out.Bytes(), &got); err != nil || got.State != "expiring" || got.LicensedTo != "Example GmbH" {
			t.Errorf("printed %s (%v)", out.String(), err)
		}
	})
	t.Run("prints the card for a person", func(t *testing.T) {
		prev := licenseNow
		licenseNow = func() time.Time { return licTestNow }
		t.Cleanup(func() { licenseNow = prev })
		var out bytes.Buffer
		if err := runLicenseStatus(&fakeClient{fakeLicense: fakeLicense{licStatus: licExpiring(true)}}, &out, ui.FormatTable); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"Expires soon", "Example GmbH", "Enterprise", "24 Dec 2026 (in 18 days)", "16 features"} {
			if !strings.Contains(out.String(), want) {
				t.Errorf("the card has no %q:\n%s", want, out.String())
			}
		}
	})
	t.Run("the hosted service's 404 exits 6 and says why", func(t *testing.T) {
		err := runLicenseStatus(&fakeClient{err: &api.APIError{StatusCode: http.StatusNotFound, Message: "Not found."}}, &bytes.Buffer{}, ui.FormatJSON)
		e := licAsClierr(t, licenseError(err, false))
		if e.Exit != clierr.ExitNotFound || !strings.Contains(e.Hint, "hosted service") {
			t.Errorf("exit %d, hint %q", e.Exit, e.Hint)
		}
	})
	t.Run("a refused read exits 5 without the check's hint", func(t *testing.T) {
		err := runLicenseStatus(&fakeClient{err: &api.APIError{StatusCode: http.StatusForbidden, Message: "Forbidden"}}, &bytes.Buffer{}, ui.FormatJSON)
		e := licAsClierr(t, licenseError(err, false))
		if e.Exit != clierr.ExitForbidden || strings.Contains(e.Hint, "check a license") {
			t.Errorf("exit %d, hint %q", e.Exit, e.Hint)
		}
	})
	t.Run("no record is an error, not an empty card", func(t *testing.T) {
		if err := runLicenseStatus(&fakeClient{}, &bytes.Buffer{}, ui.FormatJSON); err == nil {
			t.Error("printed a license that was never sent")
		}
	})
}

func TestLicenseCheck(t *testing.T) {
	valid := &api.LicenseCheck{Kind: "valid", LicensedTo: "Example GmbH", Tier: "enterprise", ExpiresAt: "2027-12-01T00:00:00.000Z", Capabilities: []string{"sso"}}

	t.Run("a valid license: the console's sentence and the install step, and the text is sent as read", func(t *testing.T) {
		p, out, _ := newTestPrinter(ui.FormatTable, Mode{})
		c := &fakeClient{fakeLicense: fakeLicense{licCheck: valid}}
		if err := runLicenseCheck(c, p, "a.b.c"); err != nil {
			t.Fatal(err)
		}
		want := "Valid for this instance. Licensed to Example GmbH, expires 1 Dec 2027.\n" +
			"Install: set ALETHIA_LICENSE_KEY, then restart the console.\n"
		if out.String() != want {
			t.Errorf("printed %q\nwant    %q", out.String(), want)
		}
		if len(c.licChecked) != 1 || c.licChecked[0] != "a.b.c" {
			t.Errorf("sent %v", c.licChecked)
		}
	})
	t.Run("a valid license with no end says so", func(t *testing.T) {
		r := *valid
		r.ExpiresAt = ""
		if got := licenseValidSentence(&r); got != "Valid for this instance. Licensed to Example GmbH, with no end date." {
			t.Errorf("got %q", got)
		}
	})
	t.Run("a valid license is the result itself for a program", func(t *testing.T) {
		p, out, _ := newTestPrinter(ui.FormatJSON, Mode{})
		if err := runLicenseCheck(&fakeClient{fakeLicense: fakeLicense{licCheck: valid}}, p, "a.b.c"); err != nil {
			t.Fatal(err)
		}
		var got api.LicenseCheck
		if err := json.Unmarshal(out.Bytes(), &got); err != nil || got.Kind != "valid" {
			t.Errorf("printed %s (%v)", out.String(), err)
		}
	})
	t.Run("the installed license is not an error", func(t *testing.T) {
		p, out, _ := newTestPrinter(ui.FormatTable, Mode{})
		if err := runLicenseCheck(&fakeClient{fakeLicense: fakeLicense{licCheck: &api.LicenseCheck{Kind: "installed"}}}, p, "a.b.c"); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "Already installed.") {
			t.Errorf("printed %q", out.String())
		}
	})

	refusals := []struct {
		kind, sentence string
		exit           int
	}{
		{"unusable", "This license can't be used on this instance. Ask Alethia Labs for a new one.", clierr.ExitUsage},
		{"a-kind-from-a-newer-console", "This license can't be used on this instance. Ask Alethia Labs for a new one.", clierr.ExitUsage},
		{"expired", "Already expired. Installing it would not turn anything on. Use the renewal you were sent.", clierr.ExitUsage},
		{"not-a-license", "This isn't a license. Check that the file holds the whole text you received.", clierr.ExitUsage},
		{"failed", "Couldn't check the license. Try again.", clierr.ExitUnavailable},
	}
	for _, r := range refusals {
		t.Run(r.kind+" is one sentence and a non-zero exit, and prints no result", func(t *testing.T) {
			p, out, _ := newTestPrinter(ui.FormatJSON, Mode{})
			err := runLicenseCheck(&fakeClient{fakeLicense: fakeLicense{licCheck: &api.LicenseCheck{Kind: r.kind}}}, p, "a.b.c")
			e := licAsClierr(t, licenseError(err, true))
			if e.Message != r.sentence || e.Exit != r.exit {
				t.Errorf("got %q (exit %d), want %q (exit %d)", e.Message, e.Exit, r.sentence, r.exit)
			}
			if out.Len() != 0 {
				t.Errorf("a refusal printed a result: %s", out.String())
			}
		})
	}

	t.Run("a caller who does not run the instance exits 5 and is told who can", func(t *testing.T) {
		p, _, _ := newTestPrinter(ui.FormatJSON, Mode{})
		err := runLicenseCheck(&fakeClient{err: &api.APIError{StatusCode: http.StatusForbidden, Code: "forbidden", Message: "Only someone who runs this instance can check a license."}}, p, "a.b.c")
		e := licAsClierr(t, licenseError(err, true))
		if e.Exit != clierr.ExitForbidden || !strings.Contains(e.Message, "Only someone who runs this instance") || !strings.Contains(e.Hint, "ALETHIA_INSTANCE_ADMINS") {
			t.Errorf("exit %d, %q / %q", e.Exit, e.Message, e.Hint)
		}
	})
	t.Run("the hosted service exits 6", func(t *testing.T) {
		p, _, _ := newTestPrinter(ui.FormatJSON, Mode{})
		err := runLicenseCheck(&fakeClient{err: &api.APIError{StatusCode: http.StatusNotFound, Message: "Not found."}}, p, "a.b.c")
		if e := licAsClierr(t, licenseError(err, true)); e.Exit != clierr.ExitNotFound {
			t.Errorf("exit %d", e.Exit)
		}
	})
	t.Run("no error stays no error", func(t *testing.T) {
		if licenseError(nil, true) != nil {
			t.Error("made an error out of nil")
		}
	})
}

func TestLicenseCheckInput(t *testing.T) {
	t.Run("a file is read and trimmed", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "license.txt")
		if err := os.WriteFile(path, []byte("  a.b.c\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := readLicenseFile(path, strings.NewReader("unused"))
		if err != nil || got != "a.b.c" {
			t.Errorf("got %q, %v", got, err)
		}
	})
	t.Run("- reads standard input", func(t *testing.T) {
		got, err := readLicenseFile("-", strings.NewReader("a.b.c\n"))
		if err != nil || got != "a.b.c" {
			t.Errorf("got %q, %v", got, err)
		}
	})
	t.Run("a file that is not there is refused before anything is sent", func(t *testing.T) {
		_, err := readLicenseFile(filepath.Join(t.TempDir(), "missing.txt"), nil)
		if e := licAsClierr(t, err); e.Exit != clierr.ExitUsage || !strings.Contains(e.Message, "no file at") {
			t.Errorf("exit %d, %q", e.Exit, e.Message)
		}
	})
	t.Run("an oversized file is read only as far as the limit", func(t *testing.T) {
		got, err := readLicenseFile("-", strings.NewReader(strings.Repeat("x", licenseMaxRead*2)))
		if err != nil || len(got) != licenseMaxRead {
			t.Errorf("read %d bytes, %v", len(got), err)
		}
	})
	t.Run("a path given is used as given", func(t *testing.T) {
		if got, err := licenseFilePath("./license.txt"); err != nil || got != "./license.txt" {
			t.Errorf("got %q, %v", got, err)
		}
	})
	t.Run("no file and nobody to ask: exit 9, naming the argument", func(t *testing.T) {
		prev := noInputMode
		noInputMode = true
		t.Cleanup(func() { noInputMode = prev })
		_, err := licenseFilePath("")
		e := licAsClierr(t, err)
		if e.Exit != clierr.ExitInputRequired || !strings.Contains(e.Message, "no license file given") {
			t.Errorf("exit %d, %q", e.Exit, e.Message)
		}
	})
}

func TestLicenseWords(t *testing.T) {
	if got := licenseBadgeOf("a-state-from-a-newer-console"); got != "a-state-from-a-newer-console" {
		t.Errorf("an unknown state is shown as %q, want it as sent", got)
	}
	if got := licenseTier(""); got != "" {
		t.Errorf("an empty tier became %q", got)
	}
	if got := licenseDay("yesterday"); got != "yesterday" {
		t.Errorf("an instant that does not parse became %q", got)
	}
}

func TestLicenseEdges(t *testing.T) {
	t.Run("a check with no record is an error", func(t *testing.T) {
		p, _, _ := newTestPrinter(ui.FormatJSON, Mode{})
		if err := runLicenseCheck(&fakeClient{}, p, "a.b.c"); err == nil {
			t.Error("printed a result that was never sent")
		}
	})
	t.Run("a directory cannot be read as a license", func(t *testing.T) {
		if _, err := readLicenseFile(t.TempDir(), nil); licAsClierr(t, err).Exit != clierr.ExitUsage {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("a file that cannot be opened is refused", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "locked.txt")
		if err := os.WriteFile(path, []byte("a.b.c"), 0o000); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Open(path); err == nil {
			t.Skip("running as a user that reads any file")
		}
		_, err := readLicenseFile(path, nil)
		if e := licAsClierr(t, err); e.Exit != clierr.ExitUsage || !strings.Contains(e.Message, "could not read") {
			t.Errorf("exit %d, %q", e.Exit, e.Message)
		}
	})
	t.Run("no credentials builds no client", func(t *testing.T) {
		isolatedHome(t)
		prev := noInputMode
		noInputMode = true
		t.Cleanup(func() { noInputMode = prev })
		if _, err := licenseClientFor(); err == nil {
			t.Error("a client was built with no credentials")
		}
	})
}
