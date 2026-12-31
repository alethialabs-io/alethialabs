// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// writeReceiptFile marshals v to a file in a fresh temp dir and returns its path.
func writeReceiptFile(t *testing.T, v any) string {
	t.Helper()
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return writeRawReceiptFile(t, data)
}

// writeRawReceiptFile writes bytes to a file in a fresh temp dir and returns its path.
func writeRawReceiptFile(t *testing.T, data []byte) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "receipt.json")
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	return p
}

// publishedKeys is a fetcher answering with one platform key, the shape the public document has.
func publishedKeys(pub ed25519.PublicKey) func() ([]api.SigningKey, error) {
	return func() ([]api.SigningKey, error) {
		return []api.SigningKey{{
			KeyID:     verify.KeyID(pub),
			PublicKey: base64.StdEncoding.EncodeToString(pub),
			Algorithm: "ed25519",
			Source:    "platform",
			Active:    true,
		}}, nil
	}
}

// noNetwork fails the test if verification reaches for the key set: a pinned key must need none.
func noNetwork(t *testing.T) func() ([]api.SigningKey, error) {
	return func() ([]api.SigningKey, error) {
		t.Error("the published key set was fetched although a key was pinned")
		return nil, errors.New("no network in this test")
	}
}

func TestVerifyReceiptFile(t *testing.T) {
	sr, pub := signedFixture(t, sampleReport())
	otherPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	altered := *sr
	altered.Receipt.Verdict = verify.StatusPass
	if altered.Receipt.Verdict == sr.Receipt.Verdict {
		t.Fatal("fixture: the alteration changes nothing")
	}

	cases := []struct {
		name      string
		receipt   *verify.SignedReceipt
		pinned    ed25519.PublicKey
		fetch     func() ([]api.SigningKey, error)
		wantOK    bool
		wantTrust trustLevel
		wantErr   string
	}{
		{name: "valid, pinned key, no network", receipt: sr, pinned: pub, fetch: noNetwork(t),
			wantOK: true, wantTrust: trustPinned},
		{name: "valid, published platform key", receipt: sr, fetch: publishedKeys(pub),
			wantOK: true, wantTrust: trustPlatform},
		{name: "altered after signing", receipt: &altered, pinned: pub, fetch: noNetwork(t),
			wantTrust: trustNone, wantErr: "altered after it was signed"},
		{name: "wrong pinned key", receipt: sr, pinned: otherPub, fetch: noNetwork(t),
			wantTrust: trustNone, wantErr: "against the key you supplied"},
		{name: "unknown key id in the published set", receipt: sr, fetch: publishedKeys(otherPub),
			wantTrust: trustSelf, wantErr: "does not vouch for"},
		{name: "public document labels the key org: not vouched for", receipt: sr,
			fetch: platformKeysOnly(func() ([]api.SigningKey, error) {
				keys, _ := publishedKeys(pub)()
				keys[0].Source = "org"
				return keys, nil
			}),
			wantTrust: trustSelf, wantErr: "does not vouch for"},
		{name: "published set unreachable", receipt: sr,
			fetch:     func() ([]api.SigningKey, error) { return nil, errors.New("connection refused") },
			wantTrust: trustSelf, wantErr: "could not establish who signed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := writeReceiptFile(t, tc.receipt)
			got, err := readReceiptFile(path)
			if err != nil {
				t.Fatalf("readReceiptFile: %v", err)
			}
			var out bytes.Buffer
			runErr := runVerifyReceiptFile(&out, ui.FormatJSON, path, got, tc.fetch, "https://example.test/keys", verifyOpts{pinned: tc.pinned})
			if tc.wantOK != (runErr == nil) {
				t.Fatalf("ok = %v, err = %v", runErr == nil, runErr)
			}
			if tc.wantErr != "" && !strings.Contains(runErr.Error(), tc.wantErr) {
				t.Fatalf("err = %q, want it to mention %q", runErr, tc.wantErr)
			}
			var res receiptFileVerification
			if err := json.Unmarshal(out.Bytes(), &res); err != nil {
				t.Fatalf("output is not JSON: %v\n%s", err, out.String())
			}
			if res.OK != tc.wantOK || trustLevel(res.Signature.Trust) != tc.wantTrust || res.File != path {
				t.Fatalf("result = %+v", res)
			}
		})
	}
}

