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
	"github.com/spf13/cobra"
)

// `alethia sso policy` — the enforced SSO policy from the CLI (#8657): whether members must sign in
// through the organization's identity provider, and the switch that turns it on and off.
//
// The route behind these (apps/console/app/api/cli/sso-policy) runs the console's own enforced-SSO
// read and switch as the token's caller, so the owner rule, the Enterprise entitlement, the
// verified-provider rule and the owners' email-code entry are the console's, and a refusal printed
// here is the console's sentence.

// govKindSsoPolicy is the `kind` of the subject the switch changes.
const govKindSsoPolicy = "sso_policy"

// ssoPolicyID is the `id` of the result: the policy is one per organization and has no id of its own.
const ssoPolicyID = "sso_policy"

// spCmdOn is the command that turns enforcement on, as a refusal names it.
const spCmdOn = "alethia sso policy on"

var ssoPolicyCmd = &cobra.Command{
	Use:   "policy",
	Short: "Show and switch enforced single sign-on",
	Long: `Show whether members must sign in through the organization's identity provider, and turn
that requirement on or off.

While it is enforced, a member's next request steps up to single sign-on, and a CLI login approved
by a browser session that did not sign in through one of the organization's verified providers is
refused. Owners always keep their email-code entry, so a broken identity provider cannot lock the
organization out.

Changes run the same checks as the console's setting: only an organization owner can change it,
the organization needs an Enterprise plan, and turning it on needs a provider with a verified
domain.`,
}

// ssoPolicyError returns err classified for the fatal path, with what to do next. A request the
// organization's sign-in policy refused names the console and `alethia login`; a caller who is not
// an owner is told who can change it.
func ssoPolicyError(err error) error {
	if err == nil {
		return nil
	}
	e := clierr.From(governanceError(err))
	switch e.Code {
	case signInPolicyCode:
		e.Message = "the organization's sign-in policy refused this request: complete sign-in in the console, " +
			"then run `alethia login` and approve it from that browser session"
		e.Hint = "alethia login"
	case clierr.CodeForbidden:
		e.Hint = "only an owner of the organization can change enforced single sign-on; `alethia whoami` shows your role"
	case clierr.CodePlanLimit:
		e.Hint = "enforced single sign-on needs an Enterprise plan, and without one the setting is read-only; " +
			"`alethia billing` shows the organization's plan"
	}
	return e
}

// ssoPolicyClientFor returns the control-plane client for the stored credentials.
func ssoPolicyClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// ── get ─────────────────────────────────────────────────────────────────────────────────────────

var ssoPolicyGetCmd = &cobra.Command{
	Use:   "get",
	Short: "Show whether single sign-on is enforced",
	Long: `Show whether members must sign in through the organization's identity provider, whether the
plan includes enforced single sign-on (without it the setting is read-only), whether you may
change it, and the providers and domains that are verified.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := ssoPolicyClientFor()
		if err != nil {
			fail(err)
		}
		if err := runSsoPolicyGet(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(ssoPolicyError(err))
		}
	},
}

// runSsoPolicyGet fetches the policy and prints it as a card.
func runSsoPolicyGet(c ssoPolicyClient, out io.Writer, format string) error {
	var policy *api.SsoPolicy
	var err error
	runSpinner("Fetching the enforced SSO policy...", func() { policy, err = c.GetSsoPolicy() })
	if err != nil {
		return err
	}
	if policy == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "Enforced single sign-on", ssoPolicyRows(policy, format), policy)
}

// ssoPolicyRows are the policy's fields as a card's rows.
func ssoPolicyRows(s *api.SsoPolicy, outFmt string) [][]string {
	return [][]string{
		{"Enforced", ui.Cell(outFmt, ui.WireBool(s.Enforced), ui.YesNo(s.Enforced))},
		{"Plan includes it", ui.Cell(outFmt, ui.WireBool(s.Entitled), ui.YesNo(s.Entitled))},
		{"Read-only", ui.Cell(outFmt, ui.WireBool(s.ReadOnly), ui.YesNo(s.ReadOnly))},
		{"You can change it", ui.Cell(outFmt, ui.WireBool(s.CanManage), ui.YesNo(s.CanManage))},
		{"Owners' email-code entry", ui.Cell(outFmt, ui.WireBool(s.OwnerEmailCodeBypass), "always kept")},
		{"Verified providers", strconv.Itoa(s.VerifiedProviders)},
		{"Verified domains", ui.OrDash(strings.Join(s.VerifiedDomains, ", "))},
	}
}

// ── on / off ────────────────────────────────────────────────────────────────────────────────────

// spOnFlags are `sso policy on`'s flag values.
var spOnFlags struct {
	Yes bool
}

var ssoPolicyOnCmd = &cobra.Command{
	Use:   "on",
	Short: "Require members to sign in through single sign-on",
	Long: `Turn enforced single sign-on on: every member must sign in through one of the organization's
verified identity providers.

This can lock members out. From their next request, members who did not sign in through the
identity provider are stepped up to it, and their CLI logins are refused until they sign in through
it and run alethia login again. Owners keep their email-code entry. If you can manage members, the
warning counts the members it would lock out and names up to 10 of them.

You confirm first; with nobody to ask, pass --yes. --dry-run says what would change and sends
nothing. Turning it on needs a provider with a verified domain.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := ssoPolicyClientFor()
		if err != nil {
			fail(err)
		}
		if err := runSsoPolicySwitch(client, resultPrinter(cmd), true, spOnFlags.Yes, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(ssoPolicyError(err))
		}
	},
}

