// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"io"
	"os"
	"strings"

	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

var (
	connectorCivoToken      string
	connectorCivoTokenStdin bool
)

// civoTokenMinLength mirrors the server's own floor (saveTokenCloudIdentity rejects anything
// shorter), so an obvious paste error is caught before a round trip. The length of a Civo key is
// Civo's to change, so the check stays loose.
const civoTokenMinLength = 16

// civoConnector is the Civo entry of the parent command's help. Whether it is read follows the
// catalog's offered set: while the catalog hides Civo, the parent's help does not name it.
var civoConnector = registerConnector(connectorInfo{
	Slug: "civo",
	Exception: `Civo is an exception, and the exception is the cloud's, not Alethia's: Civo offers no
OIDC or role-assumption mechanism, so it authenticates with an API key. The key is
encrypted at rest server-side and never returned.`,
})

// connectorCivoCmd connects a Civo account. Whether it is LISTED follows the catalog through its
// registry entry (Clouds: civo, meta_clouds.go), which rewrites cmd.Hidden at Apply time. The
// literal `Hidden: true` below is for the static CLI docs census (scripts/check-cli-surface.mjs),
// which reads source and would otherwise demand a reference page — and no public docs page may name
// a hidden cloud. TestConnectorCivo_LiteralHiddenOnlyWhileTheCatalogHidesCivo fails the day the
// catalog offers Civo, which is when the reference page is written and the literal is removed.
// Running it, or asking for its help, while Civo is hidden is refused with the release's one
// sentence before anything is sent (refuseHelpForHiddenCloud, runConnect).
var connectorCivoCmd = &cobra.Command{
	Use:    "civo",
	Short:  "Connect a Civo account",
	Hidden: true,
	Long: `Connect a Civo account with an API key. Run it once per Civo account, before the
first deploy into it.

Civo cannot be connected keylessly, and the limit is Civo's rather than Alethia's: Civo
exposes no OIDC provider and no role-assumption API, so an API key is the only mechanism
available. Alethia encrypts it at rest server-side and never returns it.

Copy the key from the Civo dashboard's Security page (dashboard.civo.com/security). It is the key of
the whole account, with no narrower scope, so use an account dedicated to Alethia rather
than one already holding infrastructure you value. Regenerating the key in the dashboard
revokes the old one.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runConnect(cmd, civoConnectFlow(os.Stdin)); err != nil {
			fail(err)
		}
	},
}

// civoConnectFlow is the Civo half of the connection pipeline, for the flags this invocation
// gave. stdin is where --token-stdin reads from. The key is collected BEFORE the pending identity
// is opened, so a key that cannot be right never leaves an orphaned pending connection behind.
func civoConnectFlow(stdin io.Reader) connectFlow {
	mode := "prompt"
	switch {
	case connectorCivoTokenStdin:
		mode = "token-stdin"
	case connectorCivoToken != "":
		mode = "token"
	}

	var apiToken string
	return connectFlow{
		Provider: civoConnector.Slug,
		Mode:     mode,
		Steps:    []string{"API key", "Initialize", "Connection test"},
		Check: func() error {
			switch mode {
			case "token":
				_, err := validateCivoToken(strings.TrimSpace(connectorCivoToken))
				return err
			case "prompt":
				if err := requireInteractiveForm(); err != nil {
					return inputRequiredError(err, "no API key given: pass --token, or pipe it with --token-stdin")
				}
			}
			return nil
		},
		Prepare: func(_ *Printer) error {
			var err error
			apiToken, err = resolveCivoToken(stdin)
			return err
		},
		Capture: func(_ *Printer, _ trustTarget) (map[string]interface{}, error) {
			return map[string]interface{}{"api_token": apiToken}, nil
		},
		Connected: func() string { return "Civo account connected" },
	}
}

// resolveCivoToken picks the key up from --token, from stdin under --token-stdin, or by masked
// prompt. Reading stdin keeps the key out of the process list and shell history in scripts and CI.
func resolveCivoToken(stdin io.Reader) (string, error) {
	if connectorCivoTokenStdin {
		raw, err := io.ReadAll(stdin)
		if err != nil {
			return "", invalidInputError("read API key from stdin: %v", err)
		}
		return validateCivoToken(strings.TrimSpace(string(raw)))
	}
	if connectorCivoToken != "" {
		return validateCivoToken(strings.TrimSpace(connectorCivoToken))
	}
	if err := requireInteractiveForm(); err != nil {
		return "", inputRequiredError(err, "no API key given: pass --token, or pipe it with --token-stdin")
	}
	var entered string
	if err := runHuhForm(
		huh.NewGroup(
			huh.NewInput().
				Title("Civo API key").
				Description("From dashboard.civo.com/security. Account-wide: use an account dedicated to Alethia.").
				EchoMode(huh.EchoModePassword).
				Value(&entered),
		),
	); err != nil {
		return "", formError(err)
	}
	return validateCivoToken(strings.TrimSpace(entered))
}

// validateCivoToken rejects an obviously wrong value locally, so a paste mistake fails with a clear
// message instead of as a connection-test failure that reads like a cloud problem.
func validateCivoToken(token string) (string, error) {
	if token == "" {
		return "", invalidInputError("a Civo API key is required")
	}
	if len(token) < civoTokenMinLength {
		return "", invalidInputError("that does not look like a Civo API key (%d characters; expected at least %d) — check you copied the whole value", len(token), civoTokenMinLength)
	}
	if strings.ContainsAny(token, " \t\n") {
		return "", invalidInputError("the API key contains whitespace — copy it without line breaks")
	}
	return token, nil
}

func init() {
	connectorCivoCmd.Flags().StringVar(&connectorCivoToken, "token", "", "Civo API key (prefer --token-stdin: a flag lands in your shell history and the process list)")
	connectorCivoCmd.Flags().BoolVar(&connectorCivoTokenStdin, "token-stdin", false, "Read the API key from stdin")
	connectorCmd.AddCommand(connectorCivoCmd)
	refuseHelpForHiddenCloud(connectorCivoCmd, civoConnector.Slug)
}
