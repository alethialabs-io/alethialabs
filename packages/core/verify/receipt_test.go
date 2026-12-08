// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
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

// TestBuildReceiptRecordsRequestedAndRanEngine is the receipt half of #9053: a run whose
// requested engine differs from the one that ran carries both values and the runner's reason,
// and they are covered by the signature like every other field.
func TestBuildReceiptRecordsRequestedAndRanEngine(t *testing.T) {
	pub, priv := genKey(t)
	rep := evalFixture(t, "pass_keyless_least_priv.json")
	r := BuildReceipt(BuildReceiptParams{
		Report:               rep,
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
	if r.Version != ReceiptVersion {
		t.Fatalf("Version = %q, want %q (additive fields keep the schema version)", r.Version, ReceiptVersion)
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
	var back SignedReceipt
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if err := back.Verify(pub); err != nil {
		t.Fatalf("verify after round trip: %v", err)
	}
	back.Receipt.TofuVersionRequested = "1.9.0"
	if err := back.Verify(pub); err == nil {
		t.Fatal("rewriting the requested engine did not break the signature")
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

// TestReceiptWithoutEngineRequestKeepsItsBytes is the backwards-compatibility lock: a receipt
// that records no requested engine (every receipt signed before #9053) canonicalizes to exactly
// the bytes it did before, so its signature still verifies. It checks a REAL signed receipt
// committed under demos/proofs when the monorepo is present, plus the field-omission rule.
func TestReceiptWithoutEngineRequestKeepsItsBytes(t *testing.T) {
	r := sampleReceipt(t)
	b, err := canonicalBytes(r)
	if err != nil {
		t.Fatalf("canonicalize: %v", err)
	}
	if strings.Contains(string(b), "tofu_version_requested") || strings.Contains(string(b), "tofu_version_note") {
		t.Fatalf("a receipt with no requested engine must omit the new fields: %s", b)
	}

	proof := filepath.Join("..", "..", "..", "demos", "proofs", "aws", "20260825T220300Z", "receipt.json")
	data, err := os.ReadFile(proof)
	if err != nil {
		t.Skipf("no monorepo proof receipt at %s: %v", proof, err)
	}
	var sr SignedReceipt
	if err := json.Unmarshal(data, &sr); err != nil {
		t.Fatalf("decode %s: %v", proof, err)
	}
	if err := sr.VerifySelf(); err != nil {
		t.Fatalf("a receipt signed before #9053 no longer verifies: %v", err)
	}
}
