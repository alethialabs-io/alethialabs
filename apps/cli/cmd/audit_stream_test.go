// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// The `alethia audit-stream` commands (#8660). What is held here is the CLI's half, below the cobra
// tree: each command resolves what it was given, refuses what it cannot ask for with the value to
// pass, sends the request the route takes, sends nothing on a dry run, and never prints a secret.
// audit_stream_e2e_test.go drives the same commands through the real tree; the route's half is
// apps/console/tests/api/cli/audit-stream-routes.test.ts.

// The shared confirmation guard learns this family's confirming commands here, so this unit adds its
// rows without editing a list another unit owns.
func init() {
	hygCliConfirmDestructive = append(hygCliConfirmDestructive,
		struct {
			name string
			args []string
		}{"audit_stream_pause", []string{"audit-stream", "pause", "33333333-3333-4333-8333-333333333333"}},
		struct {
			name string
			args []string
		}{"audit_stream_delete", []string{"audit-stream", "delete", "33333333-3333-4333-8333-333333333333"}},
	)
}

// asUnitSecret is a secret the unit tests send, so a test can look for where it was printed.
const asUnitSecret = "unit-secret-0123456789abcdef"

// asNoTTY makes every prompt unavailable for the test, as --no-input does.
func asNoTTY(t *testing.T) {
	t.Helper()
	prev := noInputMode
	noInputMode = true
	t.Cleanup(func() { noInputMode = prev })
}

// asForms makes prompts available and answers each form with nothing, counting them.
func asForms(t *testing.T) *int {
	t.Helper()
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	n := 0
	runHuhForm = func(...*huh.Group) error { n++; return nil }
	return &n
}

// asFake is a fake holding one destination of each kind; the Datadog one is paused.
func asFake() *fakeClient {
	errText := "HTTP 401 from the receiver"
	success := "2026-12-03T10:00:00Z"
	return &fakeClient{fakeAuditStream: fakeAuditStream{
		asStatus: &api.AuditStreamStatus{Entitled: true, CanManage: true, MaxDestinations: 3},
		asDestinations: []api.AuditStreamDestination{
			{ID: "d-webhook", Name: "SIEM", Kind: asKindWebhook, CredentialStored: true, Enabled: true, State: "invalid",
				Config:    api.AuditStreamConfig{Kind: asKindWebhook, URL: "https://siem.example.com/in", Format: "ndjson"},
				LastError: &errText, LastSuccessAt: &success, StartsAt: "2026-12-01T00:00:00Z", CreatedAt: "2026-12-01T00:00:00Z"},
			{ID: "d-splunk", Name: "Splunk", Kind: asKindSplunk, CredentialStored: true, Enabled: true, State: "active",
				Config: api.AuditStreamConfig{Kind: asKindSplunk, URL: "https://hec.example.com", Index: "audit", Sourcetype: "alethia", Source: "console"}},
			{ID: "d-datadog", Name: "Datadog", Kind: asKindDatadog, CredentialStored: true, Enabled: false, State: "active",
				Config: api.AuditStreamConfig{Kind: asKindDatadog, Site: "datadoghq.eu", Service: "alethia", Tags: []string{"env:prod"}}},
			{ID: "d-s3", Name: "Archive", Kind: asKindS3, Enabled: true, State: "active",
				Config: api.AuditStreamConfig{Kind: asKindS3, Bucket: "acme", Region: "eu-central-1", Prefix: "a/", RoleARN: "arn:aws:iam::1:role/r"}},
		},
	}}
}

// asNoSecret fails the test when the secret was printed anywhere.
func asNoSecret(t *testing.T, outs ...*bytes.Buffer) {
	t.Helper()
	for _, o := range outs {
		if strings.Contains(o.String(), asUnitSecret) {
			t.Errorf("the secret was printed:\n%s", o.String())
		}
	}
}

