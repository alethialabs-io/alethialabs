// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// genKey returns a deterministic-enough ed25519 keypair for tests.
func genKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return pub, priv
}

func sampleReceipt(t *testing.T) Receipt {
	t.Helper()
	rep := evalFixture(t, "pass_keyless_least_priv.json")
	return BuildReceipt(BuildReceiptParams{
		Report:           rep,
		PlanBytes:        []byte("a fake plan file's bytes"),
		TofuVersion:      "1.9.0",
		ProviderVersions: map[string]string{"aws": "5.60.0"},
		Runner:           "runner-test",
		EvaluatedAt:      "2026-06-29T12:00:00Z",
	})
}

func TestPlanSHA256(t *testing.T) {
	if got := PlanSHA256(nil); got != "" {
		t.Errorf("empty plan should hash to empty string, got %q", got)
	}
	a := PlanSHA256([]byte("x"))
	b := PlanSHA256([]byte("x"))
	if a != b {
		t.Errorf("hash not deterministic: %q != %q", a, b)
	}
	if a == PlanSHA256([]byte("y")) {
		t.Error("different inputs must hash differently")
	}
}

func TestSignVerifyRoundTrip(t *testing.T) {
	pub, priv := genKey(t)
	r := sampleReceipt(t)
	signed, err := Sign(r, priv, KeyID(pub))
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	if signed.Algorithm != "ed25519" || signed.Signature == "" {
		t.Fatalf("unexpected signed receipt: %+v", signed)
	}
	if err := signed.Verify(pub); err != nil {
		t.Fatalf("verify of a freshly signed receipt should succeed: %v", err)
	}
}

func TestTamperInReceiptBreaksSignature(t *testing.T) {
	pub, priv := genKey(t)
	signed, err := Sign(sampleReceipt(t), priv, KeyID(pub))
	if err != nil {
		t.Fatal(err)
	}
	// Flip the verdict after signing — the classic "say it passed" tamper.
	signed.Receipt.Verdict = StatusPass
	signed.Receipt.PlanSHA256 = PlanSHA256([]byte("a different plan entirely"))
	if err := signed.Verify(pub); err == nil {
		t.Fatal("verify must fail after the receipt body is altered")
	}
}

func TestTamperInSignatureBreaksVerify(t *testing.T) {
	pub, priv := genKey(t)
	signed, err := Sign(sampleReceipt(t), priv, KeyID(pub))
	if err != nil {
		t.Fatal(err)
	}
	// Corrupt one byte of the signature.
	raw, _ := base64.StdEncoding.DecodeString(signed.Signature)
	raw[0] ^= 0xFF
	signed.Signature = base64.StdEncoding.EncodeToString(raw)
	if err := signed.Verify(pub); err == nil {
		t.Fatal("verify must fail when the signature is corrupted")
	}
}

func TestVerifyWithWrongKeyFails(t *testing.T) {
	_, priv := genKey(t)
	otherPub, _ := genKey(t)
	signed, err := Sign(sampleReceipt(t), priv, "kid")
	if err != nil {
		t.Fatal(err)
	}
	if err := signed.Verify(otherPub); err == nil {
		t.Fatal("verify must fail under a different public key")
	}
}

func TestBuildReceiptRecordsException(t *testing.T) {
	rep := evalFixture(t, "fail_static_key_admin.json")
	ov := &Override{
		Controls: []string{"KEYLESS-001", "LEASTPRIV-001"},
		Reason:   "migration window",
		By:       "secops@acme",
		Expiry:   time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC),
	}
	r := BuildReceipt(BuildReceiptParams{Report: rep, Override: ov, PlanBytes: []byte("p")})
	if r.Exception == nil {
		t.Fatal("an applied override must be recorded as an exception in the receipt")
	}
	if r.Exception.By != "secops@acme" || len(r.Exception.Controls) != 2 || r.Exception.Expiry == "" {
		t.Errorf("exception not recorded faithfully: %+v", r.Exception)
	}
	// The receipt still carries the true (failing) verdict — the exception explains
	// why the apply was allowed, it does not rewrite the verdict to pass.
	if r.Verdict != StatusFail {
		t.Errorf("verdict should remain %q with an exception, got %q", StatusFail, r.Verdict)
	}
}

func TestSigningKeyFromEnv(t *testing.T) {
	_, priv := genKey(t)
	t.Setenv(SigningKeyEnv, base64.StdEncoding.EncodeToString(priv))
	got, keyID, ok, err := SigningKeyFromEnv()
	if err != nil || !ok {
		t.Fatalf("expected a key from env, got ok=%v err=%v", ok, err)
	}
	if keyID == "" || len(got) != ed25519.PrivateKeySize {
		t.Fatalf("bad key load: keyID=%q len=%d", keyID, len(got))
	}
	// Round-trip a signature with the loaded key.
	signed, err := Sign(sampleReceipt(t), got, keyID)
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := priv.Public().(ed25519.PublicKey)
	if err := signed.Verify(pub); err != nil {
		t.Fatalf("env-loaded key should verify: %v", err)
	}
}

