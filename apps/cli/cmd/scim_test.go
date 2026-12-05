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
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// The `alethia scim` commands (#8659). What is held here is the CLI's half: each command resolves
// what it was given, refuses what it cannot ask for with the value to pass, sends the request the
// route takes, sends nothing on a dry run, and prints a new credential's token once, on stdout only.
// The route's half is apps/console/tests/api/cli/scim-routes.test.ts.

// The shared confirmation guard learns this family's destructive commands here, so this unit adds
// its rows without editing a list another unit owns.
func init() {
	hygCliConfirmDestructive = append(hygCliConfirmDestructive,
		struct {
			name string
			args []string
		}{"scim_revoke", []string{"scim", "revoke", "ba_scim_credential_k1", "--connection", "ba_scim_connection_c1"}},
		struct {
			name string
			args []string
		}{"scim_disconnect", []string{"scim", "disconnect", "ba_scim_connection_c1"}},
	)
}

// scimNoTTY makes every prompt unavailable for the test, as --no-input does.
func scimNoTTY(t *testing.T) {
	t.Helper()
	prev := noInputMode
	noInputMode = true
	t.Cleanup(func() { noInputMode = prev })
}

// scimForms counts the forms a test opens, answering each with nothing.
func scimForms(t *testing.T) *int {
	t.Helper()
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	n := 0
	runHuhForm = func(...*huh.Group) error { n++; return nil }
	return &n
}

// scimClientFake is a fake holding one connection with one live and one revoked credential.
func scimClientFake() *fakeClient {
	used := "2026-11-30T10:00:00Z"
	return &fakeClient{
		fakeScim: fakeScim{
			scimStatus: &api.ScimStatus{Entitled: true, Available: true, CanManage: true,
				BaseURL: "https://console.example/api/auth/scim/v2", TokenURL: "https://console.example/api/auth/scim/oauth/token"},
			scimConns: []api.ScimConnection{{
				ConnectionID: "ba_scim_connection_c1", Status: "active", CreatedAt: "2026-12-01T00:00:00Z",
				Credentials: []api.ScimCredential{
					{CredentialID: "ba_scim_credential_k2", Status: "active", Live: true, Scopes: []string{"scim.users.read"},
						ExpiresAt: "2027-12-01T00:00:00Z", CreatedAt: "2026-12-01T00:00:00Z", LastUsedAt: &used},
					{CredentialID: "ba_scim_credential_k1", Status: "revoked", Scopes: []string{"scim.users.read"},
						ExpiresAt: "2027-06-01T00:00:00Z", CreatedAt: "2026-06-01T00:00:00Z"},
				},
			}},
		},
	}
}

func TestScimError_SignInPolicyNamesTheConsoleAndLogin(t *testing.T) {
	err := scimError(&api.APIError{StatusCode: http.StatusForbidden, Code: scimSignInPolicyCode, Message: "Two-factor sign-in is required."})
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("not a classified error: %v", err)
	}
	if !strings.Contains(e.Message, "complete sign-in in the console") || !strings.Contains(e.Message, "alethia login") {
		t.Errorf("message = %q, want it to send the person to the console and then `alethia login`", e.Message)
	}
	if e.Hint != "alethia login" {
		t.Errorf("hint = %q, want alethia login", e.Hint)
	}
}

func TestScimError_ThirdCredentialSaysToRevokeOne(t *testing.T) {
	err := scimError(&api.APIError{StatusCode: http.StatusConflict, Message: "A connection can hold at most two live credentials."})
	var e *clierr.Error
	if !errors.As(err, &e) || !strings.Contains(e.Hint, "alethia scim revoke") {
		t.Errorf("a refused third credential should point at `alethia scim revoke`, got %v", err)
	}
}