func TestAuditStreamError_SignInPolicyNamesTheConsoleAndLogin(t *testing.T) {
	err := auditStreamError(&api.APIError{StatusCode: http.StatusForbidden, Code: asSignInPolicyCode, Message: "Two-factor sign-in is required."})
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("not a classified error: %v", err)
	}
	if !strings.Contains(e.Message, "complete sign-in in the console") || !strings.Contains(e.Message, "alethia login") || e.Hint != "alethia login" {
		t.Errorf("message = %q, hint = %q; want the console, then `alethia login`", e.Message, e.Hint)
	}
	if auditStreamError(nil) != nil {
		t.Error("no error must stay no error")
	}
}

func TestAuditStreamError_AConflictPointsAtTheList(t *testing.T) {
	err := auditStreamError(&api.APIError{StatusCode: http.StatusConflict, Message: "At most three destinations."})
	var e *clierr.Error
	if !errors.As(err, &e) || !strings.Contains(e.Hint, asListCommand) {
		t.Errorf("a conflict should point at `%s`, got %v", asListCommand, err)
	}
}

func TestAuditStreamStatus_UnpublishedEgressSaysSo(t *testing.T) {
	c := asFake()
	var out bytes.Buffer
	if err := runAuditStreamStatus(c, &out, ui.FormatTable); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "not published") {
		t.Errorf("an unpublished egress set should read `not published`:\n%s", out.String())
	}
	out.Reset()
	if err := runAuditStreamStatus(c, &out, ui.FormatJSON); err != nil {
		t.Fatal(err)
	}
	var doc api.AuditStreamStatus
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil || doc.Egress.Published {
		t.Errorf("json = %s (%v); want published: false", out.String(), err)
	}
	c.asStatus.Egress = api.AuditStreamEgress{Published: true, Addresses: []string{"203.0.113.7", "2001:db8::/48"}}
	out.Reset()
	if err := runAuditStreamStatus(c, &out, ui.FormatTable); err != nil || !strings.Contains(out.String(), "203.0.113.7, 2001:db8::/48") {
		t.Errorf("a published set lists its addresses (%v):\n%s", err, out.String())
	}
}

func TestAuditStreamStatus_NoRecordAndAnErrorFail(t *testing.T) {
	c := asFake()
	c.asStatus = nil
	if err := runAuditStreamStatus(c, &bytes.Buffer{}, ui.FormatTable); err == nil {
		t.Error("an empty answer must fail")
	}
	c.err = errors.New("down")
	if err := runAuditStreamStatus(c, &bytes.Buffer{}, ui.FormatTable); err == nil {
		t.Error("an error must fail")
	}
}

func TestAuditStreamList_RowsSayStateAndTarget(t *testing.T) {
	ds := asFake().asDestinations
	rows := auditStreamListView.Rows(ds, ui.FormatTable)
	want := [][2]string{{"invalid", "https://siem.example.com/in"}, {"active", "https://hec.example.com"},
		{"paused", "Datadog datadoghq.eu"}, {"active", "s3://acme/a/ (eu-central-1)"}}
	for i, w := range want {
		if rows[i][3] != w[0] || rows[i][2] != w[1] {
			t.Errorf("row %d = %v, want state %q and target %q", i, rows[i], w[0], w[1])
		}
	}
	if rows[1][5] != "never" {
		t.Errorf("a destination that never delivered says so, got %q", rows[1][5])
	}
	if csv := auditStreamListView.Rows(ds, ui.FormatCSV); csv[2][3] != "active" {
		t.Errorf("csv carries the wire state, got %q", csv[2][3])
	}
}