func TestSigningKeyFromEnvUnset(t *testing.T) {
	t.Setenv(SigningKeyEnv, "")
	_, _, ok, err := SigningKeyFromEnv()
	if ok || err != nil {
		t.Fatalf("unset key should be ok=false err=nil, got ok=%v err=%v", ok, err)
	}
}

func TestSigningKeyFromEnvInvalid(t *testing.T) {
	t.Setenv(SigningKeyEnv, "not-base64!!!")
	if _, _, _, err := SigningKeyFromEnv(); err == nil {
		t.Fatal("invalid base64 key must error")
	}
}

// TestBuildReceiptRecordsRequestedAndRanEngine is the receipt half of IAC-P0e (#9070): a run whose
// requested engine differs from the one that ran carries both values and the runner's reason,
// and both are covered by the signature like every other field.
func TestBuildReceiptRecordsRequestedAndRanEngine(t *testing.T) {
	pub, priv := genKey(t)
	r := BuildReceipt(BuildReceiptParams{
		Report:               evalFixture(t, "pass_keyless_least_priv.json"),
		PlanBytes:            []byte("plan"),
		TofuVersion:          "1.9.0",
		TofuVersionRequested: "1.11.4",
		TofuVersionReason:    "requested 1.11.4, ran 1.9.0: the baked engine ran",
		EvaluatedAt:          "2026-12-08T00:00:00Z",
	})
	if r.TofuVersion != "1.9.0" || r.TofuVersionRequested != "1.11.4" {
		t.Fatalf("receipt ran/requested = %q/%q, want 1.9.0/1.11.4", r.TofuVersion, r.TofuVersionRequested)
	}
	if r.TofuVersionNote != "requested 1.11.4, ran 1.9.0: the baked engine ran" {
		t.Fatalf("TofuVersionNote = %q, want the runner's reason", r.TofuVersionNote)
	}
	if r.Version != "elench-receipt-1" {
		t.Fatalf("Version = %q, want elench-receipt-1 (an additive field keeps the schema version)", r.Version)
	}

	signed, err := Sign(r, priv, KeyID(pub))
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	// Round-trip through JSON, as the receipt travels to the console and back to a verifier.
	raw, err := json.Marshal(signed)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, want := range []string{`"tofu_version":"1.9.0"`, `"tofu_version_requested":"1.11.4"`, `"tofu_version_note":`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("signed receipt JSON lacks %s: %s", want, raw)
		}
	}
	decode := func(b []byte) *SignedReceipt {
		t.Helper()
		var sr SignedReceipt
		if err := json.Unmarshal(b, &sr); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return &sr
	}
	if err := decode(raw).Verify(pub); err != nil {
		t.Fatalf("verify after round trip: %v", err)
	}
	for name, mutated := range map[string]string{
		"requested rewritten": strings.Replace(string(raw), `"tofu_version_requested":"1.11.4"`, `"tofu_version_requested":"1.9.0"`, 1),
		"requested removed":   strings.Replace(string(raw), `,"tofu_version_requested":"1.11.4"`, ``, 1),
		"note rewritten":      strings.Replace(string(raw), `the baked engine ran`, `the requested engine ran`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			if mutated == string(raw) {
				t.Fatal("mutation did not apply")
			}
			if err := decode([]byte(mutated)).Verify(pub); err == nil {
				t.Fatal("a tampered engine field still verified")
			}
		})
	}
}

// TestBuildReceiptEngineNote pins when the note is written: only when a request was recorded and
// the engine that ran is a different release (or unknown).
func TestBuildReceiptEngineNote(t *testing.T) {
	tests := []struct {
		name, requested, ran, reason, want string
	}{
		{name: "same release", requested: "1.9.0", ran: "1.9.0", reason: "ignored", want: ""},
		{name: "same release with v", requested: "v1.9.0", ran: "1.9.0", want: ""},
		{name: "no request recorded", requested: "", ran: "1.9.0", reason: "x", want: ""},
		{name: "mismatch with reason", requested: "1.11.4", ran: "1.9.0", reason: "because", want: "because"},
		{name: "mismatch without reason", requested: "1.11.4", ran: "1.9.0", want: "requested 1.11.4, ran 1.9.0"},
		{name: "ran unknown", requested: "1.9.0", ran: "", want: "requested 1.9.0, ran unknown"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := BuildReceipt(BuildReceiptParams{TofuVersion: tt.ran, TofuVersionRequested: tt.requested, TofuVersionReason: tt.reason})
			if r.TofuVersionNote != tt.want {
				t.Fatalf("TofuVersionNote = %q, want %q", r.TofuVersionNote, tt.want)
			}
		})
	}
}