func TestScimConnect_ScriptedUsesTheDefaultsAndPrintsTheTokenOnceOnStdout(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, out, errOut := newTestPrinter("table", Mode{})
	if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: scimDefaultDays}}, false); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if c.scimCreated == nil || c.scimCreated.ExpiresInDays != 365 || len(c.scimCreated.Scopes) != 4 {
		t.Fatalf("sent %+v, want a year and all four scopes", c.scimCreated)
	}
	if n := strings.Count(out.String(), scimFakeToken); n != 1 {
		t.Errorf("stdout carries the token %d time(s), want exactly once:\n%s", n, out.String())
	}
	if strings.Contains(errOut.String(), scimFakeToken) {
		t.Errorf("the token reached stderr, where diagnostics and logs go:\n%s", errOut.String())
	}
	if !strings.Contains(errOut.String(), "shown once") {
		t.Errorf("no shown-once notice on stderr:\n%s", errOut.String())
	}
	// A bearer connection is given what Okta asks for, in Okta's words, and nothing of OAuth's.
	for _, want := range []string{"SCIM connector base URL", "/api/auth/scim/v2", "Bearer token", "userName"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("stdout lacks %q, which the identity provider is configured with:\n%s", want, out.String())
		}
	}
	if strings.Contains(out.String(), "/api/auth/scim/oauth/token") {
		t.Errorf("a bearer connection was given the OAuth token endpoint:\n%s", out.String())
	}
	if c.scimCreated.Name != "Okta" || c.scimCreated.AuthMode != "bearer" {
		t.Errorf("sent name %q mode %q, want Okta and bearer", c.scimCreated.Name, c.scimCreated.AuthMode)
	}
}

func TestScimConnect_OAuthPrintsEntrasFourValues(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, out, _ := newTestPrinter("table", Mode{})
	d := scimConnectDraft{Name: "Entra ID", Mode: "OAuth", ModeGiven: true, Credential: scimCredentialDraft{Days: scimDefaultDays}}
	if err := runScimConnect(c, p, d, false); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if c.scimCreated == nil || c.scimCreated.AuthMode != "oauth" {
		t.Fatalf("sent %+v, want the canonical mode oauth", c.scimCreated)
	}
	for _, want := range []string{"Tenant URL", "Token endpoint", "/api/auth/scim/oauth/token", "Client identifier", "ba_scim_connection_new", "Client secret"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("stdout lacks %q:\n%s", want, out.String())
		}
	}
	if n := strings.Count(out.String(), scimFakeToken); n != 1 {
		t.Errorf("stdout carries the secret %d time(s), want once", n)
	}
}

func TestScimConnect_ScriptedWithoutANameIsRefusedWithTheFlag(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	err := runScimConnect(c, p, scimConnectDraft{Credential: scimCredentialDraft{Days: scimDefaultDays}}, false)
	var e *clierr.Error
	if !errors.As(err, &e) || e.Code != clierr.CodeInputRequired || !strings.Contains(e.Message, "--name") {
		t.Fatalf("err = %v, want input_required naming --name", err)
	}
	for _, bad := range []scimConnectDraft{
		{Name: "Okta", Mode: "saml", ModeGiven: true, Credential: scimCredentialDraft{Days: 30, DaysGiven: true}},
		{Name: strings.Repeat("x", 81), Credential: scimCredentialDraft{Days: 30, DaysGiven: true}},
	} {
		if err := runScimConnect(c, p, bad, false); err == nil {
			t.Errorf("draft %+v was accepted", bad)
		}
	}
	if c.scimCreated != nil {
		t.Errorf("a refused input reached the control plane: %+v", c.scimCreated)
	}
}