func TestAuditStreamShow_EveryKindShowsItsSettingsAndNeverASecret(t *testing.T) {
	c := asFake()
	for _, d := range c.asDestinations {
		var out bytes.Buffer
		if err := runAuditStreamShow(c, &out, ui.FormatTable, d.Name); err != nil {
			t.Fatalf("%s: %v", d.Name, err)
		}
		if !strings.Contains(out.String(), "Secret stored") || !strings.Contains(out.String(), d.ID) {
			t.Errorf("%s:\n%s", d.Name, out.String())
		}
	}
	var out bytes.Buffer
	if err := runAuditStreamShow(c, &out, ui.FormatTable, "d-gone-but-not-a-uuid"); err == nil {
		t.Error("an unknown name must be refused")
	}
	if err := runAuditStreamShow(c, &out, ui.FormatTable, "00000000-0000-4000-8000-000000000009"); err == nil ||
		!strings.Contains(err.Error(), "no audit-stream destination") {
		t.Errorf("an unknown id must be refused, got %v", err)
	}
	c.err = errors.New("down")
	if err := runAuditStreamShow(c, &out, ui.FormatTable, "00000000-0000-4000-8000-000000000009"); err == nil {
		t.Error("a failed read must fail")
	}
}

func TestAuditStreamWhen_KeepsTextThatIsNotAnInstant(t *testing.T) {
	if asWhen("soon") != "soon" || asWhenOrNever(nil) != "never" {
		t.Error("asWhen must pass text through and say never for nothing")
	}
	empty := ""
	if asWhenOrNever(&empty) != "never" {
		t.Error("an empty instant is never")
	}
	if got := asWhen("2026-12-03T14:05:00Z"); got != "3 Dec 2026 14:05 UTC" {
		t.Errorf("asWhen = %q", got)
	}
}

// ── create ──────────────────────────────────────────────────────────────────────────────────────

func TestAuditStreamCreate_ASecretFromStdinIsSentAndNeverPrinted(t *testing.T) {
	asNoTTY(t)
	for _, format := range []string{"json", "table"} {
		c := asFake()
		p, out, errOut := newTestPrinter(format, Mode{})
		d := asCreateDraft{Name: " SIEM ", Kind: "Webhook", SecretStdin: true, Settings: asSettings{URL: "https://siem.example.com/in"}}
		if err := runAuditStreamCreate(c, p, d, strings.NewReader(asUnitSecret+"\n"), false); err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		if c.asCreated == nil || c.asCreated.Secret != asUnitSecret || c.asCreated.Name != "SIEM" ||
			c.asCreated.Config.Kind != asKindWebhook || c.asCreated.Config.Format != asDefaultFormat {
			t.Fatalf("sent %+v", c.asCreated)
		}
		asNoSecret(t, out, errOut)
	}
}

func TestAuditStreamCreate_DatadogTakesItsDefaultSiteAndEachTagOnce(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, _, _ := newTestPrinter("json", Mode{})
	d := asCreateDraft{Name: "DD", Kind: "datadog", SecretStdin: true,
		Settings: asSettings{Service: "alethia", Tags: []string{"env:prod,team:sec", "env:prod"}}}
	if err := runAuditStreamCreate(c, p, d, strings.NewReader(asUnitSecret), false); err != nil {
		t.Fatal(err)
	}
	cfg := c.asCreated.Config
	if cfg.Site != asDefaultSite || strings.Join(cfg.Tags, " ") != "env:prod team:sec" || cfg.Service != "alethia" {
		t.Errorf("config = %+v", cfg)
	}
}

func TestAuditStreamCreate_ADryRunSaysASecretWasGivenAndSendsNothing(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, out, errOut := newTestPrinter("json", Mode{})
	d := asCreateDraft{Name: "Splunk", Kind: asKindSplunk, SecretStdin: true, Settings: asSettings{URL: "https://hec.example.com", Index: "audit"}}
	if err := runAuditStreamCreate(c, p, d, strings.NewReader(asUnitSecret), true); err != nil {
		t.Fatal(err)
	}
	if c.asCreated != nil {
		t.Error("a dry run sent the create")
	}
	if !strings.Contains(out.String(), `"secret_given": true`) {
		t.Errorf("the dry run does not say a secret was given:\n%s", out.String())
	}
	asNoSecret(t, out, errOut)
}

