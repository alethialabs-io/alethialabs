// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// forwardMessage is what a NEWER signer signs (#9069): a receipt-1 receipt plus fields added after
// receipt-1 — the two top-level engine fields, which this build now models (#9070) and which
// cli-v0.16.1 verified as unknown, and unknown keys inside the report, a control and a finding.
// That one fixture verifies under both builds is the proof that modelling a field moves nothing. It is written out by hand rather than produced by
// canonical.go, so the test checks the rule instead of agreeing with itself: receipt-1 keys in
// their receipt-1 order, then every other key sorted; unknown values with sorted keys; strings
// with encoding/json's HTML-safe escaping.
const forwardMessage = `{"version":"elench-receipt-1","plan_sha256":"6d1f00c0ffee","tofu_version":"1.8.0",` +
	`"catalog_version":"elench-controls-0.4.0","provider":"aws","verdict":"fail",` +
	`"report":{"verdict":"fail","catalog_version":"elench-controls-0.4.0","provider":"aws",` +
	`"controls":[{"id":"AWS-IAM-001","title":"No wildcard admin","severity":"high","status":"fail",` +
	`"provider":"aws","findings":[{"address":"aws_iam_policy.admin","message":"Action \u003c*\u003e \u0026 Resource *",` +
	`"finding_note":"seen in module.iam"}],"control_extra":{"a":1,"b":[true,null,"x\u003cy"]}}],` +
	`"summary":{"pass":0,"fail":1,"warn":0,"not_evaluable":0},"engine":"tofu"},` +
	`"runner":"runner-7","evaluated_at":"2026-12-08T10:00:00Z",` +
	`"tofu_version_note":"requested 1.9.0, ran 1.8.0","tofu_version_requested":"1.9.0"}`

// forwardFixture is the signed envelope, shared with the console's vitest suite
// (apps/console/tests/lib/evidence/receipt-canonical.test.ts) so both verifiers are held to the
// same bytes. Regenerate with UPDATE_FORWARD_RECEIPT=1.
const forwardFixture = "testdata/forward_receipt.json"

// forwardKey is a fixed test key, so the fixture (ed25519 is deterministic) is reproducible.
func forwardKey() ed25519.PrivateKey {
	return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x42}, ed25519.SeedSize))
}

// forwardEnvelope signs forwardMessage and wraps it the way the runner posts a receipt.
func forwardEnvelope(t *testing.T) []byte {
	t.Helper()
	priv := forwardKey()
	pub := priv.Public().(ed25519.PublicKey)
	sig := ed25519.Sign(priv, []byte(forwardMessage))
	env := `{"receipt":` + forwardMessage +
		`,"algorithm":"ed25519","key_id":"` + KeyID(pub) +
		`","signature":"` + base64.StdEncoding.EncodeToString(sig) +
		`","public_key":"` + base64.StdEncoding.EncodeToString(pub) + `"}` + "\n"
	return []byte(env)
}

// decodeSigned decodes an envelope, failing the test on a decode error.
func decodeSigned(t *testing.T, b []byte) *SignedReceipt {
	t.Helper()
	var sr SignedReceipt
	if err := json.Unmarshal(b, &sr); err != nil {
		t.Fatalf("decode signed receipt: %v", err)
	}
	return &sr
}

// remapJSON decodes b into generic maps and re-encodes it: the key order a CLI produces when it
// re-marshals the receipt from map[string]any (and close to what Postgres jsonb hands back).
func remapJSON(t *testing.T, b []byte) []byte {
	t.Helper()
	var v any
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		t.Fatalf("decode: %v", err)
	}
	out, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	return out
}

