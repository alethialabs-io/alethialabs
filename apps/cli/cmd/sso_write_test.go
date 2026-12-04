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

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// `sso create|update|delete` (#8317). The properties these hold beyond "it calls the route": a
// secret goes in and never comes back out — not in a dry run, not in any output format; a scripted
// caller is told exactly which flags its protocol still needs; and an update sends only what
// changed, so an omitted secret keeps the stored one.

// ssoTestPrinter is a printer writing everything to one buffer, in format.
func ssoTestPrinter(format string) (*Printer, *bytes.Buffer) {
	var out bytes.Buffer
	return &Printer{Out: &out, Err: &out, Format: format}, &out
}

// ssoOIDCDraft is a complete OIDC registration.
func ssoOIDCDraft() ssoDraft {
	return ssoDraft{
		ProviderID: "okta", Type: "oidc", Domain: "example.com", Issuer: "https://example.okta.com",
		ClientID: "0oa1", ClientSecret: "s3cret-value",
	}
}

// ssoTokens renders fields as the tokens a refusal names.
func ssoTokens(fields []orgField) []string {
	out := make([]string, len(fields))
	for i, f := range fields {
		out[i] = orgFieldToken(f)
	}
	return out
}

func TestSsoDraftMissing_NamesEachProtocolsOwnFields(t *testing.T) {
	cases := []struct {
		name  string
		draft ssoDraft
		want  []string
	}{
		{"nothing", ssoDraft{}, []string{"[provider_id]", "--type", "--domain"}},
		{"OIDC without its issuer", ssoDraft{ProviderID: "a", Type: "oidc", Domain: "d", ClientID: "c", ClientSecret: "s"},
			[]string{"--issuer"}},
		{"complete OIDC", ssoOIDCDraft(), nil},
		{"OIDC without its secret", ssoDraft{ProviderID: "a", Type: "oidc", Domain: "d", Issuer: "i", ClientID: "c"},
			[]string{"--client-secret"}},
		// #8363: SAML takes no issuer, and needs its IdP's own entity id.
		{"SAML without its settings", ssoDraft{ProviderID: "a", Type: "saml", Domain: "d"},
			[]string{"--idp-entity-id", "--entry-point", "--cert-file"}},
		{"complete SAML", ssoDraft{ProviderID: "a", Type: "SAML", Domain: "d",
			EntryPoint: "https://idp/sso", Cert: "PEM", IdpEntityID: "urn:idp"}, nil},
		{"SAML from its metadata URL", ssoDraft{ProviderID: "a", Type: "saml", Domain: "d", IdpMetadataURL: "https://idp/md"}, nil},
		{"SAML from its metadata file", ssoDraft{ProviderID: "a", Type: "saml", Domain: "d", IdpMetadataXML: "<x/>"}, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ssoTokens(tc.draft.missing())
			if strings.Join(got, " ") != strings.Join(tc.want, " ") {
				t.Errorf("missing = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestResolveSsoDraft_ScriptedRefusalNamesTheMissingFlagsAndAnExample(t *testing.T) {
	withNoInput(t, true)
	_, err := resolveSsoDraft(ssoDraft{ProviderID: "okta", Type: "saml", Domain: "example.com", IdpEntityID: "urn:idp"})
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired {
		t.Fatalf("err = %v, want an input-required refusal", err)
	}
	if !strings.Contains(err.Error(), "--entry-point and --cert-file") {
		t.Errorf("the refusal should name the two SAML flags still missing: %q", err.Error())
	}
	if strings.Contains(err.Error(), "--client-id") {
		t.Errorf("the refusal named an OIDC flag for a SAML provider: %q", err.Error())
	}
	if !strings.HasPrefix(ce.Hint, "alethia sso create") {
		t.Errorf("hint = %q, want a complete command line", ce.Hint)
	}
}

func TestResolveSsoDraft_RefusesAnIssuerOnSAML(t *testing.T) {
	withNoInput(t, true)
	_, err := resolveSsoDraft(ssoDraft{ProviderID: "okta", Type: "SAML", Domain: "example.com", Issuer: "https://okta"})
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInvalidUsage {
		t.Fatalf("err = %v, want an invalid-usage refusal", err)
	}
	for _, want := range []string{"--issuer is not used for SAML", "--idp-entity-id", "--idp-metadata-url"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal should say %q: %q", want, err.Error())
		}
	}
}

func TestResolveSsoDraft_RefusesAnUnknownProtocolAndCanonicalisesAKnownOne(t *testing.T) {
	withNoInput(t, true)
	if _, err := resolveSsoDraft(ssoDraft{Type: "ldap"}); err == nil || !strings.Contains(err.Error(), "ldap") {
		t.Errorf("an unknown protocol: err = %v", err)
	}
	draft := ssoOIDCDraft()
	draft.Type = " OIDC "
	got, err := resolveSsoDraft(draft)
	if err != nil || got.Type != "oidc" {
		t.Errorf("got %q, %v; want oidc", got.Type, err)
	}
}

func TestResolveSsoDraft_AsksTwiceOnATerminal(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	forms := 0
	runHuhForm = func(groups ...*huh.Group) error { forms++; return nil }
	// The protocol is known, so only the second form (its settings) has anything to ask.
	if _, err := resolveSsoDraft(ssoDraft{ProviderID: "okta", Type: "oidc", Domain: "d"}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if forms != 1 {
		t.Errorf("asked %d forms, want only the settings form", forms)
	}
	forms = 0
	if _, err := resolveSsoDraft(ssoDraft{}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if forms != 2 {
		t.Errorf("asked %d forms, want the identity form then the settings form", forms)
	}
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, err := resolveSsoDraft(ssoDraft{}); !errors.Is(err, errBoom) {
		t.Errorf("a failed form: err = %v, want it passed through", err)
	}
	runHuhForm = func(...*huh.Group) error { forms++; return nil }
	if _, err := resolveSsoDraft(ssoDraft{ProviderID: "a", Domain: "d", Type: "saml"}); err != nil {
		t.Fatalf("SAML settings: %v", err)
	}
	// SAML from its metadata has nothing left to ask.
	forms = 0
	if _, err := resolveSsoDraft(ssoDraft{ProviderID: "a", Domain: "d", Type: "saml", IdpMetadataURL: "https://idp/md"}); err != nil {
		t.Fatalf("SAML from metadata: %v", err)
	}
	if forms != 0 {
		t.Errorf("asked %d forms for a SAML provider whose metadata fills its settings", forms)
	}
}

func TestReadSsoSecret(t *testing.T) {
	got, err := readSsoSecret("from-flag", false, strings.NewReader("ignored"), "alethia sso create")
	if err != nil || got != "from-flag" {
		t.Errorf("flag: got %q, %v", got, err)
	}
	got, err = readSsoSecret("", true, strings.NewReader("  piped\n"), "alethia sso create")
	if err != nil || got != "piped" {
		t.Errorf("stdin: got %q, %v", got, err)
	}
	if _, err = readSsoSecret("x", true, strings.NewReader("y"), "alethia sso create"); err == nil ||
		!strings.Contains(err.Error(), "pass one of them") {
		t.Errorf("both: err = %v", err)
	}
	_, err = readSsoSecret("", true, strings.NewReader(" "), "alethia sso update")
	var ce *clierr.Error
	if !errors.As(err, &ce) || !strings.Contains(ce.Hint, "alethia sso update --client-secret-stdin") {
		t.Errorf("empty stdin: err = %v, want a hint naming this command", err)
	}
}

func TestReadCertFile(t *testing.T) {
	if got, err := readCertFile(" "); err != nil || got != "" {
		t.Errorf("no path: got %q, %v", got, err)
	}
	dir := t.TempDir()
	good := filepath.Join(dir, "idp.pem")
	if err := os.WriteFile(good, []byte("-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := readCertFile(good); err != nil || !strings.HasSuffix(got, "-----END CERTIFICATE-----") {
		t.Errorf("good: got %q, %v", got, err)
	}
	empty := filepath.Join(dir, "empty.pem")
	if err := os.WriteFile(empty, []byte("\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readCertFile(empty); err == nil || !strings.Contains(err.Error(), "is empty") {
		t.Errorf("empty: err = %v", err)
	}
	if _, err := readCertFile(filepath.Join(dir, "absent.pem")); err == nil {
		t.Error("absent: want an error")
	}
}

func TestRunSsoCreate_DryRunNeverCarriesTheSecret(t *testing.T) {
	for _, format := range []string{ui.FormatTable, ui.FormatJSON} {
		p, out := ssoTestPrinter(format)
		draft := ssoOIDCDraft()
		draft.Cert = "PEM-BODY"
		if err := runSsoCreate(nil, p, draft, true); err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		if strings.Contains(out.String(), "s3cret-value") || strings.Contains(out.String(), "PEM-BODY") {
			t.Errorf("%s: the dry run printed a secret:\n%s", format, out.String())
		}
		if format == ui.FormatJSON {
			var result MutationResult
			if err := json.Unmarshal(out.Bytes(), &result); err != nil {
				t.Fatalf("json: %v\n%s", err, out.String())
			}
			if !result.DryRun || result.Kind != govKindSsoProvider || !strings.Contains(out.String(), `"has_client_secret": true`) {
				t.Errorf("json dry run = %s", out.String())
			}
		}
	}
}

func TestRunSsoCreate_SendsTheDraftAndPrintsTheRecordButNotTheSecret(t *testing.T) {
	f := &fakeClient{}
	p, out := ssoTestPrinter(ui.FormatJSON)
	if err := runSsoCreate(f, p, ssoOIDCDraft(), false); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := api.SsoProviderSpec{
		Type: "oidc", ProviderID: "okta", Domain: "example.com", Issuer: "https://example.okta.com",
		ClientID: "0oa1", ClientSecret: "s3cret-value",
	}
	if f.createdSsoSpec != want {
		t.Errorf("sent %+v, want %+v", f.createdSsoSpec, want)
	}
	if !strings.Contains(out.String(), "_alethia-sso-okta") || !strings.Contains(out.String(), "tok-1") {
		t.Errorf("the record to publish is missing:\n%s", out.String())
	}
	if strings.Contains(out.String(), "s3cret-value") {
		t.Errorf("the result printed the client secret:\n%s", out.String())
	}

	table, tableOut := ssoTestPrinter(ui.FormatTable)
	if err := runSsoCreate(f, table, ssoOIDCDraft(), false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(tableOut.String(), "Publish a DNS TXT record named _alethia-sso-okta") {
		t.Errorf("the sentence should say what to publish:\n%s", tableOut.String())
	}
}

// ssoNoRecordClient answers a create with nothing.
type ssoNoRecordClient struct{}

func (ssoNoRecordClient) CreateSsoProvider(api.SsoProviderSpec) (*api.SsoProvider, *api.SsoDomainVerification, error) {
	return nil, nil, nil
}

func TestRunSsoCreate_RefusalAndEmptyAnswer(t *testing.T) {
	p, _ := ssoTestPrinter(ui.FormatTable)
	if err := runSsoCreate(&fakeClient{err: errBoom}, p, ssoOIDCDraft(), false); !errors.Is(err, errBoom) {
		t.Errorf("refusal: err = %v, want it passed through", err)
	}
	if err := runSsoCreate(ssoNoRecordClient{}, p, ssoOIDCDraft(), false); err == nil ||
		!strings.Contains(err.Error(), "no record") {
		t.Errorf("empty answer: err = %v", err)
	}
}

func TestRunSsoUpdate_SendsOnlyTheChange(t *testing.T) {
	f := &fakeClient{}
	p, out := ssoTestPrinter(ui.FormatTable)
	change := api.SsoProviderChange{Cert: "NEW-PEM"}
	if err := runSsoUpdate(f, p, orgRef{ID: "s1"}, change, false); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if f.updatedSsoID != "s1" || f.updatedSsoChange != change {
		t.Errorf("sent %q %+v", f.updatedSsoID, f.updatedSsoChange)
	}
	if f.ssoGetID != "" {
		t.Error("a change passed as flags fetched the provider to prompt from")
	}
	if !strings.Contains(out.String(), "Updated SSO provider acme.com (s1)") {
		t.Errorf("sentence = %q", out.String())
	}

	moved, movedOut := ssoTestPrinter(ui.FormatTable)
	if err := runSsoUpdate(f, moved, orgRef{ID: "s1"}, api.SsoProviderChange{Domain: "example.io"}, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(movedOut.String(), "not verified") {
		t.Errorf("a moved domain should say it needs verifying again: %q", movedOut.String())
	}
}

func TestRunSsoUpdate_DryRunReportsTheChangeWithoutSecrets(t *testing.T) {
	f := &fakeClient{}
	p, out := ssoTestPrinter(ui.FormatJSON)
	change := api.SsoProviderChange{ClientSecret: "rotated-secret", Issuer: "https://new"}
	if err := runSsoUpdate(f, p, orgRef{ID: "s1"}, change, true); err != nil {
		t.Fatal(err)
	}
	if f.updatedSsoID != "" {
		t.Error("a dry run sent the change")
	}
	if strings.Contains(out.String(), "rotated-secret") || !strings.Contains(out.String(), `"has_client_secret": true`) {
		t.Errorf("dry run = %s", out.String())
	}
}

func TestRunSsoUpdate_NothingToChangeWithNoFormNamesTheFlags(t *testing.T) {
	withNoInput(t, true)
	f := &fakeClient{}
	p, _ := ssoTestPrinter(ui.FormatTable)
	err := runSsoUpdate(f, p, orgRef{ID: "s1"}, api.SsoProviderChange{}, false)
	if err == nil || !strings.Contains(err.Error(), "--new-domain") || !strings.Contains(err.Error(), "--issuer") {
		t.Errorf("err = %v, want a refusal naming --new-domain and --issuer", err)
	}
	if f.updatedSsoID != "" {
		t.Error("a change was sent although nothing was named")
	}
}

func TestRunSsoUpdate_FormStartsFromTheCurrentProvider(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return nil }
	f := &fakeClient{ssoProv: &api.SsoProvider{ID: "s1", ProviderType: "saml", Domain: "acme.com", Issuer: "https://sp"}}
	p, _ := ssoTestPrinter(ui.FormatTable)
	// The stubbed form changes nothing, so nothing is sent.
	err := runSsoUpdate(f, p, orgRef{ID: "s1"}, api.SsoProviderChange{}, false)
	if err == nil || !strings.Contains(err.Error(), "nothing was changed") {
		t.Errorf("err = %v", err)
	}
	if f.ssoGetID != "s1" || f.updatedSsoID != "" {
		t.Errorf("fetched %q, sent %q", f.ssoGetID, f.updatedSsoID)
	}

	runHuhForm = func(...*huh.Group) error { return errBoom }
	if err := runSsoUpdate(f, p, orgRef{ID: "s1"}, api.SsoProviderChange{}, false); !errors.Is(err, errBoom) {
		t.Errorf("a failed form: err = %v", err)
	}
	f.ssoProv.ProviderType = "oidc"
	if err := runSsoUpdate(f, p, orgRef{ID: "s1"}, api.SsoProviderChange{}, false); !errors.Is(err, errBoom) {
		t.Errorf("a failed OIDC form: err = %v", err)
	}
	if err := runSsoUpdate(&fakeClient{err: errBoom}, p, orgRef{ID: "s1"}, api.SsoProviderChange{}, false); !errors.Is(err, errBoom) {
		t.Errorf("a failed read: err = %v", err)
	}
}

func TestRunSsoUpdate_Refusal(t *testing.T) {
	p, _ := ssoTestPrinter(ui.FormatTable)
	err := runSsoUpdate(&fakeClient{err: errBoom}, p, orgRef{ID: "s1"}, api.SsoProviderChange{Domain: "x.io"}, false)
	if !errors.Is(err, errBoom) {
		t.Errorf("err = %v, want it passed through", err)
	}
}

func TestRunSsoDelete(t *testing.T) {
	f := &fakeClient{}
	p, out := ssoTestPrinter(ui.FormatTable)
	if err := runSsoDelete(f, p, orgRef{ID: "s1", Name: "acme.com"}); err != nil {
		t.Fatal(err)
	}
	if f.deletedSso != "s1" || !strings.Contains(out.String(), "Removed SSO provider acme.com") {
		t.Errorf("deleted %q; printed %q", f.deletedSso, out.String())
	}
	if err := runSsoDelete(&fakeClient{err: errBoom}, p, orgRef{ID: "s1"}); !errors.Is(err, errBoom) {
		t.Errorf("err = %v", err)
	}
}

func TestSsoProviderDomain_IsWhatAPersonTypesToConfirm(t *testing.T) {
	ref := orgRef{ID: "s1"}
	if got := ssoProviderDomain(&fakeClient{}, &ref); got != "acme.com" || ref.Name != "acme.com" {
		t.Errorf("got %q, ref %+v", got, ref)
	}
	unreadable := orgRef{ID: "s1"}
	if got := ssoProviderDomain(&fakeClient{err: errBoom}, &unreadable); got != "s1" || unreadable.Name != "" {
		t.Errorf("an unreadable provider is confirmed by its id: got %q, ref %+v", got, unreadable)
	}
}

func TestSsoChangeEmpty(t *testing.T) {
	if !ssoChangeEmpty(api.SsoProviderChange{}) || ssoChangeEmpty(api.SsoProviderChange{MappingName: "cn"}) {
		t.Error("ssoChangeEmpty misreads a change")
	}
}

// ssoTestCert writes a certificate file and returns its path and its body.
func ssoTestCert(t *testing.T) (string, string) {
	t.Helper()
	body := "-----BEGIN CERTIFICATE-----\nMIICsecretbody\n-----END CERTIFICATE-----"
	path := filepath.Join(t.TempDir(), "idp.pem")
	if err := os.WriteFile(path, []byte(body+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, body
}

func TestSsoCreateCmd_ScriptedDryRunReadsTheCertificateAndSendsNothing(t *testing.T) {
	certPath, certBody := ssoTestCert(t)
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	// --dry-run is registered by the command registry, which Execute applies in the real binary.
	applyCommandMeta()
	code, out := run("sso", "create", "adfs", "--type", "saml", "--domain", "example.com",
		"--idp-entity-id", "http://adfs.example.com/adfs/services/trust", "--entry-point", "https://adfs.example.com/adfs/ls",
		"--cert-file", certPath, "--dry-run", "--no-input", "-o", "json")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("a dry run sent %v", muts)
	}
	if strings.Contains(out, "MIICsecretbody") || strings.Contains(out, certBody) {
		t.Errorf("the dry run printed the certificate:\n%s", out)
	}
	if !strings.Contains(out, `"has_cert": true`) || !strings.Contains(out, `"type": "saml"`) {
		t.Errorf("dry run = %s", out)
	}
}

func TestSsoUpdateCmd_ScriptedSendsTheCertificateFromTheFile(t *testing.T) {
	certPath, certBody := ssoTestCert(t)
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("sso", "update", orgFormSsoID, "--cert-file", certPath, "--no-input")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	body := s.body(http.MethodPatch, "/api/cli/sso/"+orgFormSsoID)
	var sent map[string]string
	if err := json.Unmarshal([]byte(body), &sent); err != nil {
		t.Fatalf("PATCH body %q: %v", body, err)
	}
	if len(sent) != 1 || sent["cert"] != certBody {
		t.Errorf("sent %+v, want only the certificate", sent)
	}
	if strings.Contains(out, "MIICsecretbody") {
		t.Errorf("the result printed the certificate:\n%s", out)
	}
}

func TestSsoCreateCmd_RefusesAMissingCertificateFileBeforeAnything(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("sso", "create", "adfs", "--type", "saml", "--cert-file", filepath.Join(t.TempDir(), "absent.pem"), "--no-input")
	if code == 0 || !strings.Contains(out, "--cert-file") {
		t.Errorf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("sent %v", muts)
	}
}

// ssoFailingReader fails every read.
type ssoFailingReader struct{}

func (ssoFailingReader) Read([]byte) (int, error) { return 0, errBoom }

func TestReadSsoSecret_AFailedStdinReadIsAnInputError(t *testing.T) {
	if _, err := readSsoSecret("", true, ssoFailingReader{}, "alethia sso create"); err == nil ||
		!strings.Contains(err.Error(), "--client-secret-stdin") {
		t.Errorf("err = %v", err)
	}
}

func TestSsoCreateCmd_ScriptedSendsTheRegistration(t *testing.T) {
	certPath, _ := ssoTestCert(t)
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	// The fake answers the POST with no record, so the command reaches the route and reports it.
	code, out := run("sso", "create", "adfs", "--type", "saml", "--domain", "example.com",
		"--idp-entity-id", "http://adfs.example.com/adfs/services/trust", "--entry-point", "https://adfs.example.com/adfs/ls",
		"--cert-file", certPath, "--no-input")
	if !s.saw(http.MethodPost, "/api/cli/sso") {
		t.Fatalf("the registration was not sent (exit %d): %s", code, out)
	}
	if code == 0 || !strings.Contains(out, "no record") {
		t.Errorf("exit %d: %s", code, out)
	}
}

func TestSsoDeleteCmd_ScriptedDryRunRemovesNothing(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	applyCommandMeta()
	code, out := run("sso", "delete", orgFormSsoID, "--dry-run", "--no-input")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("a dry run sent %v", muts)
	}
}

func TestSsoUpdateCmd_RefusesAMissingCertificateFile(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("sso", "update", orgFormSsoID, "--cert-file", filepath.Join(t.TempDir(), "absent.pem"), "--no-input")
	if code == 0 || !strings.Contains(out, "--cert-file") {
		t.Errorf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("sent %v", muts)
	}
}

// ssoTestMetadata writes an IdP metadata file and returns its path and its body.
func ssoTestMetadata(t *testing.T) (string, string) {
	t.Helper()
	body := `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="urn:idp"/>`
	path := filepath.Join(t.TempDir(), "idp-metadata.xml")
	if err := os.WriteFile(path, []byte(body+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, body
}

func TestSsoCreateCmd_ScriptedSendsTheIdpMetadataFile(t *testing.T) {
	path, body := ssoTestMetadata(t)
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	run("sso", "create", "okta", "--type", "saml", "--domain", "example.com", "--idp-metadata-file", path, "--no-input")
	sent := s.body(http.MethodPost, "/api/cli/sso")
	var got map[string]string
	if err := json.Unmarshal([]byte(sent), &got); err != nil {
		t.Fatalf("POST body %q: %v", sent, err)
	}
	if got["idp_metadata_xml"] != body || got["issuer"] != "" {
		t.Errorf("sent %+v, want the metadata document and no issuer", got)
	}
}

func TestSsoCreateCmd_RefusesTwoMetadataSourcesAndAnUnreadableFile(t *testing.T) {
	path, _ := ssoTestMetadata(t)
	for _, args := range [][]string{
		{"--idp-metadata-url", "https://idp/md", "--idp-metadata-file", path},
		{"--idp-metadata-file", filepath.Join(t.TempDir(), "absent.xml")},
	} {
		s, run := orgFormEnv(t, orgFormDefaultPayloads())
		code, out := run(append([]string{"sso", "create", "okta", "--type", "saml", "--domain", "example.com", "--no-input"}, args...)...)
		if code == 0 || !strings.Contains(out, "--idp-metadata-") {
			t.Errorf("%v: exit %d: %s", args, code, out)
		}
		if muts := s.mutations(); len(muts) > 0 {
			t.Errorf("%v: sent %v", args, muts)
		}
	}
}

func TestSsoUpdateCmd_ScriptedSendsTheIdpMetadataURL(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("sso", "update", orgFormSsoID, "--idp-metadata-url", "https://idp/md", "--no-input")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	var sent map[string]string
	if err := json.Unmarshal([]byte(s.body(http.MethodPatch, "/api/cli/sso/"+orgFormSsoID)), &sent); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || sent["idp_metadata_url"] != "https://idp/md" {
		t.Errorf("sent %+v, want only the metadata URL", sent)
	}
}

func TestSsoFieldRows_ShowAlethiasAndTheIdpsDetailsForSAML(t *testing.T) {
	p := &api.SsoProvider{
		ID: "s1", ProviderType: "saml", Domain: "acme.com", Issuer: "https://a/md?providerId=okta", Enabled: true,
		Sp: api.SsoProviderSP{EntityID: "https://a/md?providerId=okta", AcsURL: "https://a/acs/okta", MetadataURL: "https://a/md?providerId=okta"},
		Idp: api.SsoProviderIdP{EntityID: "urn:okta", SsoURL: "https://okta/sso",
			Certificate: &api.SsoCertificate{Subject: "CN=okta", Sha256: "AA", NotAfter: "2036-12-03T00:00:00.000Z"}},
	}
	got := map[string]string{}
	for _, r := range ssoFieldRows(p, "table") {
		got[r[0]] = r[1]
	}
	want := map[string]string{
		"ACS URL": "https://a/acs/okta", "SP entity ID": "https://a/md?providerId=okta", "SP metadata URL": "https://a/md?providerId=okta",
		"IdP entity ID": "urn:okta", "IdP single sign-on URL": "https://okta/sso", "IdP signing certificate": "CN=okta, valid until 3 Dec 2036",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
	if _, ok := got["Issuer"]; ok {
		t.Error("a SAML provider's card shows an Issuer row; its issuer is the SP entity ID, shown as such")
	}
	if _, ok := got["Redirect URI"]; ok {
		t.Error("a SAML provider's card shows an OIDC row")
	}
	p.Idp.Certificate.Expired = true
	p.Idp.Certificate.NotAfter = "not a date"
	if rows := ssoIdpRows(*p); rows[2][1] != "CN=okta, expired not a date" {
		t.Errorf("an expired certificate with an unreadable date: %v", rows[2])
	}
}

func TestSsoDetailLines_AlignsTheValues(t *testing.T) {
	got := ssoDetailLines([][]string{{"ACS URL", "a"}, {"SP metadata URL", "b"}})
	if got != "  ACS URL          a\n  SP metadata URL  b" {
		t.Errorf("got %q", got)
	}
}
