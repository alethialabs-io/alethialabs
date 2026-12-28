// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// `alethia runner rotate-token` — a new token for a registered runner, the old one refused at once.
//
// THE TOKEN. Like `runner register`, this prints a runner token, once: the control plane stores only
// its SHA-256. It is written to stdout (the result) and nowhere else — never to stderr, never into an
// error. The registry marks the command `OutputSecret`, which keeps it off the CLI's own MCP server:
// a runner credential is for the person who restarts the runner, never for an agent.
//
// NO CONFIRMATION, on purpose and for the reason `alethia token revoke` has none: rotating is what
// you do when a token may have leaked, and a prompt there fails the incident-response script that
// needs it most. Rotating the wrong runner is recoverable — restart it with the token printed here.

// runnerRotateRef is --runner: the runner whose token is rotated, by NAME or id.
var runnerRotateRef string

var runnerRotateTokenCmd = &cobra.Command{
	Use:   "rotate-token [runner-id]",
	Short: "Give a registered runner a new token; the old one stops working at once",
	Args:  cobra.MaximumNArgs(1),
	Long: `Replaces the token of a runner you registered with "alethia runner register". The old token
is refused from the next request on: there is no period in which both work, and a connection the
runner already holds open is closed within 10 seconds. The runner keeps its id, its name and its
history.

Restart the runner process with the new token. Until you do, it cannot claim jobs or report a
heartbeat, and "alethia runner list" shows it going OFFLINE.

Only a registered runner can be rotated here. A runner Alethia deployed is given a new token each
time it is updated, and a managed runner is not yours to rotate.

Name the runner with --runner, which takes its name as "alethia runner list" shows it; the
argument still takes the id. On a terminal you pick it from a list when you name none.

The two values are written on standard output as ALETHIA_RUNNER_ID=… and ALETHIA_RUNNER_TOKEN=…
lines and nothing else is, as "alethia runner register" writes them; with --output json they are
the "id" and "token" fields. The token is shown once. --dry-run checks the input and prints the
request without sending it.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRunnerRotateTokenCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// runnerRotateClient is what `runner rotate-token` asks the control plane.
type runnerRotateClient interface {
	runnerLister
	RotateRunnerToken(runnerID string) (*api.RunnerRegistration, error)
}

// runnerRotateRequest is the request a rotation sends, as its dry run reports it.
type runnerRotateRequest struct {
	Method string `json:"method"`
	Path   string `json:"path"`
}

// runnerRotateDryRun is the `object` of a rotation's dry run.
type runnerRotateDryRun struct {
	// Name is the runner's name, or empty when it was named by an id no listed runner has.
	Name    string              `json:"name"`
	Request runnerRotateRequest `json:"request"`
}

// runRunnerRotateTokenCmd is `runner rotate-token` up to authentication.
func runRunnerRotateTokenCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	positional := ""
	if len(args) > 0 {
		positional = args[0]
	}
	return rotateRunnerToken(api.NewClient(token), printerFor(cmd), func() (string, error) {
		return pickRunnerToEnd(token, "rotate the token of", "--runner (its name or its id), or the runner id as the argument")
	}, positional, cmdmeta.DryRunRequested(cmd))
}

// rotateRunnerToken resolves the runner, rotates its token (or, on a dry run, reports the request
// it would send) and prints the new credentials. `pick` asks which runner when none was named.
func rotateRunnerToken(c runnerRotateClient, p *Printer, pick func() (string, error), positional string, dryRun bool) error {
	list, err := c.GetRunners()
	if err != nil {
		return fmt.Errorf("list runners: %w", err)
	}
	runnerID, err := runnerIDFrom(runnerList(list), runnerRotateRef, positional, "--runner", "the runner-id argument")
	if err != nil {
		return err
	}
	if runnerID == "" {
		if runnerID, err = pick(); err != nil {
			return err
		}
	}
	name := runnerConfirmName(list, runnerID)

	if dryRun {
		obj := runnerRotateDryRun{Request: runnerRotateRequest{Method: "POST", Path: "/api/cli/runners/" + runnerID + "/rotate-token"}}
		if r, ok := runnerByID(list, runnerID); ok {
			obj.Name = r.Name
		}
		return printDryRun(p, MutationResult{ID: runnerID, Kind: "runner", Action: ResultUpdated, Object: obj},
			fmt.Sprintf("Would rotate the token of runner %s", name))
	}

	var reg *api.RunnerRegistration
	runSpinner("Rotating the runner's token...", func() {
		reg, err = c.RotateRunnerToken(runnerID)
	})
	if err != nil {
		e := *clierr.From(err)
		if e.Hint == "" && e.Class == clierr.ClassNotFound {
			e.Hint = "alethia runner list"
		}
		return &e
	}
	if reg == nil || reg.RunnerToken == "" {
		return clierr.New(clierr.CodeInternal, "the control plane rotated no token: it returned none")
	}

	result := runnerRegistration{
		ID: reg.Runner.ID, Name: reg.Runner.Name, Token: reg.RunnerToken, WebOrigin: WebOrigin(),
	}
	human := p.Format == ui.FormatTable
	if human {
		ui.SuccessTo(p.Err, fmt.Sprintf("Rotated the token of runner %s (%s). The old token no longer works.", result.Name, result.ID))
		p.Note("The token below is shown once: only its hash is stored. Copy it now.")
		fmt.Fprintln(p.Err)
	}
	// The credential is written before anything else that could fail: the old token is already
	// refused, and this is the one moment the new one is shown.
	if err := p.Result(result, func(w io.Writer) {
		fmt.Fprintf(w, "%s=%s\n", runnerEnvID, result.ID)
		fmt.Fprintf(w, "%s=%s\n", runnerEnvToken, result.Token)
	}); err != nil {
		return err
	}
	if human {
		fmt.Fprintln(p.Err)
		p.Note("Restart the runner process with the new token. Until then it cannot claim jobs.")
		p.Note("Then `alethia runner list` shows it ONLINE with a recent heartbeat.")
	}
	return nil
}

func init() {
	runnerRotateTokenCmd.Flags().StringVar(&runnerRotateRef, "runner", "",
		"Runner whose token is rotated, by NAME or id (picked from a list on a terminal when omitted)")
	addDryRunFlag(runnerRotateTokenCmd)
	runnerCmd.AddCommand(runnerRotateTokenCmd)
}
