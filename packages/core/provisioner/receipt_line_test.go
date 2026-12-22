// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// TestUnsignedReceiptLine pins that a job container never tells the reader to set the signing key,
// which is absent there by design, and that a stage outside one still does.
func TestUnsignedReceiptLine(t *testing.T) {
	inContainer := unsignedReceiptLine(func(k string) string {
		if k == execStageEnv {
			return "1"
		}
		return ""
	})
	if strings.Contains(inContainer, verify.SigningKeyEnv) || !strings.Contains(inContainer, "the runner signs it") {
		t.Errorf("in a job container: %q", inContainer)
	}
	outside := unsignedReceiptLine(func(string) string { return "" })
	if !strings.Contains(outside, verify.SigningKeyEnv) {
		t.Errorf("outside a container the missing key must be named: %q", outside)
	}
}
