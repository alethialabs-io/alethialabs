// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"os"
	"testing"
)

// TestMain runs this package's tests as a development build that opted into in-process execution,
// unless the environment already names a backend. The fixtures here drive job handlers through
// NewWithAPI with stub APIs and no container engine; the isolation policy itself is tested
// directly (sandbox_select_test.go), with explicit inputs, and tests that exercise selection set
// ALETHIA_SANDBOX_BACKEND themselves.
func TestMain(m *testing.M) {
	if os.Getenv(sandboxBackendEnv) == "" {
		_ = os.Setenv(sandboxBackendEnv, backendPassthrough)
	}
	os.Exit(m.Run())
}