func TestAuditStreamCreate_Refusals(t *testing.T) {
	asNoTTY(t)
	s3 := asSettings{Bucket: "b", Region: "eu-central-1", RoleARN: "arn:aws:iam::1:role/r"}
	for _, tc := range []struct {
		name  string
		draft asCreateDraft
		stdin string
		want  string
	}{
		{"no name or kind", asCreateDraft{}, "", "--name and --kind"},
		{"unknown kind", asCreateDraft{Name: "x", Kind: "kafka"}, "", "not one of"},
		{"a setting of another kind", asCreateDraft{Name: "x", Kind: asKindS3, Settings: asSettings{URL: "https://x"}}, "", "--url does not apply"},
		{"s3 missing its settings", asCreateDraft{Name: "x", Kind: asKindS3}, "", "--bucket and --region and --role-arn"},
		{"an unknown site", asCreateDraft{Name: "x", Kind: asKindDatadog, Settings: asSettings{Site: "datadog.example"}}, "", "not one of"},
		{"no secret", asCreateDraft{Name: "x", Kind: asKindDatadog}, "", "--secret-stdin"},
		{"an empty stdin", asCreateDraft{Name: "x", Kind: asKindDatadog, SecretStdin: true}, "  \n", "stdin was empty"},
		{"a short secret", asCreateDraft{Name: "x", Kind: asKindDatadog, SecretStdin: true}, "short", "at least 16"},
		{"a secret for s3", asCreateDraft{Name: "x", Kind: asKindS3, Settings: s3, SecretStdin: true}, asUnitSecret, "takes no secret"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := asFake()
			p, out, errOut := newTestPrinter("json", Mode{})
			err := runAuditStreamCreate(c, p, tc.draft, strings.NewReader(tc.stdin), false)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to name %q", err, tc.want)
			}
			if strings.Contains(err.Error(), asUnitSecret) {
				t.Error("the refusal quoted the secret")
			}
			if c.asCreated != nil {
				t.Errorf("a refusal sent %+v", c.asCreated)
			}
			asNoSecret(t, out, errOut)
		})
	}
}

func TestAuditStreamCreate_AStdinThatFailsIsRefused(t *testing.T) {
	asNoTTY(t)
	d := asCreateDraft{Name: "x", Kind: asKindDatadog, SecretStdin: true}
	p, _, _ := newTestPrinter("json", Mode{})
	if err := runAuditStreamCreate(asFake(), p, d, iotestErrReader{}, false); err == nil || !strings.Contains(err.Error(), "--secret-stdin") {
		t.Errorf("err = %v", err)
	}
}

// iotestErrReader is a stdin that cannot be read.
type iotestErrReader struct{}

func (iotestErrReader) Read([]byte) (int, error) { return 0, errors.New("broken pipe") }

func TestAuditStreamCreate_OnATerminalWhatIsMissingIsAsked(t *testing.T) {
	forms := asForms(t)
	c := asFake()
	p, _, _ := newTestPrinter("json", Mode{})
	// The forms answer nothing: the kind defaults to webhook, and the URL and the secret stay empty,
	// so the secret is refused by its length after three forms (identity, settings, secret).
	err := runAuditStreamCreate(c, p, asCreateDraft{}, strings.NewReader(""), false)
	if err == nil || !strings.Contains(err.Error(), "at least 16") {
		t.Fatalf("err = %v", err)
	}
	if *forms != 3 {
		t.Errorf("opened %d forms, want 3", *forms)
	}
	if c.asCreated != nil {
		t.Error("a refused secret was sent")
	}
	if v := asValidateSecret(false); v("") == nil || v(asUnitSecret) != nil {
		t.Error("the hidden field must require 16 characters")
	}
	if v := asValidateSecret(true); v(" ") != nil || v("short") == nil {
		t.Error("an edit's hidden field must accept blank and refuse a short secret")
	}
}

