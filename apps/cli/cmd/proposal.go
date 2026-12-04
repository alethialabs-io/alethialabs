// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia proposal show|accept|reject|place` — what a repository scan proposes for a project, read
// and decided from the terminal (#8730).
//
// The routes behind them (apps/console/app/api/cli/proposals) call the proposal server the board's
// overlay calls (apps/console/lib/proposals/server.ts): the same permission (edit on the project to
// decide or place), the same revision check and the same refusal codes. A terminal has no draft, so
// an accepted change is STAGED in the project on the server (founder ruling 2026-12-04) and nothing
// is applied: in a git-managed project `alethia changes open-pr` proposes what is staged as a pull
// request, and anywhere else it is applied as any staged change is.
//
// Every decision names the revision the CLI read a moment before, so a proposal that moved on in
// between (another person, the board, an agent) is refused `stale_revision` rather than decided on
// a version nobody looked at.

// proposalKind is the `kind` of a proposal mutation result.
const proposalKind = "proposal"

var proposalCmd = &cobra.Command{
	Use:   "proposal",
	Short: "Read and decide what a repository scan proposes for a project",
	Long: `A repository scan proposes components for a project: a database the code connects to, a cache, a
service for each Dockerfile. Each proposed change comes with the evidence for it and what it would
cost. You accept or reject each one. An accepted change is staged in the project, and nothing is
applied until you apply it or, in a git-managed project, merge its pull request.`,
}

var proposalShowCmd = &cobra.Command{
	Use:   "show",
	Short: "Show the proposal open on a project",
	Args:  cobra.NoArgs,
	Long: `Shows the proposal a repository scan left open on a project: still scanning, failed, or each
proposed change with its key, decision, confidence, evidence and monthly cost. It only reads; it
never scans again.

Name the project with --project; omit it on a terminal and you are asked which. With nobody to
ask, it is required (exit 9). --output json prints the whole proposal, with each change's settings.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProposalShowCmd(cmd); err != nil {
			fail(err)
		}
	},
}

var proposalAcceptCmd = &cobra.Command{
	Use:   "accept [KEY...]",
	Short: "Accept proposed changes and stage them",
	Long: `Accepts proposed changes, named by their keys (as proposal show lists them), or every undecided
change with --all. Each accepted change is staged in the project's default environment, or in the
one --env names. Nothing is applied.

All the changes named are accepted, or none is: a key the proposal does not have, or a proposal
that changed since it was read, refuses the whole command.

With no keys and no --all, a terminal asks which changes to accept. --dry-run names them and sends
nothing.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProposalDecideCmd(cmd, args, "accepted"); err != nil {
			fail(err)
		}
	},
}

var proposalRejectCmd = &cobra.Command{
	Use:   "reject [KEY...]",
	Short: "Reject proposed changes",
	Long: `Rejects proposed changes, named by their keys, or every undecided change with --all. A rejected
change is recorded as rejected and staged nowhere; rejecting one you accepted takes it back out of
the staged changes.

With no keys and no --all, a terminal asks which changes to reject. --dry-run names them and sends
nothing.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProposalDecideCmd(cmd, args, "rejected"); err != nil {
			fail(err)
		}
	},
}

var proposalPlaceCmd = &cobra.Command{
	Use:   "place",
	Short: "Price the proposal on another cloud account and region",
	Args:  cobra.NoArgs,
	Long: `Places the proposal on another of your verified cloud accounts and a region, and prices every
change again for it. Decisions already taken are kept. Nothing is scanned again.

Name the account with --account (its id or its label) and the region with --region. On a terminal,
leave either out and you are asked.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProposalPlaceCmd(cmd); err != nil {
			fail(err)
		}
	},
}

// proposalClient is the slice of the API client the proposal commands use, so their bodies run
// against a fake.
type proposalClient interface {
	GetProjectProposal(project string) (*api.Proposal, error)
	DecideProposal(req api.ProposalDecisionRequest) (*api.ProposalDecisionResult, error)
	PlaceProposal(req api.ProposalPlacementRequest) (*api.Proposal, error)
}

// cloudAccountLister lists the caller's cloud accounts, for `proposal place --account`.
type cloudAccountLister interface {
	GetCloudIdentities() ([]api.CloudIdentity, error)
}

// ── show ────────────────────────────────────────────────────────────────────────────────────

