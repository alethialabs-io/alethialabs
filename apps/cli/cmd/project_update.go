// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// projectUpdateLong is the help of `project update`.
const projectUpdateLong = `Change a project's own switches. Today there is one: --rescan-on-push.

With re-scan on push on, a push to one of the project's source repositories scans that repository
again. When the stack the scan finds has changed, Alethia opens a re-scan pull request against the
project's alethia.yaml with the components the new stack needs. It is a separate pull request
from the one your own edits open, and both can be open at once.

Re-scan on push works only for a project managed from git (its alethia.yaml), and it never runs
on the Hobby plan, whatever this switch says. It is off until you turn it on.

Pass --rescan-on-push to turn it on, or --rescan-on-push=false to turn it off. Omit it on a
terminal and you are asked. --dry-run checks the input and prints the request without sending it.`

// rescanOnPushFlag is the flag `project update` takes, named once so the refusal and the replay
// line cannot drift from the flag itself.
const rescanOnPushFlag = "--rescan-on-push"

var projectUpdateCmd = &cobra.Command{
	Use:   "update [name]",
	Short: "Change a project's switches, such as re-scan on push",
	Long:  projectUpdateLong,
	Args:  cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProjectUpdateCmd(cmd, args); err != nil {
			fail(err)
		}
	},
}

// projectUpdateRef resolves which project `project update` changes: the argument, --project, or
// the picker. Naming it twice is refused, because the two could disagree and one would be ignored.
func projectUpdateRef(cmd *cobra.Command, args []string, ask func() (string, error)) (string, error) {
	flag, _ := cmd.Flags().GetString("project")
	flag = strings.TrimSpace(flag)
	arg := ""
	if len(args) == 1 {
		arg = strings.TrimSpace(args[0])
	}
	switch {
	case arg != "" && flag != "":
		return "", refusal(clierr.CodeInvalidUsage, "",
			"the project is named twice, as the argument %q and as --project %q: pass one", arg, flag)
	case arg != "":
		return arg, nil
	case flag != "":
		return flag, nil
	}
	ref, err := ask()
	return ref, flagRequired(err, "the project (the argument, or --project)", "alethia project list")
}

// rescanChoiceOn and rescanChoiceOff are the two answers of the re-scan question.
const (
	rescanChoiceOn  = "on"
	rescanChoiceOff = "off"
)

// projectUpdateFormGroups builds the re-scan question, seeded from choice. It is separated from the
// run so the question can be asserted without a terminal. A Select and not a Confirm: this is the
// value the command takes, not an "are you sure".
func projectUpdateFormGroups(choice *string) []*huh.Group {
	return []*huh.Group{
		huh.NewGroup(
			huh.NewSelect[string]().
				Title("Re-scan on push").
				Description("Scan a source repository again after each push, and open a re-scan pull request when its stack changed. Git-managed projects only; never on the Hobby plan").
				Options(
					huh.NewOption("On", rescanChoiceOn),
					huh.NewOption("Off", rescanChoiceOff),
				).
				Value(choice),
		),
	}
}

// askRescanOnPush is the re-scan question as a seam, so the run can be driven with an answer a
// stubbed huh form cannot supply. The default is promptRescanOnPush — the real form.
var askRescanOnPush = promptRescanOnPush

// promptRescanOnPush asks whether re-scan on push should be on.
func promptRescanOnPush() (bool, error) {
	if err := requireInteractiveForm(); err != nil {
		return false, err
	}
	choice := rescanChoiceOff
	if err := runHuhForm(projectUpdateFormGroups(&choice)...); err != nil {
		return false, err
	}
	return choice == rescanChoiceOn, nil
}

// resolveRescanOnPush decides the switch's new value: the flag when the caller said it, otherwise
// the question. It reports whether it asked. With nothing to ask, the refusal names the flag.
func resolveRescanOnPush(changed, value bool, ask func() (bool, error)) (bool, bool, error) {
	if changed {
		return value, false, nil
	}
	if !promptsEnabled() {
		return false, false, refusal(clierr.CodeInputRequired, "",
			"%s is required here: pass %s to turn re-scan on push on or %s=false to turn it off (nothing can ask: --no-input, stdin is not a terminal, or stderr is redirected)",
			rescanOnPushFlag, rescanOnPushFlag, rescanOnPushFlag)
	}
	on, err := ask()
	if err != nil {
		return false, false, flagRequired(err, rescanOnPushFlag, "")
	}
	return on, true, nil
}

// runProjectUpdateCmd is the command body: resolve the project and the value, then change it.
func runProjectUpdateCmd(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := projectUpdateRef(cmd, args, func() (string, error) { return promptProjectRef(token) })
	if err != nil {
		return err
	}
	value, _ := cmd.Flags().GetBool("rescan-on-push")
	on, asked, err := resolveRescanOnPush(cmd.Flags().Changed("rescan-on-push"), value, askRescanOnPush)
	if err != nil {
		return err
	}
	if err := runProjectUpdate(api.NewClient(token), printerFor(cmd), project, on, cmdmeta.DryRunRequested(cmd)); err != nil {
		return fmt.Errorf("failed to update project: %w", err)
	}
	printReplay(printer.Err, outputFormat(cmd), asked, projectUpdateReplayArgs(project, on)...)
	return nil
}

// projectUpdateReplayArgs renders the `project update` that would have produced this result.
func projectUpdateReplayArgs(project string, on bool) []string {
	flag := rescanOnPushFlag
	if !on {
		flag += "=false"
	}
	return []string{"alethia", "project", "update", project, flag}
}

// projectUpdateRequest is what `project update` sends, as the dry run reports it.
type projectUpdateRequest struct {
	Project      string `json:"project"`
	RescanOnPush bool   `json:"rescan_on_push"`
}

// onOff renders the switch for a person.
func onOff(on bool) string {
	if on {
		return "on"
	}
	return "off"
}

// runProjectUpdate changes the project's switch and reports it as stored. On a dry run nothing is
// sent and the result carries the request.
func runProjectUpdate(c apiClient, p *Printer, project string, on bool, dryRun bool) error {
	if dryRun {
		request := projectUpdateRequest{Project: project, RescanOnPush: on}
		return p.Result(MutationResult{
			ID: project, Kind: "project", Action: ResultUpdated, DryRun: true,
			Object: map[string]projectUpdateRequest{"request": request},
		}, func(w io.Writer) {
			fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Would turn re-scan on push %s for %s. Nothing was sent.", onOff(on), project)))
		})
	}
	settings, err := c.UpdateProjectSwitches(project, on)
	if err != nil {
		return err
	}
	return p.Result(MutationResult{ID: settings.ProjectID, Kind: "project", Action: ResultUpdated, Object: settings},
		func(w io.Writer) {
			fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Re-scan on push is %s for %s", onOff(settings.RescanOnPush), project)))
		})
}

func init() {
	addDryRunFlag(projectUpdateCmd)
	projectUpdateCmd.Flags().String("project", "", "Project to change, by name or id (the same as the argument; asked for on a terminal when omitted)")
	projectUpdateCmd.Flags().Bool("rescan-on-push", false, "Re-scan a source repository after each push and open a re-scan pull request when its stack changed (--rescan-on-push=false turns it off)")
	projectCmd.AddCommand(projectUpdateCmd)
}