// engineGolden is the canonical form of engineReceipt(), written out by hand from the #9069 rule
// rather than produced by canonical.go: the receipt-1 keys in receipt-1 order, then the two engine
// fields sorted bytewise ("..._note" < "..._requested"). It is exactly the message a verifier
// that predates these fields (cli-v0.16.1, which carries them as unknown) reconstructs, so a
// receipt signed by this build verifies there. The console's twin is held to the same bytes in
// apps/console/tests/lib/evidence/receipt-canonical.test.ts.
const engineGolden = `{"version":"elench-receipt-1","plan_sha256":"abc123","tofu_version":"1.9.0",` +
	`"provider_versions":{"a":"1","b":"2"},"catalog_version":"c","provider":"aws","verdict":"pass",` +
	`"report":{"verdict":"pass","catalog_version":"c","provider":"aws","controls":[],` +
	`"summary":{"pass":1,"fail":0,"warn":0,"not_evaluable":0}},"evaluated_at":"2026-12-08T00:00:00Z",` +
	`"tofu_version_note":"requested 1.11.4, ran 1.9.0","tofu_version_requested":"1.11.4"}`

// engineReceipt is a minimal receipt that records a requested engine the runner did not run.
func engineReceipt() Receipt {
	return Receipt{
		Version:              ReceiptVersion,
		PlanSHA256:           "abc123",
		TofuVersion:          "1.9.0",
		TofuVersionRequested: "1.11.4",
		TofuVersionNote:      "requested 1.11.4, ran 1.9.0",
		ProviderVersions:     map[string]string{"b": "2", "a": "1"},
		CatalogVersion:       "c",
		Provider:             "aws",
		Verdict:              StatusPass,
		Report: &Report{
			Verdict: StatusPass, CatalogVersion: "c", Provider: "aws", Controls: []ControlResult{},
			Summary: Summary{Pass: 1},
		},
		EvaluatedAt: "2026-12-08T00:00:00Z",
	}
}

// TestEngineFieldsCanonicalizeAsAnOlderVerifierPlacesThem locks the compatibility claim: the
// engine fields are signed where the canonical rule puts a field the verifier does not model, so
// declaring them in the struct changed nothing an older verifier computes.
func TestEngineFieldsCanonicalizeAsAnOlderVerifierPlacesThem(t *testing.T) {
	got, err := canonicalBytes(engineReceipt())
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != engineGolden {
		t.Fatalf("canonical bytes:\n got %s\nwant %s", got, engineGolden)
	}
	// And a receipt that records no request keeps its receipt-1 bytes: no new key appears.
	r := engineReceipt()
	r.TofuVersionRequested, r.TofuVersionNote = "", ""
	plain, err := canonicalBytes(r)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(plain), "tofu_version_requested") || strings.Contains(string(plain), "tofu_version_note") {
		t.Fatalf("a receipt with no requested engine must omit the new fields: %s", plain)
	}
	if len(r.UnknownFields()) != 0 || len(engineReceipt().UnknownFields()) != 0 {
		t.Fatal("this build models the engine fields; none should be reported as unknown")
	}
}

// resolverGolden is the canonical form of resolverReceipt(), written out by hand from the #9069
// rule rather than produced by canonical.go: the receipt-1 keys in receipt-1 order, then every
// later field sorted bytewise ("..._note" < "..._reason" < "..._requested" < "..._resolved"). It
// is exactly the message a verifier that predates the resolver fields (IAC-P2d) — or all four
// engine fields (cli-v0.16.1) — reconstructs from fields it does not model, so a receipt signed by
// this build verifies there.
const resolverGolden = `{"version":"elench-receipt-1","plan_sha256":"abc123","tofu_version":"1.13.11",` +
	`"provider_versions":{"a":"1","b":"2"},"catalog_version":"c","provider":"aws","verdict":"pass",` +
	`"report":{"verdict":"pass","catalog_version":"c","provider":"aws","controls":[],` +
	`"summary":{"pass":1,"fail":0,"warn":0,"not_evaluable":0}},"evaluated_at":"2026-12-09T00:00:00Z",` +
	`"tofu_version_note":"pinned on this environment — raised from 1.12.13",` +
	`"tofu_version_reason":"pinned on this environment — raised from 1.12.13",` +
	`"tofu_version_requested":"1.12.13","tofu_version_resolved":"1.13.11"}`

