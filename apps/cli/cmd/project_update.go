// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// projectUpdateLong is the help of `project update`.
const projectUpdateLong = `Change a project's own switches: re-scan on push, where its design lives, and which
environments are planned on a pull request.

With re-scan on push on, a push to one of the project's source repositories scans that repository
again. When the stack the scan finds has changed, Alethia opens a re-scan pull request against the
project's alethia.yaml with the components the new stack needs. It is a separate pull request
from the one your own edits open, and both can be open at once.

Re-scan on push works only for a project managed from git (its alethia.yaml), and it never runs
on the Hobby plan, whatever this switch says. It is off until you turn it on.

Pass --rescan-on-push to turn it on, or --rescan-on-push=false to turn it off. Omit every flag on a
terminal and you are asked about re-scan on push.

--manage-in git moves the design into a file in a repository: --repo names it (owner/name, a
repository the Alethia app is installed on), --branch and --path say where the file goes (main
and alethia.yaml unless you say otherwise). Alethia opens a pull request that adds the file. The
project stays managed in the console until that pull request merges and its first sync plans no
change; then edits become pull requests against the file. Omit --repo on a terminal and you are
asked for all three.

--cancel-switch cancels a switch to git that is still waiting: it closes the pull request if it is
open and forgets the repository. --manage-in ui moves a git-managed project back to the console.
It needs an organization owner and a confirmation (--yes from a script); the file stays in the
repository and is no longer read.

--pr-plan-environments limits which environments get a candidate plan on a pull request to the
design file: a comma-separated list of environment names (from alethia project env list), or all.
Every other environment the pull request changes is skipped there, and the "Alethia plan" check
and the plan comment name it as skipped by this setting; it is planned after the merge. By default
every changed environment is planned. A name the project does not have is refused.

Pass one of --rescan-on-push, --manage-in, --cancel-switch or --pr-plan-environments. --dry-run
checks the input and prints the request without sending it.`

// rescanOnPushFlag is the flag `project update` takes, named once so the refusal and the replay
// line cannot drift from the flag itself.
const rescanOnPushFlag = "--rescan-on-push"

// The management-mode flags of `project update` (#8485), named once for the same reason.
const (
	manageInFlag     = "--manage-in"
	repoFlag         = "--repo"
	branchFlag       = "--branch"
	pathFlag         = "--path"
	cancelSwitchFlag = "--cancel-switch"
)

// prPlanEnvironmentsFlag is the flag of the pull-request plan setting (#8483), named once so the
// refusals cannot drift from the flag itself.
const prPlanEnvironmentsFlag = "--pr-plan-environments"

// The values --manage-in takes.
const (
	manageInGit = "git"
	manageInUI  = "ui"
)

// The defaults of --branch and --path: where a design file goes unless the caller says otherwise.
const (
	defaultDesignBranch = "main"
	defaultDesignPath   = "alethia.yaml"
)

// projectUpdateYes is the --yes opt-in that confirms --manage-in ui without a prompt.
var projectUpdateYes bool