func TestAuditStreamCreate_AFormErrorAndAControlPlaneErrorStop(t *testing.T) {
	asForms(t)
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return huh.ErrUserAborted }
	p, _, _ := newTestPrinter("json", Mode{})
	d := asCreateDraft{Name: "x", Kind: asKindS3}
	if err := runAuditStreamCreate(asFake(), p, d, strings.NewReader(""), false); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("settings form: err = %v", err)
	}
	d = asCreateDraft{Name: "x", Kind: asKindDatadog}
	if err := runAuditStreamCreate(asFake(), p, d, strings.NewReader(""), false); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("secret form: err = %v", err)
	}
	runHuhForm = prev
	asNoTTY(t)
	c := asFake()
	c.err = errors.New("down")
	d = asCreateDraft{Name: "x", Kind: asKindS3, Settings: asSettings{Bucket: "b", Region: "eu-central-1", RoleARN: "arn:aws:iam::1:role/r"}}
	if err := runAuditStreamCreate(c, p, d, strings.NewReader(""), false); err == nil {
		t.Error("a failed create must fail")
	}
	c = asFake()
	c.asNoRecord = true
	if err := runAuditStreamCreate(c, p, d, strings.NewReader(""), false); err == nil || !strings.Contains(err.Error(), "no record") {
		t.Errorf("an empty answer must fail, got %v", err)
	}
}

// ── update ──────────────────────────────────────────────────────────────────────────────────────

func TestAuditStreamUpdate_ASettingIsWrittenOverTheWholeConfig(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, out, errOut := newTestPrinter("json", Mode{})
	d := asUpdateDraft{Name: "SIEM v2", Settings: asSettings{URL: "https://siem.example.com/v2"}, SecretStdin: true}
	if err := runAuditStreamUpdate(c, p, "SIEM", d, strings.NewReader(asUnitSecret), false); err != nil {
		t.Fatal(err)
	}
	req := c.asUpdated
	if c.asUpdatedID != "d-webhook" || req.Name != "SIEM v2" || req.Secret != asUnitSecret ||
		req.Config == nil || req.Config.URL != "https://siem.example.com/v2" || req.Config.Format != "ndjson" {
		t.Fatalf("sent %s %+v %+v", c.asUpdatedID, req, req.Config)
	}
	asNoSecret(t, out, errOut)
}

func TestAuditStreamUpdate_ANameAloneSendsNoConfigAndKeepsTheSecret(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, _, _ := newTestPrinter("json", Mode{})
	if err := runAuditStreamUpdate(c, p, "Splunk", asUpdateDraft{Name: "HEC"}, strings.NewReader(""), false); err != nil {
		t.Fatal(err)
	}
	if c.asUpdated.Config != nil || c.asUpdated.Secret != "" || c.asUpdated.Name != "HEC" {
		t.Errorf("sent %+v", c.asUpdated)
	}
}

func TestAuditStreamUpdate_Refusals(t *testing.T) {
	asNoTTY(t)
	for _, tc := range []struct {
		name, arg string
		draft     asUpdateDraft
		stdin     string
		want      string
	}{
		{"nothing to change", "SIEM", asUpdateDraft{}, "", "nothing to change"},
		{"a setting of another kind", "Archive", asUpdateDraft{Settings: asSettings{Site: "datadoghq.eu"}}, "", "--site does not apply"},
		{"a bad format", "SIEM", asUpdateDraft{Settings: asSettings{Format: "xml"}}, "", "not one of"},
		{"a secret for s3", "Archive", asUpdateDraft{SecretStdin: true}, asUnitSecret, "takes no secret"},
		{"a short secret", "SIEM", asUpdateDraft{SecretStdin: true}, "short", "at least 16"},
		{"an empty stdin", "SIEM", asUpdateDraft{SecretStdin: true}, "", "stdin was empty"},
		{"no destination", "", asUpdateDraft{Name: "x"}, "", "[destination]"},
		{"an unknown id", "00000000-0000-4000-8000-000000000009", asUpdateDraft{Name: "x"}, "", "no audit-stream destination"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := asFake()
			p, out, errOut := newTestPrinter("json", Mode{})
			err := runAuditStreamUpdate(c, p, tc.arg, tc.draft, strings.NewReader(tc.stdin), false)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to name %q", err, tc.want)
			}
			if c.asUpdated != nil {
				t.Errorf("a refusal sent %+v", c.asUpdated)
			}
			asNoSecret(t, out, errOut)
		})
	}
}