// A file that is not a signed receipt is refused as a usage error (exit 8) before any
// verification, so a pipeline can tell "bad input" from "receipt failed".
func TestReadReceiptFile_Malformed(t *testing.T) {
	cases := map[string]string{
		"not JSON":                  "this is not json",
		"JSON array":                `[1,2,3]`,
		"no algorithm":              `{"receipt":{"version":"elench-receipt-1"}}`,
		"no receipt version":        `{"algorithm":"ed25519","receipt":{}}`,
		"envelope, no receipt":      `{"job_id":"j","ok":true,"signature":{"verified":true}}`,
		"receipt of the wrong type": `{"algorithm":"ed25519","receipt":"not an object"}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := readReceiptFile(writeRawReceiptFile(t, []byte(body)))
			if err == nil {
				t.Fatal("want an error")
			}
			if got := clierr.From(err).Exit; got != clierr.ExitUsage {
				t.Fatalf("exit = %d, want %d (%v)", got, clierr.ExitUsage, err)
			}
		})
	}
	if _, err := readReceiptFile(filepath.Join(t.TempDir(), "missing.json")); err == nil ||
		clierr.From(err).Exit != clierr.ExitUsage {
		t.Fatalf("missing file: err = %v", err)
	}
}

// The `-o json` output of the job form is accepted as a file too: its "receipt" field is the
// signed receipt, and it verifies exactly as the bare receipt does.
func TestReadReceiptFile_AcceptsVerifyOutput(t *testing.T) {
	sr, pub := signedFixture(t, sampleReport())
	path := writeReceiptFile(t, receiptVerification{JobID: "job-1", OK: true, Signature: signatureVerdict{Verified: true}, Receipt: sr})
	got, err := readReceiptFile(path)
	if err != nil {
		t.Fatalf("readReceiptFile: %v", err)
	}
	if err := got.Verify(pub); err != nil {
		t.Fatalf("the receipt inside the envelope does not verify: %v", err)
	}
}

// The receipts committed under demos/proofs were signed by a key each test run makes and throws
// away. One is intact (it verifies under its own embedded key) but no published key vouches for
// it, so the command must not call it trusted. This pins the honest reading of those files.
func TestVerifyReceiptFile_CommittedProofIsSelfConsistentOnly(t *testing.T) {
	path := filepath.Join("..", "..", "..", "demos", "proofs", "aws", "20261224T171100Z", "receipt.json")
	sr, err := readReceiptFile(path)
	if err != nil {
		t.Skipf("committed proof not readable here: %v", err)
	}
	if err := sr.VerifySelf(); err != nil {
		t.Fatalf("the committed proof is not even self-consistent: %v", err)
	}
	platformPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	var out bytes.Buffer
	runErr := runVerifyReceiptFile(&out, ui.FormatJSON, path, sr, publishedKeys(platformPub), "test", verifyOpts{})
	if runErr == nil {
		t.Fatal("a test-key receipt was accepted against a platform key set that does not hold its key")
	}
	var res receiptFileVerification
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("output is not JSON: %v", err)
	}
	if trustLevel(res.Signature.Trust) != trustSelf || !res.Signature.Verified {
		t.Fatalf("signature = %+v, want verified self-consistent with trust self", res.Signature)
	}
}

// publicKeysEnv stands up a control plane that serves ONLY the public key document, with no
// credentials on disk, and returns a runner through the real cobra tree plus a count of requests.
// Every other path fails the test: --file must reach nothing that needs a sign-in.
func publicKeysEnv(t *testing.T, keys []map[string]any) (func(args ...string) error, *int) {
	t.Helper()
	isolatedHome(t)
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.URL.Path != api.PublicReceiptKeysPath {
			t.Errorf("--file reached %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("a credential was sent to the public key document")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"signing_keys": keys})
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	resetVerifyFlags(t)
	return func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	}, &hits
}

func TestVerifyReceiptCmd_File(t *testing.T) {
	sr, pub := signedFixture(t, sampleReport())
	path := writeReceiptFile(t, sr)
	keyFile := filepath.Join(t.TempDir(), "platform.pub")
	if err := os.WriteFile(keyFile, []byte(base64.StdEncoding.EncodeToString(pub)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("published platform key, no sign-in", func(t *testing.T) {
		run, hits := publicKeysEnv(t, []map[string]any{wireKey(pub, "platform")})
		exited, code, err := connInvoke(t, run, "verify", "receipt", "--file", path)
		if err != nil || exited {
			t.Fatalf("want a clean exit, got exited=%v code=%d err=%v", exited, code, err)
		}
		if *hits != 1 {
			t.Fatalf("requests = %d, want the one key document fetch", *hits)
		}
	})

	t.Run("pinned key file makes no request", func(t *testing.T) {
		run, hits := publicKeysEnv(t, nil)
		exited, code, err := connInvoke(t, run, "verify", "receipt", "--file", path, "--key-file", keyFile)
		if err != nil || exited {
			t.Fatalf("want a clean exit, got exited=%v code=%d err=%v", exited, code, err)
		}
		if *hits != 0 {
			t.Fatalf("requests = %d, want none", *hits)
		}
	})

	t.Run("key not published exits 1", func(t *testing.T) {
		other, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		run, _ := publicKeysEnv(t, []map[string]any{wireKey(other, "platform")})
		exited, code, _ := connInvoke(t, run, "verify", "receipt", "--file", path)
		if !exited || code != clierr.ExitUnclassified {
			t.Fatalf("want exit %d, got exited=%v code=%d", clierr.ExitUnclassified, exited, code)
		}
	})

	t.Run("a job id with --file is a usage error", func(t *testing.T) {
		run, hits := publicKeysEnv(t, nil)
		exited, code, _ := connInvoke(t, run, "verify", "receipt", "job-1", "--file", path)
		if !exited || code != clierr.ExitUsage {
			t.Fatalf("want exit %d, got exited=%v code=%d", clierr.ExitUsage, exited, code)
		}
		if *hits != 0 {
			t.Fatalf("requests = %d, want none", *hits)
		}
	})

	t.Run("a file that is not a receipt is a usage error", func(t *testing.T) {
		run, _ := publicKeysEnv(t, nil)
		bad := writeRawReceiptFile(t, []byte("{}"))
		exited, code, _ := connInvoke(t, run, "verify", "receipt", "--file", bad)
		if !exited || code != clierr.ExitUsage {
			t.Fatalf("want exit %d, got exited=%v code=%d", clierr.ExitUsage, exited, code)
		}
	})
}

// The card names the file and where the keys came from, above the receipt's own rows.
func TestRunVerifyReceiptFile_Card(t *testing.T) {
	sr, pub := signedFixture(t, sampleReport())
	var out bytes.Buffer
	if err := runVerifyReceiptFile(&out, ui.FormatTable, "r.json", sr, publishedKeys(pub), "https://example.test/keys", verifyOpts{}); err != nil {
		t.Fatalf("runVerifyReceiptFile: %v", err)
	}
	for _, want := range []string{"r.json", "https://example.test/keys", "platform"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("card does not mention %q:\n%s", want, out.String())
		}
	}
}

// A file larger than any receipt is refused before it is parsed.
func TestReadReceiptFile_TooLarge(t *testing.T) {
	path := writeRawReceiptFile(t, bytes.Repeat([]byte(" "), receiptFileLimit+1))
	_, err := readReceiptFile(path)
	if err == nil || clierr.From(err).Exit != clierr.ExitUsage {
		t.Fatalf("err = %v, want a usage error", err)
	}
}

// A fetch error passes through platformKeysOnly unchanged.
func TestPlatformKeysOnly_PassesErrors(t *testing.T) {
	want := errors.New("down")
	if _, err := platformKeysOnly(func() ([]api.SigningKey, error) { return nil, want })(); !errors.Is(err, want) {
		t.Fatalf("err = %v", err)
	}
}

// A directory opens but cannot be read as a file: a usage error, not a crash.
func TestReadReceiptFile_Directory(t *testing.T) {
	_, err := readReceiptFile(t.TempDir())
	if err == nil || clierr.From(err).Exit != clierr.ExitUsage {
		t.Fatalf("err = %v, want a usage error", err)
	}
}

// A verdict that cannot be written is reported, in both renderings.
func TestRunVerifyReceiptFile_WriteError(t *testing.T) {
	sr, pub := signedFixture(t, sampleReport())
	for _, f := range []string{ui.FormatJSON, ui.FormatTable} {
		err := runVerifyReceiptFile(failingWriter{}, f, "r.json", sr, publishedKeys(pub), "k", verifyOpts{})
		if err == nil {
			t.Errorf("%s: want the write error", f)
		}
	}
}