var projectUpdateCmd = &cobra.Command{
	Use:   "update [name]",
	Short: "Change a project's switches: re-scan on push, where its design lives, or what plans on a pull request",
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

// projectUpdateOp is the one change a `project update` run makes.
type projectUpdateOp int

const (
	opRescan projectUpdateOp = iota
	opManageGit
	opManageUI
	opCancelSwitch
	opPlanEnvironments
)

// projectUpdateOpOf decides which change the flags ask for. At most one of --rescan-on-push,
// --manage-in, --cancel-switch and --pr-plan-environments, because one run that both switched a
// project to git and turned a switch off would leave the caller unsure which one failed. --repo,
// --branch and --path only mean something with --manage-in git, so they are refused anywhere else
// rather than ignored.
func projectUpdateOpOf(rescanChanged bool, manageIn string, cancel, targetFlags, planEnvironments bool) (projectUpdateOp, error) {
	chosen := 0
	for _, on := range []bool{rescanChanged, manageIn != "", cancel, planEnvironments} {
		if on {
			chosen++
		}
	}
	if chosen > 1 {
		return 0, refusal(clierr.CodeInvalidUsage, "",
			"pass one of %s, %s, %s or %s in one run", rescanOnPushFlag, manageInFlag, cancelSwitchFlag, prPlanEnvironmentsFlag)
	}
	if targetFlags && manageIn != manageInGit {
		return 0, refusal(clierr.CodeInvalidUsage, "",
			"%s, %s and %s go with %s %s", repoFlag, branchFlag, pathFlag, manageInFlag, manageInGit)
	}
	switch {
	case planEnvironments:
		return opPlanEnvironments, nil
	case cancel:
		return opCancelSwitch, nil
	case manageIn == manageInGit:
		return opManageGit, nil
	case manageIn == manageInUI:
		return opManageUI, nil
	case manageIn != "":
		return 0, refusal(clierr.CodeInvalidFlag, "",
			"%s takes %s or %s, not %q", manageInFlag, manageInGit, manageInUI, manageIn)
	}
	return opRescan, nil
}

// runProjectUpdateCmd is the command body: resolve the project and the change, then make it.
func runProjectUpdateCmd(cmd *cobra.Command, args []string) error {
	manageIn, _ := cmd.Flags().GetString("manage-in")
	cancel, _ := cmd.Flags().GetBool("cancel-switch")
	targetFlags := cmd.Flags().Changed("repo") || cmd.Flags().Changed("branch") || cmd.Flags().Changed("path")
	planChanged := cmd.Flags().Changed("pr-plan-environments")
	op, err := projectUpdateOpOf(cmd.Flags().Changed("rescan-on-push"), strings.TrimSpace(manageIn), cancel, targetFlags, planChanged)
	if err != nil {
		return err
	}
	var planNames []string
	if planChanged {
		raw, _ := cmd.Flags().GetString("pr-plan-environments")
		if planNames, err = parsePlanEnvironments(raw); err != nil {
			return err
		}
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := projectUpdateRef(cmd, args, func() (string, error) { return promptProjectRef(token) })
	if err != nil {
		return err
	}
	dryRun := cmdmeta.DryRunRequested(cmd)
	client := api.NewClient(token)
	switch op {
	case opManageGit:
		repo, _ := cmd.Flags().GetString("repo")
		branch, _ := cmd.Flags().GetString("branch")
		path, _ := cmd.Flags().GetString("path")
		target, asked, err := resolveGitTarget(gitTarget{Repo: strings.TrimSpace(repo), Branch: strings.TrimSpace(branch), Path: strings.TrimSpace(path)}, askGitTarget)
		if err != nil {
			return err
		}
		change := api.ManagementChange{Action: "switch_to_git", Repository: target.Repo, Branch: target.Branch, Path: target.Path}
		if err := runProjectManagement(client, printerFor(cmd), project, change, dryRun); err != nil {
			return fmt.Errorf("failed to update project: %w", err)
		}
		printReplay(printer.Err, outputFormat(cmd), asked, "alethia", "project", "update", project,
			manageInFlag, manageInGit, repoFlag, target.Repo, branchFlag, target.Branch, pathFlag, target.Path)
		return nil
	case opManageUI:
		if !dryRun {
			ok, err := confirmOrRefuse(projectUpdateYes, "Manage "+project+" in the console again?",
				"Its design file stays in the repository and is no longer read; edits write the project directly again. Needs an organization owner.")
			if err != nil {
				return err
			}
			if !ok {
				fmt.Fprintln(printer.Err, ui.MutedStyle.Render("Nothing was changed."))
				return nil
			}
		}
		yes := true
		if err := runProjectManagement(client, printerFor(cmd), project, api.ManagementChange{Action: "switch_to_ui", Confirm: &yes}, dryRun); err != nil {
			return fmt.Errorf("failed to update project: %w", err)
		}
		printReplay(printer.Err, outputFormat(cmd), !projectUpdateYes && !dryRun, "alethia", "project", "update", project, manageInFlag, manageInUI, "--yes")
		return nil
	case opCancelSwitch:
		if err := runProjectManagement(client, printerFor(cmd), project, api.ManagementChange{Action: "cancel_switch"}, dryRun); err != nil {
			return fmt.Errorf("failed to update project: %w", err)
		}
		return nil
	case opPlanEnvironments:
		if err := runProjectPlanEnvironments(client, printerFor(cmd), project, planNames, dryRun); err != nil {
			return fmt.Errorf("failed to update project: %w", err)
		}
		return nil
	case opRescan:
		// Below: the re-scan switch, the command's original change.
	}
	value, _ := cmd.Flags().GetBool("rescan-on-push")
	on, asked, err := resolveRescanOnPush(cmd.Flags().Changed("rescan-on-push"), value, askRescanOnPush)
	if err != nil {
		return err
	}
	if err := runProjectUpdate(client, printerFor(cmd), project, on, dryRun); err != nil {
		return fmt.Errorf("failed to update project: %w", err)
	}
	printReplay(printer.Err, outputFormat(cmd), asked, projectUpdateReplayArgs(project, on)...)
	return nil
}

// gitTarget is where a design file goes on a switch to git: a repository (owner/name), a branch and
// a path.
type gitTarget struct {
	Repo   string
	Branch string
	Path   string
}

// requiredInput is the validator of a form field that cannot be left empty; what names the field.
func requiredInput(what string) func(string) error {
	return func(v string) error {
		if strings.TrimSpace(v) == "" {
			return fmt.Errorf("%s is required", what)
		}
		return nil
	}
}

// projectManageGitFormGroups builds the three questions of a switch to git, seeded from target. It
// is separated from the run so the questions can be asserted without a terminal.
func projectManageGitFormGroups(target *gitTarget) []*huh.Group {
	required := requiredInput
	return []*huh.Group{
		huh.NewGroup(
			huh.NewInput().
				Title("Repository").
				Description("owner/name of a repository the Alethia app is installed on").
				Validate(required("the repository")).
				Value(&target.Repo),
			huh.NewInput().
				Title("Branch").
				Description("The branch the design file lives on; pull requests merge into it").
				Validate(required("the branch")).
				Value(&target.Branch),
			huh.NewInput().
				Title("Path").
				Description("The design file's path in the repository").
				Validate(required("the path")).
				Value(&target.Path),
		),
	}
}

// askGitTarget is the switch-to-git questions as a seam, so the run can be driven with answers a
// stubbed huh form cannot supply. The default is promptGitTarget — the real form.
var askGitTarget = promptGitTarget

// promptGitTarget asks where the design file goes, seeded from seed.
func promptGitTarget(seed gitTarget) (gitTarget, error) {
	if err := requireInteractiveForm(); err != nil {
		return gitTarget{}, err
	}
	target := seed
	if err := runHuhForm(projectManageGitFormGroups(&target)...); err != nil {
		return gitTarget{}, err
	}
	return gitTarget{Repo: strings.TrimSpace(target.Repo), Branch: strings.TrimSpace(target.Branch), Path: strings.TrimSpace(target.Path)}, nil
}

// resolveGitTarget decides where the design file goes: the flags when --repo was given (the branch
// and path falling back to their defaults), otherwise the questions, seeded with whatever was given.
// It reports whether it asked. With nothing to ask, the refusal names --repo.
func resolveGitTarget(flags gitTarget, ask func(gitTarget) (gitTarget, error)) (gitTarget, bool, error) {
	if flags.Branch == "" {
		flags.Branch = defaultDesignBranch
	}
	if flags.Path == "" {
		flags.Path = defaultDesignPath
	}
	if flags.Repo != "" {
		return flags, false, nil
	}
	if !promptsEnabled() {
		return gitTarget{}, false, refusal(clierr.CodeInputRequired, "",
			"%s is required with %s %s: pass %s owner/name (and %s, %s when they are not %s and %s); nothing can ask for it (--no-input, stdin is not a terminal, or stderr is redirected)",
			repoFlag, manageInFlag, manageInGit, repoFlag, branchFlag, pathFlag, defaultDesignBranch, defaultDesignPath)
	}
	target, err := ask(flags)
	if err != nil {
		return gitTarget{}, false, flagRequired(err, repoFlag, "")
	}
	if target.Repo == "" || target.Branch == "" || target.Path == "" {
		return gitTarget{}, false, refusal(clierr.CodeInputRequired, "", "%s, %s and %s are all required", repoFlag, branchFlag, pathFlag)
	}
	return target, true, nil
}

// projectManagementRequest is what a management change sends, as the dry run reports it.
type projectManagementRequest struct {
	Project string               `json:"project"`
	Change  api.ManagementChange `json:"change"`
}

// managementDryRunLine says what a management change would do, for the dry run.
func managementDryRunLine(project string, change api.ManagementChange) string {
	switch change.Action {
	case "switch_to_git":
		return fmt.Sprintf("Would start switching %s to git: %s on %s@%s. Nothing was sent.", project, change.Path, change.Repository, change.Branch)
	case "switch_to_ui":
		return fmt.Sprintf("Would manage %s in the console again. Nothing was sent.", project)
	default:
		return fmt.Sprintf("Would cancel the switch to git of %s. Nothing was sent.", project)
	}
}

// deref returns the value s points at, or "" for nil.
func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// managementResultLine says, for a person, what a management change came to.
func managementResultLine(project string, change api.ManagementChange, state *api.ProjectManagement) string {
	switch change.Action {
	case "switch_to_git":
		return fmt.Sprintf("Switching %s to git: Alethia opens a pull request adding %s to %s@%s. "+
			"The project switches when it merges and its first sync plans no change.",
			project, deref(state.Path), deref(state.Repository), deref(state.Branch))
	case "switch_to_ui":
		return fmt.Sprintf("%s is managed in the console again. Its design file stays in the repository and is no longer read.", project)
	}
	line := fmt.Sprintf("Cancelled the switch to git of %s.", project)
	if pr := state.CancelledPullRequest; pr != nil && pr.Number != nil {
		switch pr.Outcome {
		case "closed":
			line += fmt.Sprintf(" Closed pull request #%d.", *pr.Number)
		case "left_open":
			line += fmt.Sprintf(" Pull request #%d could not be closed: close it on GitHub.", *pr.Number)
		}
	}
	return line
}

// runProjectManagement sends one management change and reports the project's mode as stored. On a
// dry run nothing is sent and the result carries the request.
func runProjectManagement(c apiClient, p *Printer, project string, change api.ManagementChange, dryRun bool) error {
	if dryRun {
		return p.Result(MutationResult{
			ID: project, Kind: "project", Action: ResultUpdated, DryRun: true,
			Object: map[string]projectManagementRequest{"request": {Project: project, Change: change}},
		}, func(w io.Writer) {
			fmt.Fprintln(w, ui.MutedStyle.Render(managementDryRunLine(project, change)))
		})
	}
	state, err := c.UpdateProjectManagement(project, change)
	if err != nil {
		return err
	}
	return p.Result(MutationResult{ID: state.ProjectID, Kind: "project", Action: ResultUpdated, Object: state},
		func(w io.Writer) {
			fmt.Fprintln(w, ui.FormatSuccess(managementResultLine(project, change, state)))
		})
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

// parsePlanEnvironments reads --pr-plan-environments: "all" is nil (every changed environment), and
// anything else is a comma-separated list of environment names, trimmed, with a repeat counted once.
// An empty value is refused naming the flag, because "plan nothing" is not a value the setting takes.
func parsePlanEnvironments(raw string) ([]string, error) {
	value := strings.TrimSpace(raw)
	if strings.EqualFold(value, api.AllPlanEnvironments) {
		return nil, nil
	}
	names := []string{}
	for _, part := range strings.Split(value, ",") {
		name := strings.TrimSpace(part)
		if name == "" || slices.Contains(names, name) {
			continue
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return nil, refusal(clierr.CodeInvalidFlag, "",
			"%s takes environment names separated by commas (staging,dev), or %s; it was given no name",
			prPlanEnvironmentsFlag, api.AllPlanEnvironments)
	}
	return names, nil
}

// planEnvironmentsText says, for a person, which environments a setting plans on a pull request.
func planEnvironmentsText(names []string) string {
	if names == nil {
		return "every changed environment"
	}
	if len(names) == 0 {
		return "no environment (each one it named was deleted)"
	}
	return strings.Join(names, ", ")
}

// projectPlanEnvironmentsRequest is what --pr-plan-environments sends, as the dry run reports it:
// the names, or "all".
type projectPlanEnvironmentsRequest struct {
	Project            string `json:"project"`
	PrPlanEnvironments any    `json:"pr_plan_environments"`
}

// runProjectPlanEnvironments sets which environments are planned on a pull request (nil: all of the
// changed ones) and reports the setting as stored. On a dry run nothing is sent.
func runProjectPlanEnvironments(c apiClient, p *Printer, project string, names []string, dryRun bool) error {
	if dryRun {
		var value any = api.AllPlanEnvironments
		if names != nil {
			value = names
		}
		return p.Result(MutationResult{
			ID: project, Kind: "project", Action: ResultUpdated, DryRun: true,
			Object: map[string]projectPlanEnvironmentsRequest{"request": {Project: project, PrPlanEnvironments: value}},
		}, func(w io.Writer) {
			fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Would plan %s on pull requests of %s. Nothing was sent.", planEnvironmentsText(names), project)))
		})
	}
	settings, err := c.UpdatePrPlanEnvironments(project, names)
	if err != nil {
		return err
	}
	return p.Result(MutationResult{ID: settings.ProjectID, Kind: "project", Action: ResultUpdated, Object: settings},
		func(w io.Writer) {
			fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Pull requests of %s plan %s", project, planEnvironmentsText(settings.PrPlanEnvironments))))
		})
}

func init() {
	addDryRunFlag(projectUpdateCmd)
	projectUpdateCmd.Flags().String("project", "", "Project to change, by name or id (the same as the argument; asked for on a terminal when omitted)")
	projectUpdateCmd.Flags().Bool("rescan-on-push", false, "Re-scan a source repository after each push and open a re-scan pull request when its stack changed (--rescan-on-push=false turns it off)")
	projectUpdateCmd.Flags().String("manage-in", "", "Where the design lives: git (a file in a repository, from a pull request) or ui (the console)")
	projectUpdateCmd.Flags().String("repo", "", "With --manage-in git: the repository, owner/name (asked for on a terminal when omitted)")
	projectUpdateCmd.Flags().String("branch", "", "With --manage-in git: the branch the design file lives on (default main)")
	projectUpdateCmd.Flags().String("path", "", "With --manage-in git: the design file's path in the repository (default alethia.yaml)")
	projectUpdateCmd.Flags().String("pr-plan-environments", "", "Environments planned on a pull request: comma-separated names, or all (the default: every changed environment)")
	projectUpdateCmd.Flags().Bool("cancel-switch", false, "Cancel a switch to git that is still waiting: close its pull request and forget the repository")
	addYesFlag(projectUpdateCmd, &projectUpdateYes)
	projectCmd.AddCommand(projectUpdateCmd)
}