func TestForwardReceiptFixtureIsCurrent(t *testing.T) {
	want := forwardEnvelope(t)
	if os.Getenv("UPDATE_FORWARD_RECEIPT") == "1" {
		if err := os.WriteFile(forwardFixture, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(forwardFixture)
	if err != nil {
		t.Fatalf("read %s: %v", forwardFixture, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s is stale; regenerate with UPDATE_FORWARD_RECEIPT=1", forwardFixture)
	}
}

func TestForwardReceiptVerifiesWithUnknownFields(t *testing.T) {
	raw := forwardEnvelope(t)
	pub := forwardKey().Public().(ed25519.PublicKey)

	for name, doc := range map[string][]byte{
		"as signed": raw,
		// The CLI path: execution_metadata arrives as map[string]any and is re-marshaled.
		"re-marshaled from maps": remapJSON(t, raw),
		// What JSON.stringify / jsonb emit: the same strings without the HTML-safe escapes.
		"unescaped": bytes.NewBufferString(strings.NewReplacer(`\u003c`, "<", `\u003e`, ">", `\u0026`, "&").
			Replace(string(raw))).Bytes(),
		"indented": func() []byte {
			var b bytes.Buffer
			if err := json.Indent(&b, raw, "", "  "); err != nil {
				t.Fatal(err)
			}
			return b.Bytes()
		}(),
	} {
		t.Run(name, func(t *testing.T) {
			sr := decodeSigned(t, doc)
			if err := sr.VerifySelf(); err != nil {
				t.Fatalf("VerifySelf: %v", err)
			}
			if err := sr.Verify(pub); err != nil {
				t.Fatalf("Verify: %v", err)
			}
			got, err := canonicalBytes(sr.Receipt)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != forwardMessage {
				t.Fatalf("canonical bytes differ from the signed message:\n got %s\nwant %s", got, forwardMessage)
			}
			wantUnknown := []string{
				"report.controls[0].control_extra",
				"report.controls[0].findings[0].finding_note",
				"report.engine",
			}
			if u := sr.Receipt.UnknownFields(); !slices.Equal(u, wantUnknown) {
				t.Errorf("UnknownFields = %v, want %v", u, wantUnknown)
			}
		})
	}
}

func TestForwardReceiptTamperingBreaksTheSignature(t *testing.T) {
	raw := string(forwardEnvelope(t))
	for name, mutated := range map[string]string{
		"added top-level value":   strings.Replace(raw, `"tofu_version_requested":"1.9.0"`, `"tofu_version_requested":"1.7.0"`, 1),
		"added top-level removed": strings.Replace(raw, `,"tofu_version_requested":"1.9.0"`, ``, 1),
		"unknown nested value":    strings.Replace(raw, `"control_extra":{"a":1`, `"control_extra":{"a":2`, 1),
		"unknown nested removed":  strings.Replace(raw, `,"finding_note":"seen in module.iam"`, ``, 1),
		"unknown field added":     strings.Replace(raw, `"engine":"tofu"`, `"engine":"tofu","injected":"x"`, 1),
		"known field":             strings.Replace(raw, `"runner":"runner-7"`, `"runner":"runner-8"`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			if mutated == raw {
				t.Fatal("mutation did not apply")
			}
			if err := decodeSigned(t, []byte(mutated)).VerifySelf(); err == nil {
				t.Fatal("a tampered receipt verified")
			}
		})
	}

	// A typed field changed AFTER decoding is what gets verified, not the decoded copy.
	sr := decodeSigned(t, []byte(raw))
	sr.Receipt.Verdict = StatusPass
	if err := sr.VerifySelf(); err == nil {
		t.Fatal("a receipt whose typed verdict was rewritten after decoding still verified")
	}
}

func TestAnUnknownFieldAddedToAnOldReceiptIsNotSigned(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	sr, err := Sign(testReceipt(), priv, "k")
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(sr)
	if err != nil {
		t.Fatal(err)
	}
	if err := decodeSigned(t, b).Verify(priv.Public().(ed25519.PublicKey)); err != nil {
		t.Fatalf("untouched receipt: %v", err)
	}
	injected := bytes.Replace(b, []byte(`"version":`), []byte(`"injected":"x","version":`), 1)
	if err := decodeSigned(t, injected).Verify(priv.Public().(ed25519.PublicKey)); err == nil {
		t.Fatal("a field nobody signed was accepted as part of the receipt")
	}
}

func TestForwardReceiptReMarshalsWithItsUnknownFields(t *testing.T) {
	sr := decodeSigned(t, forwardEnvelope(t))
	out, err := json.Marshal(sr)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(out, []byte(`"tofu_version_requested":"1.9.0"`)) {
		t.Fatalf("re-marshaled receipt dropped an added field: %s", out)
	}
	if err := decodeSigned(t, out).VerifySelf(); err != nil {
		t.Fatalf("re-marshaled receipt no longer verifies: %v", err)
	}
}

func TestForwardReceiptAnchorDigestAndVerifyAnchor(t *testing.T) {
	raw := forwardEnvelope(t)
	sr := decodeSigned(t, raw)
	digest, err := AnchorDigest(sr.Receipt)
	if err != nil {
		t.Fatal(err)
	}
	want := sha256.Sum256([]byte(forwardMessage))
	if !bytes.Equal(digest, want[:]) {
		t.Fatalf("AnchorDigest is not sha256 of the signed message")
	}

	// Anchored from the receipt as posted; verified from the copy the CLI decodes.
	anchor, logKey := buildTestAnchor(t, sr.Receipt, 0)
	if err := VerifyAnchor(decodeSigned(t, remapJSON(t, raw)).Receipt, anchor, logKey); err != nil {
		t.Fatalf("VerifyAnchor: %v", err)
	}
	tampered := bytes.Replace(raw, []byte(`"engine":"tofu"`), []byte(`"engine":"terraform"`), 1)
	if err := VerifyAnchor(decodeSigned(t, tampered).Receipt, anchor, logKey); err == nil {
		t.Fatal("VerifyAnchor accepted a receipt whose unknown field was changed")
	}
}

// Every receipt committed under demos/proofs was signed by a released runner and has been through
// the console's jsonb, so its keys are no longer in signing order. Each must still verify, carry
// no unknown field, and keep its receipt-1 part in exactly the bytes plain encoding/json produced
// before #9069. A receipt signed after #9069 may also carry later top-level fields (post_apply,
// tofu_version_*); plain encoding/json never placed those, so the lock compares the receipt-1
// projection and then requires the full canonical form to be that projection followed by the
// later keys (rule 2).
func TestCommittedProofReceiptsStillVerify(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join("..", "..", "..", "demos", "proofs", "*", "*", "receipt.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatal("no committed receipts found under demos/proofs — this lock checks nothing")
	}
	for _, p := range paths {
		t.Run(p, func(t *testing.T) {
			b, err := os.ReadFile(p)
			if err != nil {
				t.Fatal(err)
			}
			sr := decodeSigned(t, b)
			if err := sr.VerifySelf(); err != nil {
				t.Fatalf("VerifySelf: %v", err)
			}
			if u := sr.Receipt.UnknownFields(); len(u) > 0 {
				t.Errorf("unexpected unknown fields %v", u)
			}
			proj, later := receipt1Projection(t, b)
			type plain Receipt
			legacy, err := json.Marshal(plain(proj))
			if err != nil {
				t.Fatal(err)
			}
			projBytes, err := canonicalBytes(proj)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(projBytes, legacy) {
				t.Errorf("canonical bytes changed for the receipt-1 part of a receipt:\n got %s\nwant %s", projBytes, legacy)
			}
			got, err := canonicalBytes(sr.Receipt)
			if err != nil {
				t.Fatal(err)
			}
			if later == 0 {
				if !bytes.Equal(got, legacy) {
					t.Errorf("canonical bytes changed for a receipt-1 receipt:\n got %s\nwant %s", got, legacy)
				}
				return
			}
			prefix := bytes.TrimSuffix(legacy, []byte("}"))
			if !bytes.HasPrefix(got, prefix) || len(got) <= len(prefix) || got[len(prefix)] != ',' {
				t.Errorf("canonical form does not keep the receipt-1 keys first, in receipt-1 order:\n got %s\nwant prefix %s", got, prefix)
			}
		})
	}
}

// receipt1Projection decodes the receipt inside a committed envelope with every top-level key
// that is not a receipt-1 key removed, and reports how many it removed.
func receipt1Projection(t *testing.T, envelope []byte) (Receipt, int) {
	t.Helper()
	var env struct {
		Receipt map[string]json.RawMessage `json:"receipt"`
	}
	if err := json.Unmarshal(envelope, &env); err != nil {
		t.Fatal(err)
	}
	order := receipt1Order[reflect.TypeFor[Receipt]()]
	removed := 0
	for k := range env.Receipt {
		if !slices.Contains(order, k) {
			delete(env.Receipt, k)
			removed++
		}
	}
	raw, err := json.Marshal(env.Receipt)
	if err != nil {
		t.Fatal(err)
	}
	var r Receipt
	if err := json.Unmarshal(raw, &r); err != nil {
		t.Fatal(err)
	}
	return r, removed
}

// receipt1Order is frozen, so a receipt-1 field must never be renamed or removed: an old receipt
// carrying it would then read as unknown and be placed differently.
func TestReceipt1OrderNamesRealFields(t *testing.T) {
	for typ, keys := range receipt1Order {
		fields := jsonFieldTypes(typ)
		for _, k := range keys {
			if _, ok := fields[k]; !ok {
				t.Errorf("%s has no field %q, which receipt-1 receipts carry", typ, k)
			}
		}
	}
}

// jsonFieldTypes reads only a field's tag name, which is enough because the receipt types tag
// every exported field with one and embed nothing. A field that breaks that would be misplaced in
// the canonical form, so it fails here instead.
func TestReceiptTypesTagEveryField(t *testing.T) {
	for typ := range receipt1Order {
		for i := range typ.NumField() {
			f := typ.Field(i)
			if !f.IsExported() {
				continue
			}
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			if f.Anonymous || name == "" || name == "-" {
				t.Errorf("%s.%s needs an explicit json name (and no embedding) to be canonicalized", typ, f.Name)
			}
		}
	}
}

func TestParseJSONRoundTrips(t *testing.T) {
	for in, want := range map[string]string{
		`{}`: `{}`,
		`[]`: `[]`,
		`{"a":[1,{"b":"c\"d"}],"e":null,"f":-1.5e3,"g":true}`: `{"a":[1,{"b":"c\"d"}],"e":null,"f":-1.5e3,"g":true}`,
		` { "a" : [ 1 , 2 ] , "b" : { } } `:                   `{"a":[1,2],"b":{}}`,
		`"x"`:                                                 `"x"`,
		`42`:                                                  `42`,
	} {
		var buf bytes.Buffer
		parseJSON([]byte(in)).encode(&buf)
		if buf.String() != want {
			t.Errorf("parse+encode %s = %s, want %s", in, buf.String(), want)
		}
	}
}

func TestReceiptDecodingEdgeCases(t *testing.T) {
	t.Run("null leaves the receipt alone", func(t *testing.T) {
		r := testReceipt()
		if err := json.Unmarshal([]byte(`null`), &r); err != nil || r.Version != ReceiptVersion {
			t.Fatalf("null changed the receipt: %v %+v", err, r)
		}
	})
	t.Run("a mistyped field is a decode error", func(t *testing.T) {
		var r Receipt
		if err := json.Unmarshal([]byte(`{"version":5}`), &r); err == nil {
			t.Fatal("decoded a numeric version")
		}
	})
	t.Run("a case-variant of a known key is the known field, not an unknown one", func(t *testing.T) {
		var r Receipt
		if err := json.Unmarshal([]byte(`{"Version":"v"}`), &r); err != nil {
			t.Fatal(err)
		}
		if r.Version != "v" || len(r.UnknownFields()) != 0 {
			t.Fatalf("got version %q, unknown %v", r.Version, r.UnknownFields())
		}
	})
	t.Run("a duplicated unknown key keeps its last value, as encoding/json does", func(t *testing.T) {
		var r Receipt
		if err := json.Unmarshal([]byte(`{"version":"v","x":1,"x":2}`), &r); err != nil {
			t.Fatal(err)
		}
		got, err := canonicalBytes(r)
		if err != nil {
			t.Fatal(err)
		}
		want := `{"version":"v","plan_sha256":"","catalog_version":"","provider":"","verdict":"","report":null,"x":2}`
		if string(got) != want {
			t.Fatalf("got %s, want %s", got, want)
		}
	})
}
