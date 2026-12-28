// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// cloudAccountNameMax is the longest name the console accepts for a cloud account.
const cloudAccountNameMax = 120

var connectorRenameCmd = &cobra.Command{
	Use:   "rename [provider|cloud-identity-id] [name]",
	Short: "Rename a cloud account",
	Long: `Give a connected cloud account a new name, as the console's rename does. The name is
how the account reads on the Connectors page; it is not the label a project names the
account by.

Name the account by its cloud or by its id, or omit both arguments for a picker and a
prompt. When more than one account is connected on a cloud, pass the id.`,
	Args: cobra.MaximumNArgs(2),
	Run: func(cmd *cobra.Command, args []string) {
		p := resultPrinter(cmd)
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		ref, name := "", ""
		if len(args) > 0 {
			ref = args[0]
		}
		if len(args) > 1 {
			name = args[1]
		}
		if err := runConnectorRename(p, api.NewClient(token), ref, name); err != nil {
			fail(err)
		}
	},
}

// cloudAccountRenamer is what `connector rename` needs of the control plane.
type cloudAccountRenamer interface {
	cloudIdentityLister
	RenameCloudAccount(id, name string) (*api.ConnectionRenamed, error)
}

// runConnectorRename resolves the account, takes the new name, and renames it.
func runConnectorRename(p *Printer, client cloudAccountRenamer, ref, name string) error {
	id, err := resolveCloudIdentityRef(client, ref)
	if err != nil {
		return err
	}
	name = strings.TrimSpace(name)
	if name == "" {
		if err := requireInteractiveForm(); err != nil {
			return inputRequiredError(err, "no name given: pass the new name as the second argument")
		}
		if err := runHuhForm(huh.NewGroup(
			huh.NewInput().Title("New name").Value(&name).Validate(validateCloudAccountName),
		)); err != nil {
			return formError(err)
		}
		name = strings.TrimSpace(name)
	}
	if err := validateCloudAccountName(name); err != nil {
		return clierr.New(clierr.CodeValidationFailed, err.Error())
	}

	var res *api.ConnectionRenamed
	runSpinner("Renaming...", func() { res, err = client.RenameCloudAccount(id, name) })
	// A 404 is the account not being one this caller can rename, or a control plane without the
	// route; both are answered the same way, with where to look.
	if routeMissing(err) {
		return refusal(clierr.CodeNotFound, "`alethia connector list --kind cloud` shows the accounts; an older control plane cannot rename one",
			"no cloud account %q to rename", id)
	}
	if err != nil {
		return err
	}
	if res == nil {
		return errNoRecord("rename")
	}
	return p.Result(MutationResult{ID: res.ID, Kind: kindCloudIdentity, Action: ResultUpdated, Object: res}, func(w io.Writer) {
		ui.SuccessTo(w, fmt.Sprintf("Renamed to %s", res.Name))
	})
}

// validateCloudAccountName holds a name to the console's rule: not empty, at most 120 characters.
func validateCloudAccountName(s string) error {
	s = strings.TrimSpace(s)
	if s == "" {
		return fmt.Errorf("name cannot be empty")
	}
	if utf8.RuneCountInString(s) > cloudAccountNameMax {
		return fmt.Errorf("keep the name under %d characters", cloudAccountNameMax)
	}
	return nil
}

func init() {
	connectorCmd.AddCommand(connectorRenameCmd)
}