// runProposalShowCmd is `proposal show` from the command line to the printed proposal.
func runProposalShowCmd(cmd *cobra.Command) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := byoProject(cmd, token, interactiveTable(cmd))
	if err != nil {
		return err
	}
	return runProposalShow(api.NewClient(token), resultPrinter(cmd), project)
}

// proposalColumns are the columns of a proposal's change table.
var proposalColumns = []string{"Key", "Op", "Decision", "Confidence", "Evidence", "Monthly"}

// proposalRows projects a proposal's changes into table cells. A machine gets plain numbers; a
// person gets the confidence as a percentage and the cost with its currency.
func proposalRows(changes []api.ProposalChange, outFmt string) [][]string {
	rows := make([][]string, len(changes))
	for i, c := range changes {
		confidence := strconv.FormatFloat(c.Confidence, 'f', -1, 64)
		evidence := fmt.Sprintf("%d/%d", c.VerifiedReasons, c.Reasons)
		monthly := ""
		if c.MonthlyCost != nil {
			monthly = strconv.FormatFloat(*c.MonthlyCost, 'f', 2, 64)
		}
		if ui.HumanReadable(outFmt) {
			confidence = fmt.Sprintf("%.0f%%", c.Confidence*100)
			evidence = fmt.Sprintf("%d of %d found", c.VerifiedReasons, c.Reasons)
			if c.MonthlyCost == nil {
				monthly = ui.SymbolDash
			} else {
				monthly = "$" + monthly
			}
		}
		rows[i] = []string{c.Key, c.Op, c.Decision, confidence, evidence, monthly}
	}
	return rows
}

// runProposalShow reads and prints the proposal open on project.
func runProposalShow(c proposalClient, p *Printer, project string) error {
	view, err := c.GetProjectProposal(project)
	if err != nil {
		return notFoundHint(err, "alethia project list")
	}
	if view == nil {
		return errNoRecord("proposal read")
	}
	switch p.Format {
	case ui.FormatJSON:
		return ui.RenderJSON(p.Out, view)
	case ui.FormatCSV:
		return ui.Render(p.Out, ui.FormatCSV, ui.TableSpec{Columns: proposalColumns, Rows: proposalRows(view.Changes, ui.FormatCSV)}, view.Changes)
	}
	renderProposal(p.Out, view)
	return nil
}

// renderProposal is the person's reading of a proposal.
func renderProposal(w io.Writer, view *api.Proposal) {
	switch view.State {
	case api.ProposalStateNone:
		fmt.Fprintln(w, ui.MutedStyle.Render("No proposal is open on this project. Scan a repository to get one."))
		return
	case api.ProposalStateScanning:
		pending := 0
		if view.PendingScans != nil {
			pending = *view.PendingScans
		}
		fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("The scan is still running (%d to finish). Run this again in a moment.", pending)))
		return
	case api.ProposalStateFailed:
		failure := "The scan did not finish."
		if view.Failure != nil {
			failure = *view.Failure
		}
		fmt.Fprintln(w, ui.FormatError(failure))
		return
	}
	where := "not placed on a cloud account yet, so it has no cost"
	if view.Placement != nil {
		where = fmt.Sprintf("priced on %s, %s", view.Placement.Provider, view.Placement.Region)
	}
	revision := 0
	if view.Revision != nil {
		revision = *view.Revision
	}
	fmt.Fprintf(w, "Proposal at revision %d, %s.\n\n", revision, where)
	_ = ui.Render(w, ui.FormatTable, ui.TableSpec{Columns: proposalColumns, Rows: proposalRows(view.Changes, ui.FormatTable)}, view.Changes)
	if len(undecidedKeys(view.Changes)) > 0 {
		fmt.Fprintln(w, ui.MutedStyle.Render("\nAccept a change with `alethia proposal accept KEY`, or every undecided one with --all."))
	}
}

// ── accept / reject ─────────────────────────────────────────────────────────────────────────

// undecidedKeys are the keys of the changes nobody has decided.
func undecidedKeys(changes []api.ProposalChange) []string {
	var keys []string
	for _, c := range changes {
		if c.Decision == "pending" {
			keys = append(keys, c.Key)
		}
	}
	return keys
}

// decisionVerb is how a decision reads in a sentence.
func decisionVerb(decision string) string {
	if decision == "rejected" {
		return "reject"
	}
	return "accept"
}