var ssoPolicyOffCmd = &cobra.Command{
	Use:   "off",
	Short: "Stop requiring single sign-on",
	Long: `Turn enforced single sign-on off: members can again enter the organization however they
signed in. --dry-run says what would change and sends nothing.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := ssoPolicyClientFor()
		if err != nil {
			fail(err)
		}
		if err := runSsoPolicySwitch(client, resultPrinter(cmd), false, false, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(ssoPolicyError(err))
		}
	},
}

// ssoPolicyChange is the request the switch sends, as a dry run reports it.
type ssoPolicyChange struct {
	Enforced             bool `json:"enforced"`
	OwnerEmailCodeBypass bool `json:"owner_email_code_bypass"`
}

// spLockoutNamed is how many of the members it would lock out the `on` warning names; the rest are
// counted.
const spLockoutNamed = 10

// ssoPolicyLockoutWarning is what turning enforcement on does to members, said before it is done:
// and, when the caller may manage members, who it would lock out.
func ssoPolicyLockoutWarning(current *api.SsoPolicy) string {
	where := "the organization's identity provider"
	if len(current.VerifiedDomains) > 0 {
		where += " (" + strings.Join(current.VerifiedDomains, ", ") + ")"
	}
	return "Enforcing single sign-on can lock members out. Every member must sign in through " + where +
		". A member who has not is stepped up at their next request, and their CLI logins are refused " +
		"until they sign in through it and run `alethia login` again. Owners keep their email-code entry." +
		ssoPolicyLockoutList(current.WouldLockOut)
}

// ssoPolicyLockoutList names who enforcing would lock out: the count, and the first spLockoutNamed of
// them. Empty when the read carried no list (the caller may not manage members).
func ssoPolicyLockoutList(l *api.SsoLockout) string {
	if l == nil {
		return ""
	}
	if l.Count == 0 {
		return " No current member would be locked out."
	}
	parts := make([]string, 0, spLockoutNamed+1)
	for _, m := range l.Members {
		if len(parts) == spLockoutNamed {
			break
		}
		parts = append(parts, ssoPolicyLockoutName(m))
	}
	if more := l.Count - len(parts); more > 0 {
		parts = append(parts, fmt.Sprintf("and %d more", more))
	}
	noun := "members"
	if l.Count == 1 {
		noun = "member"
	}
	return fmt.Sprintf(" %d %s would be locked out: %s.", l.Count, noun, strings.Join(parts, ", "))
}

// ssoPolicyLockoutName is one member the switch would lock out, with why.
func ssoPolicyLockoutName(m api.SsoLockoutMember) string {
	who := m.Email
	if m.Name != "" {
		who = m.Name + " <" + m.Email + ">"
	}
	why := "never signed in through the identity provider"
	if m.Reason == "outside_verified_domains" {
		why = "email outside the verified domains"
	}
	return who + " (" + why + ")"
}

// runSsoPolicySwitch turns enforcement on or off (or reports that it would). Turning it on reads the
// policy first, warns that it can lock members out, and asks; with nobody to ask it needs yes.
func runSsoPolicySwitch(c ssoPolicyClient, p *Printer, enforced, yes, dryRun bool) error {
	result := MutationResult{ID: ssoPolicyID, Kind: govKindSsoPolicy, Action: ResultUpdated}
	if dryRun {
		result.Object = plannedRequest{Request: ssoPolicyChange{Enforced: enforced, OwnerEmailCodeBypass: true}}
		return printDryRun(p, result, "Would turn enforced single sign-on "+onOff(enforced))
	}
	if enforced {
		var current *api.SsoPolicy
		var err error
		runSpinner("Fetching the enforced SSO policy...", func() { current, err = c.GetSsoPolicy() })
		if err != nil {
			return err
		}
		if current == nil {
			return errNoRecord("request")
		}
		if !current.Enforced {
			p.Warn(ssoPolicyLockoutWarning(current))
			ok, err := confirmChange(yes, spCmdOn, "Enforce single sign-on?",
				"Members who have not signed in through the identity provider are locked out until they do.")
			if err != nil || !ok {
				return err
			}
		}
	}
	var updated *api.SsoPolicyUpdated
	var err error
	runSpinner("Saving the enforced SSO policy...", func() { updated, err = c.SetSsoEnforcement(enforced) })
	if err != nil {
		return err
	}
	if updated == nil {
		return errNoRecord("enforced SSO policy")
	}
	result.Object = updated
	if !updated.Changed {
		result.Action = ResultUnchanged
		return printChange(p, result, fmt.Sprintf("Enforced single sign-on was already %s. Nothing changed.", onOff(enforced)))
	}
	sentence := "Enforced single sign-on is off. Members can again enter the organization however they signed in."
	if enforced {
		sentence = "Enforced single sign-on is on. Members must now sign in through the organization's identity provider; owners keep their email-code entry."
	}
	return printChange(p, result, sentence)
}

func init() {
	addYesFlag(ssoPolicyOnCmd, &spOnFlags.Yes)
	ssoPolicyCmd.AddCommand(ssoPolicyGetCmd, ssoPolicyOnCmd, ssoPolicyOffCmd)
	ssoCmd.AddCommand(ssoPolicyCmd)
}
