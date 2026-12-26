// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/catalog"
	"github.com/charmbracelet/huh"
)

// civoResetFlags clears the package-level flag state so one case cannot leak into the next.
func civoResetFlags() {
	connectorCivoToken = ""
	connectorCivoTokenStdin = false
}

// TestValidateCivoToken: the paste mistakes are refused locally with a message that says what is wrong.
func TestValidateCivoToken(t *testing.T) {
	good := strings.Repeat("a", 50)
	if got, err := validateCivoToken(good); err != nil || got != good {
		t.Fatalf("validateCivoToken(valid) = (%q, %v)", got, err)
	}
	for _, tc := range []struct{ name, in, wantMsg string }{
		{"empty", "", "required"},
		{"too short", "abc123", "at least"},
		{"embedded space", strings.Repeat("a", 20) + " " + strings.Repeat("b", 20), "whitespace"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := validateCivoToken(tc.in)
			if err == nil || !strings.Contains(err.Error(), tc.wantMsg) {
				t.Fatalf("validateCivoToken(%q) = %v, want an error mentioning %q", tc.in, err, tc.wantMsg)
			}
		})
	}
}

// TestResolveCivoToken: stdin (trimmed) wins over --token, a bad stdin value is refused, a broken
// pipe reads as a stdin error, and with no TTY the refusal names both flags.
func TestResolveCivoToken(t *testing.T) {
	good := strings.Repeat("z", 50)

	t.Run("stdin wins over --token, trimmed", func(t *testing.T) {
		civoResetFlags()
		defer civoResetFlags()
		connectorCivoTokenStdin = true
		connectorCivoToken = strings.Repeat("x", 50)
		got, err := resolveCivoToken(strings.NewReader(good + "\n"))
		if err != nil || got != good {
			t.Fatalf("resolveCivoToken(stdin) = (%q, %v)", got, err)
		}
	})

	t.Run("from --token", func(t *testing.T) {
		civoResetFlags()
		defer civoResetFlags()
		connectorCivoToken = "  " + good + "  "
		got, err := resolveCivoToken(strings.NewReader(""))
		if err != nil || got != good {
			t.Fatalf("resolveCivoToken(--token) = (%q, %v)", got, err)
		}
	})

	t.Run("an invalid stdin key fails", func(t *testing.T) {
		civoResetFlags()
		defer civoResetFlags()
		connectorCivoTokenStdin = true
		if _, err := resolveCivoToken(strings.NewReader("short")); err == nil {
			t.Fatal("a short key from stdin must be rejected, not forwarded")
		}
	})

	t.Run("a broken pipe is a stdin error", func(t *testing.T) {
		civoResetFlags()
		defer civoResetFlags()
		connectorCivoTokenStdin = true
		if _, err := resolveCivoToken(errReader{}); err == nil || !strings.Contains(err.Error(), "stdin") {
			t.Fatalf("want a stdin read error, got %v", err)
		}
	})

	t.Run("no key and no TTY names the flags", func(t *testing.T) {
		civoResetFlags()
		defer civoResetFlags()
		prev := noInputMode
		noInputMode = true
		defer func() { noInputMode = prev }()
		_, err := resolveCivoToken(strings.NewReader(""))
		if err == nil {
			t.Fatal("expected an error with no key and no TTY")
		}
		for _, want := range []string{"--token", "--token-stdin"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("error %q should name %s", err, want)
			}
		}
	})
}

// TestConnectorCivo_LiteralHiddenOnlyWhileTheCatalogHidesCivo: the literal `Hidden: true` on the
// command exists only to keep a hidden cloud out of the static docs census. The day the catalog
// offers Civo, this fails: write `alethia connector civo` into the CLI reference and drop the literal.
func TestConnectorCivo_LiteralHiddenOnlyWhileTheCatalogHidesCivo(t *testing.T) {
	t.Setenv(catalog.HiddenCloudsEnv, "")
	if catalog.MustLoad().Offered("civo") {
		t.Fatal("the catalog offers civo: remove the literal Hidden: true from connectorCivoCmd and document the command in apps/docs/content/docs/reference/cli")
	}
}