// resolverReceipt is a minimal receipt whose engine the ratchet raised: requested 1.12.13 by a
// pin, resolved and ran 1.13.11.
func resolverReceipt() Receipt {
	r := engineReceipt()
	r.TofuVersion = "1.13.11"
	r.TofuVersionRequested = "1.12.13"
	r.TofuVersionResolved = "1.13.11"
	r.TofuVersionReason = "pinned on this environment — raised from 1.12.13"
	r.TofuVersionNote = "pinned on this environment — raised from 1.12.13"
	r.EvaluatedAt = "2026-12-09T00:00:00Z"
	return r
}

// TestResolverFieldsCanonicalizeAsAnOlderVerifierPlacesThem locks the forward-compatibility
// claim for tofu_version_resolved and tofu_version_reason (#9074's rule): they are signed where
// the canonical rule puts a field a verifier does not model, and a receipt that records no
// resolution keeps the bytes it had before them.
func TestResolverFieldsCanonicalizeAsAnOlderVerifierPlacesThem(t *testing.T) {
	got, err := canonicalBytes(resolverReceipt())
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != resolverGolden {
		t.Fatalf("canonical bytes:\n got %s\nwant %s", got, resolverGolden)
	}
	r := resolverReceipt()
	r.TofuVersionResolved, r.TofuVersionReason = "", ""
	plain, err := canonicalBytes(r)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(plain), "tofu_version_resolved") || strings.Contains(string(plain), "tofu_version_reason") {
		t.Fatalf("a receipt with no resolution must omit the new fields: %s", plain)
	}
	if len(resolverReceipt().UnknownFields()) != 0 {
		t.Fatal("this build models the resolver fields; none should be reported as unknown")
	}
}

// TestResolverFieldsVerifyAndTamper: BuildReceipt records the resolution, it survives the JSON
// round trip a receipt travels, and changing, removing or adding either field breaks the
// signature.
func TestResolverFieldsVerifyAndTamper(t *testing.T) {
	pub, priv := genKey(t)
	r := BuildReceipt(BuildReceiptParams{
		Report:               evalFixture(t, "pass_keyless_least_priv.json"),
		PlanBytes:            []byte("plan"),
		TofuVersion:          "1.13.11",
		TofuVersionRequested: "1.12.13",
		TofuVersionResolved:  "1.13.11",
		TofuVersionReason:    "pinned on this environment — raised from 1.12.13",
		EvaluatedAt:          "2026-12-09T00:00:00Z",
	})
	if r.TofuVersionResolved != "1.13.11" || r.TofuVersionReason != "pinned on this environment — raised from 1.12.13" {
		t.Fatalf("receipt resolved/reason = %q/%q", r.TofuVersionResolved, r.TofuVersionReason)
	}
	// After a raise the note carries the raise reason (requested is not what ran).
	if r.TofuVersionNote != r.TofuVersionReason {
		t.Fatalf("TofuVersionNote = %q, want the raise reason", r.TofuVersionNote)
	}
	signed, err := Sign(r, priv, KeyID(pub))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(signed)
	if err != nil {
		t.Fatal(err)
	}
	decode := func(b []byte) *SignedReceipt {
		t.Helper()
		var sr SignedReceipt
		if err := json.Unmarshal(b, &sr); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return &sr
	}
	if err := decode(raw).Verify(pub); err != nil {
		t.Fatalf("verify after round trip: %v", err)
	}
	for name, mutated := range map[string]string{
		"resolved rewritten": strings.Replace(string(raw), `"tofu_version_resolved":"1.13.11"`, `"tofu_version_resolved":"1.12.13"`, 1),
		"resolved removed":   strings.Replace(string(raw), `,"tofu_version_resolved":"1.13.11"`, ``, 1),
		"reason rewritten":   strings.Replace(string(raw), `"tofu_version_reason":"pinned`, `"tofu_version_reason":"defaulted`, 1),
		"reason removed":     strings.Replace(string(raw), `"tofu_version_reason":"pinned on this environment — raised from 1.12.13",`, ``, 1),
	} {
		t.Run(name, func(t *testing.T) {
			if mutated == string(raw) {
				t.Fatal("mutation did not apply")
			}
			if err := decode([]byte(mutated)).Verify(pub); err == nil {
				t.Fatal("a tampered resolver field still verified")
			}
		})
	}
	t.Run("added to a receipt signed without it", func(t *testing.T) {
		r2 := r
		r2.TofuVersionResolved, r2.TofuVersionReason = "", ""
		s2, err := Sign(r2, priv, KeyID(pub))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(s2)
		added := strings.Replace(string(b), `"tofu_version_requested":"1.12.13"`, `"tofu_version_requested":"1.12.13","tofu_version_resolved":"1.12.13"`, 1)
		if added == string(b) {
			t.Fatal("mutation did not apply")
		}
		if err := decode([]byte(added)).Verify(pub); err == nil {
			t.Fatal("a resolver field added after signing still verified")
		}
	})
}