// runProposalDecideCmd is `proposal accept` or `proposal reject` from the command line to the
// printed result.
func runProposalDecideCmd(cmd *cobra.Command, args []string, decision string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	p := resultPrinter(cmd)
	project, err := byoProject(cmd, token, interactiveTable(cmd))
	if err != nil {
		return err
	}
	all, _ := cmd.Flags().GetBool("all")
	env, _ := cmd.Flags().GetString("env")
	client := api.NewClient(token)
	in := proposalDecideInput{
		Project: project, Keys: args, All: all, Env: env, Decision: decision,
		DryRun: cmdmeta.DryRunRequested(cmd), Pick: promptProposalKeys,
	}
	if in.DryRun {
		return runProposalDecide(client, p, in)
	}
	var runErr error
	runSpinner("Deciding on the proposal...", func() { runErr = runProposalDecide(client, p, in) })
	return runErr
}

// proposalKeyPicker asks which of the undecided changes to decide; it is the interactive form.
type proposalKeyPicker func(changes []api.ProposalChange, decision string) ([]string, error)

// proposalDecideInput is what `accept` and `reject` act on.
type proposalDecideInput struct {
	Project  string
	Keys     []string
	All      bool
	Env      string
	Decision string
	DryRun   bool
	Pick     proposalKeyPicker
}

// proposalDecisionPlan is the request a decision sends, as a dry run reports it.
type proposalDecisionPlan struct {
	Project     string   `json:"project"`
	Revision    int      `json:"revision"`
	Decision    string   `json:"decision"`
	Keys        []string `json:"keys"`
	Environment string   `json:"environment,omitempty"`
}

// runProposalDecide reads the proposal, settles which changes to decide, and decides them at the
// revision it read.
func runProposalDecide(c proposalClient, p *Printer, in proposalDecideInput) error {
	verb := decisionVerb(in.Decision)
	if in.All && len(in.Keys) > 0 {
		return refusal(clierr.CodeInvalidUsage, "",
			"name the changes to %s or pass --all, not both", verb)
	}
	view, err := c.GetProjectProposal(in.Project)
	if err != nil {
		return notFoundHint(err, "alethia project list")
	}
	if view == nil {
		return errNoRecord("proposal read")
	}
	if view.State != api.ProposalStateReady || view.Revision == nil {
		return refusal(clierr.CodeConflict, "alethia proposal show --project "+in.Project,
			"the proposal has no changes to %s (it is %s)", verb, view.State)
	}
	keys := in.Keys
	switch {
	case in.All:
		keys = undecidedKeys(view.Changes)
		if len(keys) == 0 {
			return refusal(clierr.CodeConflict, "alethia proposal show --project "+in.Project,
				"every change of the proposal is already decided")
		}
	case len(keys) == 0:
		undecided := view.Changes[:0:0]
		for _, ch := range view.Changes {
			if ch.Decision == "pending" {
				undecided = append(undecided, ch)
			}
		}
		if len(undecided) == 0 {
			return refusal(clierr.CodeConflict, "alethia proposal show --project "+in.Project,
				"every change of the proposal is already decided")
		}
		keys, err = in.Pick(undecided, in.Decision)
		if err != nil {
			return flagRequired(err, "the keys of the changes (or --all)", "alethia proposal show --project "+in.Project)
		}
		if len(keys) == 0 {
			return refusal(clierr.CodeInvalidUsage, "", "no change was chosen, so nothing was decided")
		}
	}

	if in.DryRun {
		return printDryRun(p, MutationResult{
			ID: ptrOrEmpty(view.ProposalID), Kind: proposalKind, Action: ResultUpdated,
			Object: plannedRequest{Request: proposalDecisionPlan{
				Project: in.Project, Revision: *view.Revision, Decision: in.Decision, Keys: keys, Environment: in.Env,
			}},
		}, fmt.Sprintf("Would %s %s", verb, strings.Join(keys, ", ")))
	}

	decisions := make([]api.ProposalDecision, len(keys))
	for i, k := range keys {
		decisions[i] = api.ProposalDecision{Key: k, Decision: in.Decision}
	}
	got, err := c.DecideProposal(api.ProposalDecisionRequest{
		Project: in.Project, Revision: *view.Revision, Decisions: decisions, Environment: in.Env,
	})
	if err != nil {
		return notFoundHint(err, "alethia proposal show --project "+in.Project)
	}
	if got == nil {
		return errNoRecord("decision")
	}
	result := MutationResult{ID: got.ProposalID, Kind: proposalKind, Action: ResultUpdated, Object: got}
	return p.Result(result, func(w io.Writer) { renderProposalDecision(w, in, keys, got) })
}