func TestAuditStreamUpdate_ADryRunSendsNothingAndShowsNoSecret(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, out, errOut := newTestPrinter("json", Mode{})
	d := asUpdateDraft{Settings: asSettings{Tags: []string{"env:stage"}}, SecretStdin: true}
	if err := runAuditStreamUpdate(c, p, "Datadog", d, strings.NewReader(asUnitSecret), true); err != nil {
		t.Fatal(err)
	}
	if c.asUpdated != nil {
		t.Error("a dry run sent the edit")
	}
	if !strings.Contains(out.String(), `"secret_given": true`) || !strings.Contains(out.String(), "env:stage") {
		t.Errorf("dry run:\n%s", out.String())
	}
	asNoSecret(t, out, errOut)
}

func TestAuditStreamUpdate_TheFormOpensWithEveryKindsSettings(t *testing.T) {
	for _, name := range []string{"SIEM", "Splunk", "Datadog", "Archive"} {
		t.Run(name, func(t *testing.T) {
			forms := asForms(t)
			c := asFake()
			p, out, _ := newTestPrinter("json", Mode{})
			if err := runAuditStreamUpdate(c, p, name, asUpdateDraft{}, strings.NewReader(""), false); err != nil {
				t.Fatal(err)
			}
			if *forms != 1 {
				t.Errorf("opened %d forms, want 1", *forms)
			}
			if c.asUpdated != nil || !strings.Contains(out.String(), `"action": "unchanged"`) {
				t.Errorf("a form that changed nothing must send nothing and say so:\n%s", out.String())
			}
		})
	}
}

func TestAuditStreamUpdate_TheFormReportsOnlyWhatChanged(t *testing.T) {
	asForms(t)
	runHuhForm = func(...*huh.Group) error { return nil }
	current := asFake().asDestinations[2]
	d, secret, err := asAskUpdate(current)
	if err != nil || secret != "" || d.Name != "" || len(d.Settings.given()) != 0 {
		t.Errorf("an untouched form = %+v, %q, %v; want no change", d, secret, err)
	}
	runHuhForm = func(...*huh.Group) error { return huh.ErrUserAborted }
	if _, _, err := asAskUpdate(current); !errors.Is(err, huh.ErrUserAborted) {
		t.Errorf("err = %v", err)
	}
}

func TestAuditStreamUpdate_FormChangesAreOnlyTheDifferences(t *testing.T) {
	current := asFake().asDestinations[2]
	cfg := current.Config
	cfg.Service = "alethia-v2"
	d := asFormChanges(current, " Datadog ", cfg, "env:prod, team:sec")
	if d.Name != "" || d.Settings.Service != "alethia-v2" || strings.Join(d.Settings.Tags, "|") != "env:prod, team:sec" {
		t.Errorf("changes = %+v", d)
	}
	if got := d.Settings.over(current.Config); got.Site != "datadoghq.eu" || strings.Join(got.Tags, " ") != "env:prod team:sec" {
		t.Errorf("written over = %+v", got)
	}
}

func TestAuditStreamUpdate_AControlPlaneErrorAndNoRecordFail(t *testing.T) {
	asNoTTY(t)
	p, _, _ := newTestPrinter("json", Mode{})
	c := asFake()
	c.asNoRecord = true
	if err := runAuditStreamUpdate(c, p, "SIEM", asUpdateDraft{Name: "x"}, strings.NewReader(""), false); err == nil {
		t.Error("an empty answer must fail")
	}
	failing := &failingUpdateClient{fakeClient: asFake()}
	if err := runAuditStreamUpdate(failing, p, "SIEM", asUpdateDraft{Name: "x"}, strings.NewReader(""), false); err == nil {
		t.Error("a failed edit must fail")
	}
}

// failingUpdateClient lists like the fake and refuses every edit as not found.
type failingUpdateClient struct{ *fakeClient }

func (f *failingUpdateClient) UpdateAuditStreamDestination(string, api.AuditStreamDestinationRequest) (*api.AuditStreamDestination, error) {
	return nil, &api.APIError{StatusCode: http.StatusNotFound, Message: "Destination not found"}
}

