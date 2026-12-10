// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"os"
	"testing"
)

// TestMain intercepts an exec-credential-plugin re-entry (`e2e.test kube-token …`) before any test
// runs; see exec_plugin_reentry.go for why a test binary must never answer one by running tests.
// Untagged on purpose: it has to be in the binary whatever build tags selected the tests.
func TestMain(m *testing.M) {
	if code, handled := handleExecPluginReentry(os.Args[1:], os.Getenv, os.Stdin, os.Stdout, os.Stderr); handled {
		os.Exit(code)
	}
	os.Exit(m.Run())
}