// renderProposalDecision is the person's reading of a decision.
func renderProposalDecision(w io.Writer, in proposalDecideInput, keys []string, got *api.ProposalDecisionResult) {
	noun := "change"
	if len(keys) != 1 {
		noun = "changes"
	}
	past := "Accepted"
	if in.Decision == "rejected" {
		past = "Rejected"
	}
	fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("%s %d %s: %s", past, len(keys), noun, strings.Join(keys, ", "))))
	if len(got.Staged) > 0 {
		fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Staged %d, nothing applied. In a git-managed project, "+
			"`alethia changes open-pr --project %s` proposes them as a pull request.", len(got.Staged), in.Project)))
	}
	if len(got.Unstaged) > 0 {
		fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Took %d back out of the staged changes.", len(got.Unstaged))))
	}
}

// promptProposalKeys asks which undecided changes to decide, all of them preselected.
func promptProposalKeys(changes []api.ProposalChange, decision string) ([]string, error) {
	if err := requireInteractiveForm(); err != nil {
		return nil, err
	}
	options := make([]huh.Option[string], len(changes))
	chosen := make([]string, 0, len(changes))
	for i, c := range changes {
		label := fmt.Sprintf("%s (%s, %.0f%% confidence)", c.Key, strings.ToLower(c.Op), c.Confidence*100)
		options[i] = huh.NewOption(label, c.Key).Selected(true)
		chosen = append(chosen, c.Key)
	}
	err := runHuhForm(huh.NewGroup(
		huh.NewMultiSelect[string]().
			Title("Which changes should be " + decision + "?").
			Description("Space toggles a change; enter confirms").
			Options(options...).
			Value(&chosen),
	))
	return chosen, err
}

// ── place ───────────────────────────────────────────────────────────────────────────────────

// runProposalPlaceCmd is `proposal place` from the command line to the printed proposal.
func runProposalPlaceCmd(cmd *cobra.Command) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	p := resultPrinter(cmd)
	project, err := byoProject(cmd, token, interactiveTable(cmd))
	if err != nil {
		return err
	}
	account, _ := cmd.Flags().GetString("account")
	region, _ := cmd.Flags().GetString("region")
	client := api.NewClient(token)
	in := proposalPlaceInput{
		Project: project, Account: account, Region: region, DryRun: cmdmeta.DryRunRequested(cmd),
		PickAccount: promptProposalAccount, AskRegion: promptProposalRegion,
	}
	if in.DryRun {
		return runProposalPlace(client, client, p, in)
	}
	var runErr error
	runSpinner("Placing the proposal...", func() { runErr = runProposalPlace(client, client, p, in) })
	return runErr
}

// proposalPlaceInput is what `place` acts on, with the forms that ask for what was left out.
type proposalPlaceInput struct {
	Project     string
	Account     string
	Region      string
	DryRun      bool
	PickAccount func(accounts []api.CloudIdentity) (string, error)
	AskRegion   func(provider string) (string, error)
}

// proposalPlacementPlan is the request a placement sends, as a dry run reports it.
type proposalPlacementPlan struct {
	Project    string `json:"project"`
	Revision   int    `json:"revision"`
	IdentityID string `json:"identity_id"`
	Region     string `json:"region"`
}

// resolveProposalAccount finds the cloud account `ref` names, by id or by label.
func resolveProposalAccount(accounts []api.CloudIdentity, ref string) (api.CloudIdentity, error) {
	for _, a := range accounts {
		if a.ID == ref {
			return a, nil
		}
	}
	var byLabel []api.CloudIdentity
	for _, a := range accounts {
		if a.Label == ref {
			byLabel = append(byLabel, a)
		}
	}
	switch len(byLabel) {
	case 1:
		return byLabel[0], nil
	case 0:
		return api.CloudIdentity{}, refusal(clierr.CodeNotFound, "alethia connector list",
			"no cloud account is named %q", ref)
	default:
		return api.CloudIdentity{}, refusal(clierr.CodeInvalidUsage, "alethia connector list",
			"%d cloud accounts are labelled %q: name one by its id", len(byLabel), ref)
	}
}