// ── revalidate, pause, resume, delete ───────────────────────────────────────────────────────────

func TestAuditStreamOps_EachSendsItsWrite(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	p, out, _ := newTestPrinter("json", Mode{})
	if err := runAuditStreamOp(c, p, "SIEM", asRevalidateOp, false, false); err != nil || c.asRevalidated != "d-webhook" {
		t.Errorf("revalidate: %v, sent %q", err, c.asRevalidated)
	}
	if err := runAuditStreamOp(c, p, "Datadog", asResumeOp, false, false); err != nil || !c.asEnabled["d-datadog"] {
		t.Errorf("resume: %v, sent %v", err, c.asEnabled)
	}
	if err := runAuditStreamOp(c, p, "SIEM", asPauseOp, true, false); err != nil || c.asEnabled["d-webhook"] {
		t.Errorf("pause: %v, sent %v", err, c.asEnabled)
	}
	out.Reset()
	if err := runAuditStreamOp(c, p, "SIEM", asDeleteOp, true, false); err != nil || c.asDeleted != "d-webhook" {
		t.Errorf("delete: %v, sent %q", err, c.asDeleted)
	}
	if !strings.Contains(out.String(), `"action": "deleted"`) {
		t.Errorf("delete result:\n%s", out.String())
	}
}

func TestAuditStreamOps_PauseAndDeleteAskFirst(t *testing.T) {
	asNoTTY(t)
	for _, op := range []asOp{asPauseOp, asDeleteOp} {
		c := asFake()
		p, _, _ := newTestPrinter("json", Mode{})
		err := runAuditStreamOp(c, p, "SIEM", op, false, false)
		if err == nil || !strings.Contains(clierr.From(err).Hint, "--yes") {
			t.Errorf("%s without --yes: err = %v, want the --yes refusal", op.Command, err)
		}
		if c.asEnabled != nil || c.asDeleted != "" {
			t.Errorf("%s sent a write without a confirmation", op.Command)
		}
	}
	// On a terminal, an unanswered confirmation is a no: nothing is sent.
	asForms(t)
	c := asFake()
	p, _, _ := newTestPrinter("json", Mode{})
	if err := runAuditStreamOp(c, p, "SIEM", asDeleteOp, false, false); err != nil || c.asDeleted != "" {
		t.Errorf("a declined delete: err = %v, sent %q", err, c.asDeleted)
	}
}

func TestAuditStreamOps_ADryRunSendsNothing(t *testing.T) {
	asNoTTY(t)
	for _, op := range []asOp{asRevalidateOp, asPauseOp, asResumeOp, asDeleteOp} {
		c := asFake()
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runAuditStreamOp(c, p, "d-webhook-not-a-uuid-SIEM", op, false, true); err == nil {
			t.Errorf("%s: an unknown name must be refused", op.Command)
		}
		if err := runAuditStreamOp(c, p, "SIEM", op, false, true); err != nil {
			t.Fatalf("%s: %v", op.Command, err)
		}
		if c.asRevalidated != "" || c.asEnabled != nil || c.asDeleted != "" {
			t.Errorf("%s: a dry run sent a write", op.Command)
		}
		if !strings.Contains(out.String(), `"dry_run": true`) {
			t.Errorf("%s:\n%s", op.Command, out.String())
		}
	}
}

func TestAuditStreamOps_ARefusalCarriesTheListAsItsNextStep(t *testing.T) {
	asNoTTY(t)
	c := asFake()
	c.err = &api.APIError{StatusCode: http.StatusNotFound, Message: "Destination not found"}
	p, _, _ := newTestPrinter("json", Mode{})
	err := runAuditStreamOp(c, p, "00000000-0000-4000-8000-000000000001", asRevalidateOp, false, false)
	if err == nil || clierr.From(err).Hint != asListCommand {
		t.Errorf("err = %v, want a not-found pointing at %s", err, asListCommand)
	}
}