// TestConnectorCivo_ListedOnlyWhenCivoIsOffered: the registry lists the command exactly while the
// catalog offers Civo, including when an operator re-enables it.
func TestConnectorCivo_ListedOnlyWhenCivoIsOffered(t *testing.T) {
	reapplyMetaAfter(t)

	t.Setenv(catalog.HiddenCloudsEnv, "")
	applyCommandMeta()
	if !connectorCivoCmd.Hidden {
		t.Error("connector civo is listed while the catalog hides civo")
	}
	if names := connectorProviderNames(); strings.Contains(strings.Join(names, ","), "civo") {
		t.Errorf("connector help names civo while it is hidden: %v", names)
	}

	t.Setenv(catalog.HiddenCloudsEnv, "civo")
	applyCommandMeta()
	if connectorCivoCmd.Hidden {
		t.Error("connector civo is not listed with civo re-enabled")
	}
	if !connectorHasProvider("civo") {
		t.Error("connectorHasProvider(civo) is false with civo re-enabled")
	}
}

// TestCivoConnectFlow_SendsOnlyTheKey: the captured credential payload is the key and nothing else.
func TestCivoConnectFlow_SendsOnlyTheKey(t *testing.T) {
	civoResetFlags()
	defer civoResetFlags()
	connectorCivoToken = strings.Repeat("k", 40)
	flow := civoConnectFlow(strings.NewReader(""))
	if flow.Provider != "civo" || flow.Mode != "token" {
		t.Fatalf("flow = %s/%s, want civo/token", flow.Provider, flow.Mode)
	}
	if err := flow.Check(); err != nil {
		t.Fatalf("Check: %v", err)
	}
	if err := flow.Prepare(nil); err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	creds, err := flow.Capture(nil, trustTarget{})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}
	if len(creds) != 1 || creds["api_token"] != connectorCivoToken {
		t.Errorf("creds = %v keys, want only api_token", len(creds))
	}
}

// TestResolveCivoToken_Prompt: with a TTY and no flag the key is asked for once; a form that fails
// is reported, and a key typed blank is refused like any other wrong value.
func TestResolveCivoToken_Prompt(t *testing.T) {
	civoResetFlags()
	defer civoResetFlags()
	opened := connFormCounter(t)
	if _, err := resolveCivoToken(strings.NewReader("")); err == nil || !strings.Contains(err.Error(), "required") {
		t.Fatalf("a blank prompt answer must be refused as missing, got %v", err)
	}
	if *opened != 1 {
		t.Errorf("opened %d form(s), want 1", *opened)
	}
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, err := resolveCivoToken(strings.NewReader("")); err == nil {
		t.Fatal("a failed form must be reported, not read as an empty key")
	}
}

// TestCivoConnectFlow_Modes: the flow's mode follows the flags, prompt mode passes Check only where
// a form can open, and a malformed --token is refused by Check before anything exists server-side.
func TestCivoConnectFlow_Modes(t *testing.T) {
	civoResetFlags()
	defer civoResetFlags()
	connectorCivoTokenStdin = true
	if m := civoConnectFlow(strings.NewReader("")).Mode; m != "token-stdin" {
		t.Errorf("mode = %q, want token-stdin", m)
	}
	civoResetFlags()
	connectorCivoToken = "short"
	if err := civoConnectFlow(strings.NewReader("")).Check(); err == nil {
		t.Error("Check accepted a malformed --token")
	}
	civoResetFlags()
	prev := noInputMode
	noInputMode = true
	err := civoConnectFlow(strings.NewReader("")).Check()
	noInputMode = prev
	if err == nil || !strings.Contains(err.Error(), "--token-stdin") {
		t.Errorf("prompt mode under --no-input: got %v, want the flags named", err)
	}
	connFormCounter(t)
	flow := civoConnectFlow(strings.NewReader(""))
	if err := flow.Check(); err != nil {
		t.Errorf("prompt mode with a TTY: %v", err)
	}
	if got := flow.Connected(); got != "Civo account connected" {
		t.Errorf("Connected() = %q", got)
	}
}