// runProposalPlace settles the account and region, and places the proposal at the revision it read.
func runProposalPlace(c proposalClient, accounts cloudAccountLister, p *Printer, in proposalPlaceInput) error {
	view, err := c.GetProjectProposal(in.Project)
	if err != nil {
		return notFoundHint(err, "alethia project list")
	}
	if view == nil {
		return errNoRecord("proposal read")
	}
	if view.State != api.ProposalStateReady || view.Revision == nil {
		return refusal(clierr.CodeConflict, "alethia proposal show --project "+in.Project,
			"the proposal has no changes to place yet (it is %s)", view.State)
	}
	list, err := accounts.GetCloudIdentities()
	if err != nil {
		return err
	}
	ref := in.Account
	if ref == "" {
		if len(list) == 0 {
			return refusal(clierr.CodeNotFound, "alethia connector list", "you have no cloud account to place the proposal on")
		}
		ref, err = in.PickAccount(list)
		if err != nil {
			return flagRequired(err, "--account", "alethia connector list")
		}
	}
	account, err := resolveProposalAccount(list, ref)
	if err != nil {
		return err
	}
	region := in.Region
	if region == "" {
		region, err = in.AskRegion(account.Provider)
		if err != nil {
			return flagRequired(err, "--region", "")
		}
		if region == "" {
			return refusal(clierr.CodeInvalidUsage, "", "a region is required to place the proposal")
		}
	}

	req := api.ProposalPlacementRequest{Project: in.Project, Revision: *view.Revision, IdentityID: account.ID, Region: region}
	if in.DryRun {
		return printDryRun(p, MutationResult{
			ID: ptrOrEmpty(view.ProposalID), Kind: proposalKind, Action: ResultUpdated,
			Object: plannedRequest{Request: proposalPlacementPlan(req)},
		}, fmt.Sprintf("Would place the proposal on %s in %s", account.Label, region))
	}
	got, err := c.PlaceProposal(req)
	if err != nil {
		return notFoundHint(err, "alethia proposal show --project "+in.Project)
	}
	if got == nil {
		return errNoRecord("placement")
	}
	result := MutationResult{ID: ptrOrEmpty(got.ProposalID), Kind: proposalKind, Action: ResultUpdated, Object: got}
	return p.Result(result, func(w io.Writer) {
		fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf("Placed the proposal on %s in %s", account.Label, region)))
		renderProposal(w, got)
	})
}

// promptProposalAccount asks which cloud account to place the proposal on.
func promptProposalAccount(accounts []api.CloudIdentity) (string, error) {
	if err := requireInteractiveForm(); err != nil {
		return "", err
	}
	options := make([]huh.Option[string], len(accounts))
	for i, a := range accounts {
		options[i] = huh.NewOption(fmt.Sprintf("%s (%s)", a.Label, a.Provider), a.ID)
	}
	var id string
	err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which cloud account?").
			Description("The proposal is priced again for this account").
			Options(options...).
			Value(&id),
	))
	return id, err
}

// promptProposalRegion asks for the region to place the proposal in.
func promptProposalRegion(provider string) (string, error) {
	if err := requireInteractiveForm(); err != nil {
		return "", err
	}
	var region string
	err := runHuhForm(huh.NewGroup(
		huh.NewInput().
			Title("Which region?").
			Description("A " + provider + " region, for example the one the project runs in").
			Value(&region),
	))
	return strings.TrimSpace(region), err
}

func init() {
	proposalCmd.PersistentFlags().StringP("project", "p", "",
		"The project, by name or id; omit it on a terminal and you are asked")
	for _, c := range []*cobra.Command{proposalAcceptCmd, proposalRejectCmd} {
		c.Flags().Bool("all", false, "Decide every undecided change")
		c.Flags().Bool(cmdmeta.DryRunFlag, false, "Name the changes that would be decided, and send nothing")
	}
	proposalAcceptCmd.Flags().StringP("env", "e", "",
		"The environment to stage the accepted changes in (default: the project's default)")
	proposalPlaceCmd.Flags().String("account", "", "The cloud account, by id or label; omit it on a terminal and you are asked")
	proposalPlaceCmd.Flags().String("region", "", "The region; omit it on a terminal and you are asked")
	proposalPlaceCmd.Flags().Bool(cmdmeta.DryRunFlag, false, "Name the account and region, and send nothing")
	proposalCmd.AddCommand(proposalShowCmd, proposalAcceptCmd, proposalRejectCmd, proposalPlaceCmd)
	rootCmd.AddCommand(proposalCmd)
}