func TestScimConnect_FormAsksForTheNameAndTheMode(t *testing.T) {
	forms := scimForms(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	// Answered with nothing, the name stays empty, which is refused rather than sent.
	err := runScimConnect(c, p, scimConnectDraft{Credential: scimCredentialDraft{Days: 30, DaysGiven: true, Scopes: []string{"scim.users.read"}, ScopesSet: true}}, false)
	if *forms != 1 {
		t.Errorf("forms opened = %d, want 1 (the name and the mode)", *forms)
	}
	if err == nil || c.scimCreated != nil {
		t.Errorf("an empty name was sent: err=%v sent=%+v", err, c.scimCreated)
	}
}

func TestScimConnect_JSONCarriesTheTokenInTheObject(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, out, errOut := newTestPrinter("json", Mode{})
	if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: 30, DaysGiven: true}}, false); err != nil {
		t.Fatalf("connect: %v", err)
	}
	var doc struct {
		Action string                   `json:"action"`
		Object api.ScimIssuedCredential `json:"object"`
	}
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatalf("stdout is not one json document: %v\n%s", err, out.String())
	}
	if doc.Action != "created" || doc.Object.Token != scimFakeToken {
		t.Errorf("result = %+v, want created with the token", doc)
	}
	if errOut.Len() != 0 {
		t.Errorf("json mode wrote to stderr: %q", errOut.String())
	}
}

func TestScimConnect_FormAsksForWhatWasNotGiven(t *testing.T) {
	forms := scimForms(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: scimDefaultDays}}, false); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if *forms != 1 {
		t.Errorf("forms opened = %d, want 1 (the lifetime and the scopes)", *forms)
	}
	// Answered with nothing, the form keeps its starting values: a year, all four scopes.
	if c.scimCreated == nil || c.scimCreated.ExpiresInDays != 365 || len(c.scimCreated.Scopes) != 4 {
		t.Errorf("sent %+v", c.scimCreated)
	}

	*forms = 0
	if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: 90, DaysGiven: true, Scopes: []string{"scim.users.read"}, ScopesSet: true}}, false); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if *forms != 0 {
		t.Errorf("a form opened although every value was given")
	}
}

func TestScimConnect_RefusesOutOfRangeAndUnknownScopes(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	for _, d := range []scimCredentialDraft{
		{Days: 0, DaysGiven: true},
		{Days: 366, DaysGiven: true},
		{Days: 30, DaysGiven: true, Scopes: []string{"scim.admin"}, ScopesSet: true},
	} {
		if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: d}, false); err == nil {
			t.Errorf("draft %+v was accepted", d)
		}
	}
	if c.scimCreated != nil {
		t.Errorf("a refused input reached the control plane: %+v", c.scimCreated)
	}
}

func TestScimConnect_ScopesAreCanonicalAndOnce(t *testing.T) {
	req, err := scimCredentialRequest(scimCredentialDraft{Days: 10, Scopes: []string{"SCIM.Users.Read,scim.groups.read", "scim.users.read"}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(req.Scopes, " ") != "scim.users.read scim.groups.read" {
		t.Errorf("scopes = %v", req.Scopes)
	}
}

func TestScimConnect_DryRunSendsNothing(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, out, _ := newTestPrinter("json", Mode{})
	if err := runScimConnect(c, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: 30, DaysGiven: true}}, true); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if c.scimCreated != nil {
		t.Errorf("a dry run reached the control plane")
	}
	if !strings.Contains(out.String(), `"dry_run": true`) && !strings.Contains(out.String(), `"dry_run":true`) {
		t.Errorf("not reported as a dry run: %s", out.String())
	}
}

func TestScimRotate_ScriptedWithoutAConnectionNamesThePositional(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	err := runScimRotate(c, p, "", scimCredentialDraft{Days: 30}, false)
	if err == nil || !strings.Contains(err.Error(), "[connection]") {
		t.Fatalf("err = %v, want a refusal naming [connection]", err)
	}
	if c.scimIssuedFor != "" {
		t.Errorf("a refused rotate reached the control plane")
	}
}

