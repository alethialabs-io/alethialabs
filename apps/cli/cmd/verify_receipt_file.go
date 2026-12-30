// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// receiptFileLimit caps how much of a receipt file is read. A signed receipt is a few kilobytes;
// a file far larger than this is not one.
const receiptFileLimit = 4 << 20

// receiptFileVerification is the verdict for a receipt read from a file. It carries the file path
// where the job form carries a job id, and says where the trusted keys came from.
type receiptFileVerification struct {
	File      string                `json:"file"`
	OK        bool                  `json:"ok"`
	KeySource string                `json:"key_source"`
	Signature signatureVerdict      `json:"signature"`
	Receipt   *verify.SignedReceipt `json:"receipt"`
}

// readReceiptFile reads a signed receipt from a file. It accepts the two shapes a person can hold:
// the receipt itself (the console's "Download receipt", or `-o json`'s "receipt" field saved on its
// own) and the whole `alethia verify receipt <job> -o json` output, whose "receipt" field is the
// signed receipt. Anything else is refused as a usage error before any verification runs.
func readReceiptFile(path string) (*verify.SignedReceipt, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, clierr.Wrap(clierr.CodeInvalidFlag, fmt.Errorf("--file: %w", err))
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, receiptFileLimit+1))
	if err != nil {
		return nil, clierr.Wrap(clierr.CodeInvalidFlag, fmt.Errorf("--file: %w", err))
	}
	if len(data) > receiptFileLimit {
		return nil, clierr.New(clierr.CodeValidationFailed, fmt.Sprintf("--file: %s is larger than %d bytes, which no receipt is", path, receiptFileLimit))
	}
	return parseReceiptFile(path, data)
}

// parseReceiptFile decodes the bytes of a receipt file. See readReceiptFile for the shapes.
func parseReceiptFile(path string, data []byte) (*verify.SignedReceipt, error) {
	invalid := func(why string) error {
		return clierr.New(clierr.CodeValidationFailed, fmt.Sprintf("--file: %s is not a signed receipt: %s", path, why))
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil {
		return nil, invalid(fmt.Sprintf("not a JSON object (%v)", err))
	}
	blob := data
	// The `-o json` envelope: {"job_id"|"file", "ok", "signature": {…}, "receipt": <signed receipt>}.
	// A bare signed receipt has a STRING signature, so an object there marks the envelope.
	if sig, ok := top["signature"]; ok && len(bytes.TrimSpace(sig)) > 0 && bytes.TrimSpace(sig)[0] == '{' {
		inner, ok := top["receipt"]
		if !ok {
			return nil, invalid("verification output with no \"receipt\" field")
		}
		blob = inner
	}
	var sr verify.SignedReceipt
	if err := json.Unmarshal(blob, &sr); err != nil {
		return nil, invalid(err.Error())
	}
	if sr.Algorithm == "" || sr.Receipt.Version == "" {
		return nil, invalid("it has no \"algorithm\" or no \"receipt.version\"")
	}
	return &sr, nil
}

// platformKeysOnly keeps only the platform entries of the public key document. The public document
// serves nothing else, and an entry labelled "org" arriving there would be vouched for by nobody
// who signed in, so it must not earn the "your organization's key" verdict.
func platformKeysOnly(fetch func() ([]api.SigningKey, error)) func() ([]api.SigningKey, error) {
	return func() ([]api.SigningKey, error) {
		keys, err := fetch()
		if err != nil {
			return nil, err
		}
		platform := keys[:0:0]
		for _, k := range keys {
			if k.Source == string(trustPlatform) {
				platform = append(platform, k)
			}
		}
		return platform, nil
	}
}

// runVerifyReceiptFile verifies a receipt read from a file and renders the verdict. The policy is
// verifyReceipt's, unchanged: a pinned key (--key/--key-file) is used with no network at all;
// without one, fetchKeys supplies the control plane's PUBLISHED platform keys, and keySource names
// where they came from so the output says what the trust rests on.
func runVerifyReceiptFile(out io.Writer, outFmt, path string, sr *verify.SignedReceipt,
	fetchKeys func() ([]api.SigningKey, error), keySource string, opts verifyOpts) error {
	if opts.pinned != nil {
		keySource = "the key you supplied"
	}
	verdict, verifyErr := verifyReceipt(sr, fetchKeys, opts)
	result := receiptFileVerification{
		File:      path,
		OK:        verifyErr == nil,
		KeySource: keySource,
		Signature: verdict,
		Receipt:   sr,
	}
	if outFmt == ui.FormatJSON {
		if err := ui.Render(out, outFmt, ui.TableSpec{}, result); err != nil {
			return err
		}
		return verifyErr
	}
	rows := append([][]string{{"File", path}, {"Keys from", keySource}}, receiptRows(sr, verdict, outFmt)...)
	if err := ui.RenderCard(out, outFmt, "alethia · verify receipt", rows, result); err != nil {
		return err
	}
	return verifyErr
}