func TestScimRotate_IssuesForTheNamedConnection(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	p, out, _ := newTestPrinter("json", Mode{})
	if err := runScimRotate(c, p, "ba_scim_connection_c1", scimCredentialDraft{Days: 180, DaysGiven: true}, false); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	if c.scimIssuedFor != "ba_scim_connection_c1" || c.scimIssuedReq.ExpiresInDays != 180 {
		t.Errorf("issued for %q with %+v", c.scimIssuedFor, c.scimIssuedReq)
	}
	if !strings.Contains(out.String(), scimFakeToken) {
		t.Errorf("the new token was not printed: %s", out.String())
	}
}

func TestScimRotate_PicksTheConnectionOnATerminal(t *testing.T) {
	forms := scimForms(t)
	c := scimClientFake()
	p, _, _ := newTestPrinter("json", Mode{})
	if err := runScimRotate(c, p, "", scimCredentialDraft{Days: 30}, false); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	if c.scimIssuedFor != "ba_scim_connection_c1" {
		t.Errorf("issued for %q, want the one connection the picker offered", c.scimIssuedFor)
	}
	if *forms != 2 {
		t.Errorf("forms = %d, want 2 (the connection, then the credential)", *forms)
	}
}

func TestScimRevoke_LooksUpTheConnectionAndOffersOnlyActiveCredentials(t *testing.T) {
	c := scimClientFake()
	ref, err := resolveScimCredential(c, "ba_scim_credential_k2", "")
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if ref.ConnectionID != "ba_scim_connection_c1" {
		t.Errorf("connection = %q", ref.ConnectionID)
	}
	if _, err := resolveScimCredential(c, "ba_scim_credential_k1", ""); err == nil {
		t.Errorf("a revoked credential resolved; only active ones can be revoked")
	}
	// Both named: nothing is fetched.
	c.err = errors.New("no request expected")
	if _, err := resolveScimCredential(c, "ba_scim_credential_k9", "ba_scim_connection_c9"); err != nil {
		t.Errorf("a fully named credential should need no lookup: %v", err)
	}
}

func TestScimRevoke_ScriptedWithoutACredentialNamesThePositional(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	_, err := resolveScimCredential(c, "", "")
	if err == nil || !strings.Contains(err.Error(), "[credential]") {
		t.Fatalf("err = %v, want a refusal naming [credential]", err)
	}
}

func TestScimStatus_RendersTheURLs(t *testing.T) {
	c := scimClientFake()
	var out bytes.Buffer
	if err := runScimStatus(c, &out, "table"); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"/api/auth/scim/v2", "/api/auth/scim/oauth/token"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("status lacks %q:\n%s", want, out.String())
		}
	}
}

func TestScimShow_NamesTheOAuthClientAndNeverAToken(t *testing.T) {
	c := scimClientFake()
	var out bytes.Buffer
	if err := runScimShow(c, &out, "json", "ba_scim_connection_c1"); err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
		t.Fatalf("not json: %v\n%s", err, out.String())
	}
	if doc["oauth_client_id"] != "ba_scim_connection_c1" {
		t.Errorf("oauth_client_id = %v", doc["oauth_client_id"])
	}
	if strings.Contains(out.String(), `"token"`) {
		t.Errorf("show carries a token field:\n%s", out.String())
	}
	if err := runScimShow(c, &out, "json", "ba_scim_connection_zz"); err == nil {
		t.Errorf("an unknown connection was shown")
	}
}

func TestScim_SmallHelpersAnswerEveryArm(t *testing.T) {
	if scimError(nil) != nil {
		t.Error("scimError(nil) is not nil")
	}
	if scimDate("not a date") != "not a date" || scimDate("2026-12-03T10:00:00Z") != "3 Dec 2026" {
		t.Error("scimDate")
	}
	if scimDateOrEmpty("") != "" {
		t.Error("scimDateOrEmpty")
	}
	if scimValidateDays("0") == nil || scimValidateDays("x") == nil || scimValidateDays(" 30 ") != nil {
		t.Error("scimValidateDays")
	}
	if scimRequireScope(nil) == nil || scimRequireScope([]string{"scim.users.read"}) != nil {
		t.Error("scimRequireScope")
	}
	expired := api.ScimCredential{Status: "active", Live: false, ExpiresAt: "2026-01-01T00:00:00Z"}
	if !strings.HasPrefix(scimCredentialSummary(expired), "expired,") {
		t.Errorf("an active credential past its expiry reads %q", scimCredentialSummary(expired))
	}
	rows := scimDetailRows(scimConnectionDetail{ScimConnection: api.ScimConnection{ConnectionID: "c"}}, "table")
	if last := rows[len(rows)-1]; last[0] != "Credentials" {
		t.Errorf("a connection with no credentials ends with %v", last)
	}
	req, err := scimCredentialRequest(scimCredentialDraft{Days: 5, Scopes: []string{" , ", "scim.groups.write"}})
	if err != nil || len(req.Scopes) != 1 {
		t.Errorf("blank scope parts are skipped: %+v %v", req, err)
	}
}

func TestScim_EmptyAnswersAreErrorsNotPanics(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	c.scimStatus = nil
	var out bytes.Buffer
	if err := runScimStatus(c, &out, "table"); err == nil {
		t.Error("a status with no record succeeded")
	}
	p, _, _ := newTestPrinter("json", Mode{})
	empty := &emptyIssuer{fakeClient: scimClientFake()}
	if err := runScimConnect(empty, p, scimConnectDraft{Name: "Okta", ModeGiven: true, Credential: scimCredentialDraft{Days: 30, DaysGiven: true}}, false); err == nil {
		t.Error("a connect that returned no credential succeeded")
	}
	if err := runScimRotate(empty, p, "ba_scim_connection_c1", scimCredentialDraft{Days: 30, DaysGiven: true}, false); err == nil {
		t.Error("a rotate that returned no credential succeeded")
	}
}

func TestScim_ListFailuresStopTheResolvers(t *testing.T) {
	scimNoTTY(t)
	c := scimClientFake()
	c.err = errors.New("down")
	if _, err := scimConnectionChoices(c)(); err == nil {
		t.Error("connection choices hid a failure")
	}
	if _, err := resolveScimCredential(c, "ba_scim_credential_k2", ""); err == nil {
		t.Error("credential lookup hid a failure")
	}
	c.err = nil
	if _, err := resolveScimCredential(c, "ba_scim_credential_k2", "ba_scim_connection_other"); err != nil {
		t.Errorf("a named pair needs no lookup: %v", err)
	}
	ok := scimClientFake()
	ok.scimConns = append(ok.scimConns, api.ScimConnection{ConnectionID: "ba_scim_connection_c2",
		Credentials: []api.ScimCredential{{CredentialID: "ba_scim_credential_z", Status: "active"}}})
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	ref, err := resolveScimCredential(ok, "", "ba_scim_connection_c2")
	if err != nil || ref.ID != "ba_scim_credential_z" {
		t.Errorf("--connection did not narrow the picker: %+v %v", ref, err)
	}
}

func TestScim_PrintIssuedReportsAWriteFailure(t *testing.T) {
	p := &Printer{Out: failingWriter{}, Err: &bytes.Buffer{}, Format: "json"}
	if err := printScimIssued(p, scimFakeIssued("c", api.ScimCredentialRequest{}), ResultCreated, "s", ""); err == nil {
		t.Error("a failed write of the token was swallowed")
	}
}

func TestScim_FormAnswersAreChecked(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	if _, err := askScimCredential(scimCmdConnect, scimCredentialDraft{Days: 0}); err == nil {
		t.Error("a lifetime out of range was accepted from the form")
	}
}

// emptyIssuer is a fake whose issuing calls answer no credential.
type emptyIssuer struct{ *fakeClient }

func (emptyIssuer) CreateScimConnection(api.ScimConnectRequest) (*api.ScimIssuedCredential, error) {
	return nil, nil
}

func (emptyIssuer) IssueScimCredential(string, api.ScimCredentialRequest) (*api.ScimIssuedCredential, error) {
	return nil, nil
}
