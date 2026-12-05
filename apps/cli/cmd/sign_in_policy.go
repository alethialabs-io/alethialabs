// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia sign-in-policy` — the organization's sign-in policy from the CLI (#8661): whether members
// must prove a second factor, whether only a passkey or security key counts, whether the identity
// provider must have done MFA, and how long a session may live and sit idle.
//
// The route behind these (apps/console/app/api/cli/sign-in-policy) runs the console's own read and
// its one write path as the token's caller, so the owner rule, the plan, the bounds and the owner's
// own factor are the console's, and a refusal printed here is the console's sentence. Setting up a
// person's own second factor is console-only: there is no command for it.

// govKindSignInPolicy is the `kind` of the subject a change changes.
const govKindSignInPolicy = "sign_in_policy"

// signInPolicyID is the `id` of the result: the policy is one per organization and has no id.
const signInPolicyID = "sign_in_policy"

// The refusal codes of the console's write that this command gives a next step for.
const (
	sipCodeOwnerNeedsFactor  = "owner_needs_second_factor"
	sipCodeOwnerNeedsPasskey = "owner_needs_passkey"
)

var signInPolicyCmd = &cobra.Command{
	Use:   "sign-in-policy",
	Short: "Show and change the organization's sign-in policy",
	Long: `Show and change what a member's session must prove before it acts in the organization: a
second factor (and whether only a passkey or security key counts), MFA at the identity provider, and
how long a session may live and sit idle.

Changes run the same checks as the console's setting: only an organization owner can change it,
the second-factor settings need a Pro plan or above and the session lifetimes need Enterprise, and
an owner can only require a factor they hold. Setting up your own second factor is done in the
console.`,
}

// signInPolicyError returns err classified for the fatal path, with what to do next.
func signInPolicyError(err error) error {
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
		e.Hint = "only an owner of the organization can change the sign-in policy; `alethia whoami` shows your role"
	case clierr.CodePlanLimit:
		e.Hint = "the second-factor settings need a Pro plan or above and the session lifetimes need Enterprise; " +
			"without it you can only relax what is set. `alethia billing` shows the organization's plan"
	case sipCodeOwnerNeedsFactor:
		e.Hint = "set up an authenticator app or a passkey for your own account in the console, then run this again"
	case sipCodeOwnerNeedsPasskey:
		e.Hint = "add a passkey or security key to your own account in the console, then run this again"
	}
	return e
}

// signInPolicyClientFor returns the control-plane client for the stored credentials.
func signInPolicyClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// ── get ─────────────────────────────────────────────────────────────────────────────────────────

var signInPolicyGetCmd = &cobra.Command{
	Use:   "get",
	Short: "Show the sign-in policy",
	Long: `Show the organization's sign-in policy: the second-factor requirement, whether only a passkey
or security key counts, whether MFA at the identity provider is required, the session lifetime and
idle timeout, what the plan includes, and whether you can change it.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := signInPolicyClientFor()
		if err != nil {
			fail(err)
		}
		if err := runSignInPolicyGet(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(signInPolicyError(err))
		}
	},
}

// runSignInPolicyGet fetches the policy and prints it as a card.
func runSignInPolicyGet(c signInPolicyClient, out io.Writer, format string) error {
	var policy *api.SignInPolicy
	var err error
	runSpinner("Fetching the sign-in policy...", func() { policy, err = c.GetSignInPolicy() })
	if err != nil {
		return err
	}
	if policy == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "Sign-in policy", signInPolicyRows(policy, format), policy)
}

// sipMinutesText is a lifetime for a person: whole days, hours or minutes, or none when nil.
func sipMinutesText(m *int, none string) string {
	if m == nil {
		return none
	}
	switch {
	case *m%1440 == 0:
		return fmt.Sprintf("%dd", *m/1440)
	case *m%60 == 0:
		return fmt.Sprintf("%dh", *m/60)
	default:
		return fmt.Sprintf("%dm", *m)
	}
}

// sipMinutesCell is a lifetime as a card cell: whole minutes (empty for none) in CSV, a duration
// for a person.
func sipMinutesCell(outFmt string, m *int, none string) string {
	machine := ""
	if m != nil {
		machine = strconv.Itoa(*m)
	}
	return ui.Cell(outFmt, machine, sipMinutesText(m, none))
}

// signInPolicyRows are the policy's fields as a card's rows.
func signInPolicyRows(s *api.SignInPolicy, outFmt string) [][]string {
	yesNo := func(b bool) string { return ui.Cell(outFmt, ui.WireBool(b), ui.YesNo(b)) }
	return [][]string{
		{"Second factor required", yesNo(s.RequireSecondFactor)},
		{"Passkeys and security keys only", yesNo(s.PhishingResistantOnly)},
		{"MFA at the identity provider", yesNo(s.RequireIdpMfa)},
		{"Session lifetime", sipMinutesCell(outFmt, s.SessionMaxAgeMinutes, "instance default")},
		{"Idle timeout", sipMinutesCell(outFmt, s.SessionIdleMinutes, "none")},
		{"Plan includes the second factor", yesNo(s.SecondFactorEntitled)},
		{"Plan includes session lifetimes", yesNo(s.SessionPolicyEntitled)},
		{"You can change it", yesNo(s.CanEdit)},
	}
}

// ── set ─────────────────────────────────────────────────────────────────────────────────────────

// sipSetFlags are `sign-in-policy set`'s flag values, as typed.
var sipSetFlags struct {
	SecondFactor string
	PasskeyOnly  string
	IdpMfa       string
	MaxAge       string
	Idle         string
	Yes          bool
}

var signInPolicySetCmd = &cobra.Command{
	Use:   "set",
	Short: "Change the sign-in policy",
	Long: `Change the organization's sign-in policy. Only the settings you name change.

Switches take on or off. A lifetime takes a duration such as 12h, 30m or 7d, or a number of
minutes; --session-max-age default goes back to the instance's lifetime and --session-idle none
removes the idle timeout. With nothing named on a terminal, a form starts from the current policy.

Tightening the policy steps members up: from their next request, a member whose session does not
meet it must sign in again or prove a compliant second factor, and their CLI logins are refused
until they do and run alethia login again. If you can manage members and the change requires a
second factor (or only passkeys), the warning counts the members who lack one and names up to 10 of
them. You confirm first; with nobody to ask, pass --yes.
--dry-run says what would change and sends nothing.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := signInPolicyClientFor()
		if err != nil {
			fail(err)
		}
		in := sipInput{
			SecondFactor: sipSetFlags.SecondFactor, PasskeyOnly: sipSetFlags.PasskeyOnly, IdpMfa: sipSetFlags.IdpMfa,
			MaxAge: sipSetFlags.MaxAge, Idle: sipSetFlags.Idle,
		}
		if err := runSignInPolicySet(client, resultPrinter(cmd), in, sipSetFlags.Yes, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(signInPolicyError(err))
		}
	},
}

// sipInput is what `set` was given, as typed: every empty field is left as it is.
type sipInput struct {
	SecondFactor, PasskeyOnly, IdpMfa, MaxAge, Idle string
}

// empty reports whether nothing was named.
func (in sipInput) empty() bool {
	return strings.TrimSpace(in.SecondFactor+in.PasskeyOnly+in.IdpMfa+in.MaxAge+in.Idle) == ""
}

// sipParseSwitch reads an on/off value of flag; "" is nil (left as it is).
func sipParseSwitch(flag, value string) (*bool, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "":
		return nil, nil
	case "on", "true", "yes":
		v := true
		return &v, nil
	case "off", "false", "no":
		v := false
		return &v, nil
	}
	return nil, clierr.New(clierr.CodeInvalidFlag, fmt.Sprintf("--%s takes on or off, not %q", flag, value))
}

// sipParseLifetime reads a lifetime of flag: a duration (12h, 30m, 7d), a number of minutes, or one of
// the words that mean "no limit of our own" (default, none); "" is nil (left as it is).
func sipParseLifetime(flag, value string) (*api.Lifetime, error) {
	v := strings.ToLower(strings.TrimSpace(value))
	bad := func() (*api.Lifetime, error) {
		return nil, clierr.New(clierr.CodeInvalidFlag,
			fmt.Sprintf("--%s takes a duration such as 12h, 30m or 7d, a number of minutes, or default/none; not %q", flag, value))
	}
	switch v {
	case "":
		return nil, nil
	case "default", "none":
		return &api.Lifetime{Default: true}, nil
	}
	if n, err := strconv.Atoi(v); err == nil && n > 0 {
		return &api.Lifetime{Minutes: n}, nil
	}
	if days, ok := strings.CutSuffix(v, "d"); ok {
		n, err := strconv.Atoi(days)
		if err != nil || n <= 0 {
			return bad()
		}
		return &api.Lifetime{Minutes: n * 1440}, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 || d%time.Minute != 0 {
		return bad()
	}
	return &api.Lifetime{Minutes: int(d / time.Minute)}, nil
}

// sipValidLifetime is the form's check of a lifetime field: what the flag would refuse.
func sipValidLifetime(key string) func(string) error {
	return func(s string) error {
		_, err := sipParseLifetime(key, s)
		return err
	}
}

// parseSignInPolicyInput turns what `set` was given into the change it sends.
func parseSignInPolicyInput(in sipInput) (api.SignInPolicyChange, error) {
	var change api.SignInPolicyChange
	var err error
	if change.RequireSecondFactor, err = sipParseSwitch(sipKeySecondFactor, in.SecondFactor); err != nil {
		return change, err
	}
	if change.PhishingResistantOnly, err = sipParseSwitch(sipKeyPasskeyOnly, in.PasskeyOnly); err != nil {
		return change, err
	}
	if change.RequireIdpMfa, err = sipParseSwitch(sipKeyIdpMfa, in.IdpMfa); err != nil {
		return change, err
	}
	if change.SessionMaxAge, err = sipParseLifetime(sipKeyMaxAge, in.MaxAge); err != nil {
		return change, err
	}
	if change.SessionIdle, err = sipParseLifetime(sipKeyIdle, in.Idle); err != nil {
		return change, err
	}
	return change, nil
}

// askSignInPolicy is the form: every setting, starting from the current policy. It answers what was
// typed, so the change is parsed exactly as flags are.
func askSignInPolicy(current *api.SignInPolicy) (sipInput, error) {
	in := sipInput{
		SecondFactor: onOff(current.RequireSecondFactor),
		PasskeyOnly:  onOff(current.PhishingResistantOnly),
		IdpMfa:       onOff(current.RequireIdpMfa),
		MaxAge:       sipMinutesText(current.SessionMaxAgeMinutes, "default"),
		Idle:         sipMinutesText(current.SessionIdleMinutes, "none"),
	}
	switchField := func(key string, value *string) huh.Field {
		f := mustOrgField(sipCmdSet, key)
		return huh.NewSelect[string]().Title(f.Title).Description(f.Description).
			Options(huh.NewOption("on", "on"), huh.NewOption("off", "off")).Value(value)
	}
	lifetimeField := func(key string, value *string) huh.Field {
		f := mustOrgField(sipCmdSet, key)
		return huh.NewInput().Title(f.Title).Description(f.Description).Value(value).Validate(sipValidLifetime(key))
	}
	err := runHuhForm(huh.NewGroup(
		switchField(sipKeySecondFactor, &in.SecondFactor),
		switchField(sipKeyPasskeyOnly, &in.PasskeyOnly),
		switchField(sipKeyIdpMfa, &in.IdpMfa),
		lifetimeField(sipKeyMaxAge, &in.MaxAge),
		lifetimeField(sipKeyIdle, &in.Idle),
	))
	return in, err
}

// sipSameLifetime reports whether setting l leaves the current lifetime as it is.
func sipSameLifetime(l *api.Lifetime, current *int) bool {
	if l.Default {
		return current == nil
	}
	return current != nil && *current == l.Minutes
}

// sipWithoutUnchanged drops from change every setting the current policy already holds.
func sipWithoutUnchanged(change api.SignInPolicyChange, current *api.SignInPolicy) api.SignInPolicyChange {
	if change.RequireSecondFactor != nil && *change.RequireSecondFactor == current.RequireSecondFactor {
		change.RequireSecondFactor = nil
	}
	if change.PhishingResistantOnly != nil && *change.PhishingResistantOnly == current.PhishingResistantOnly {
		change.PhishingResistantOnly = nil
	}
	if change.RequireIdpMfa != nil && *change.RequireIdpMfa == current.RequireIdpMfa {
		change.RequireIdpMfa = nil
	}
	if change.SessionMaxAge != nil && sipSameLifetime(change.SessionMaxAge, current.SessionMaxAgeMinutes) {
		change.SessionMaxAge = nil
	}
	if change.SessionIdle != nil && sipSameLifetime(change.SessionIdle, current.SessionIdleMinutes) {
		change.SessionIdle = nil
	}
	return change
}

// sipShortens reports whether setting l makes the current lifetime shorter, or sets one where there was
// none.
func sipShortens(l *api.Lifetime, current *int) bool {
	return l != nil && !l.Default && (current == nil || l.Minutes < *current)
}

// sipSwitchesOn reports whether a switch goes from off to on.
func sipSwitchesOn(to *bool, current bool) bool {
	return to != nil && *to && !current
}

// sipTightens reports whether the change could ask more of a member's session than the current policy.
func sipTightens(change api.SignInPolicyChange, current *api.SignInPolicy) bool {
	return sipSwitchesOn(change.RequireSecondFactor, current.RequireSecondFactor) ||
		sipSwitchesOn(change.PhishingResistantOnly, current.PhishingResistantOnly) ||
		sipSwitchesOn(change.RequireIdpMfa, current.RequireIdpMfa) ||
		sipShortens(change.SessionMaxAge, current.SessionMaxAgeMinutes) ||
		sipShortens(change.SessionIdle, current.SessionIdleMinutes)
}

// signInPolicyStepUpWarning is what tightening the policy does to members, said before it is done.
const signInPolicyStepUpWarning = "Tightening the sign-in policy steps members up. From their next request, a member " +
	"whose session does not meet it (no compliant second factor, no MFA at the identity provider, or a session " +
	"older or idler than the new limits) must sign in again or prove a compliant factor, and their CLI logins " +
	"are refused until they do and run `alethia login` again. Members set up a second factor in the console."

// sipStepUpNamed is how many of the members a change would step up the warning names; the rest are
// counted.
const sipStepUpNamed = 10

// sipEffective is a switch as the change would leave it.
func sipEffective(to *bool, current bool) bool {
	if to != nil {
		return *to
	}
	return current
}

// sipFlipsPasskeysOnly reports whether the change sets passkeys-only to something the current
// policy does not hold.
func sipFlipsPasskeysOnly(change api.SignInPolicyChange, current *api.SignInPolicy) bool {
	return sipEffective(change.PhishingResistantOnly, current.PhishingResistantOnly) != current.PhishingResistantOnly
}

// signInPolicyStepUpList names who the change would step up for want of a compliant second factor:
// the count, and the first sipStepUpNamed of them. Empty when the read carried no list (the caller may
// not manage members), or when the change turns on neither the requirement nor passkeys-only while
// leaving a second factor required.
//
// The list is current.WouldStepUp as given. When the change flips passkeys-only, runSignInPolicySet
// first replaces it with the list counted under the proposed setting (GetSignInPolicyStepUp, #8656
// Q11), as the console's confirmation does, so the names are exactly who the change steps up.
func signInPolicyStepUpList(change api.SignInPolicyChange, current *api.SignInPolicy) string {
	l := current.WouldStepUp
	if l == nil || !sipEffective(change.RequireSecondFactor, current.RequireSecondFactor) {
		return ""
	}
	if !sipSwitchesOn(change.RequireSecondFactor, current.RequireSecondFactor) &&
		!sipSwitchesOn(change.PhishingResistantOnly, current.PhishingResistantOnly) {
		return ""
	}
	var said string
	if l.Count == 0 {
		said = " No current member lacks a compliant second factor."
	} else {
		parts := make([]string, 0, sipStepUpNamed+1)
		for _, m := range l.Members {
			if len(parts) == sipStepUpNamed {
				break
			}
			parts = append(parts, signInPolicyStepUpName(m))
		}
		if more := l.Count - len(parts); more > 0 {
			parts = append(parts, fmt.Sprintf("and %d more", more))
		}
		noun := "members"
		if l.Count == 1 {
			noun = "member"
		}
		said = fmt.Sprintf(" %d %s would be stepped up: %s.", l.Count, noun, strings.Join(parts, ", "))
	}
	return said
}

// signInPolicyStepUpName is one member the change would step up, with why.
func signInPolicyStepUpName(m api.SignInStepUpMember) string {
	who := m.Email
	if m.Name != "" {
		who = m.Name + " <" + m.Email + ">"
	}
	why := "no second factor"
	if m.Reason == "not_phishing_resistant" {
		why = "only an authenticator app, no passkey"
	}
	return who + " (" + why + ")"
}

// sipChangeSentence says what the change sets, for a dry run.
func sipChangeSentence(change api.SignInPolicyChange) string {
	var parts []string
	sw := func(to *bool, what string) {
		if to != nil {
			parts = append(parts, what+" "+onOff(*to))
		}
	}
	sw(change.RequireSecondFactor, "second factor")
	sw(change.PhishingResistantOnly, "passkeys only")
	sw(change.RequireIdpMfa, "IdP MFA")
	life := func(l *api.Lifetime, what, none string) {
		if l == nil {
			return
		}
		if l.Default {
			parts = append(parts, what+" "+none)
			return
		}
		m := l.Minutes
		parts = append(parts, what+" "+sipMinutesText(&m, none))
	}
	life(change.SessionMaxAge, "session lifetime", "default")
	life(change.SessionIdle, "idle timeout", "none")
	return strings.Join(parts, ", ")
}

// runSignInPolicySet works out the change from the flags or the form, warns and asks when it sipTightens
// the policy, then sends it (or reports that it would).
func runSignInPolicySet(c signInPolicyClient, p *Printer, in sipInput, yes, dryRun bool) error {
	var current *api.SignInPolicy
	fetch := func() error {
		var err error
		runSpinner("Fetching the sign-in policy...", func() { current, err = c.GetSignInPolicy() })
		if err != nil {
			return err
		}
		if current == nil {
			return errNoRecord("request")
		}
		return nil
	}
	if in.empty() {
		if !canPromptForm() {
			return refuseNoForm(signInPolicyFields...)
		}
		if err := fetch(); err != nil {
			return err
		}
		asked, err := askSignInPolicy(current)
		if err != nil {
			return err
		}
		in = asked
	}
	change, err := parseSignInPolicyInput(in)
	if err != nil {
		return err
	}
	if current != nil {
		change = sipWithoutUnchanged(change, current)
	}
	result := MutationResult{ID: signInPolicyID, Kind: govKindSignInPolicy, Action: ResultUpdated}
	if len(change.Body()) == 0 {
		result.Action = ResultUnchanged
		result.Object = current
		return printChange(p, result, "The sign-in policy already says that. Nothing changed.")
	}
	if dryRun {
		result.Object = plannedRequest{Request: change.Body()}
		return printDryRun(p, result, "Would set "+sipChangeSentence(change))
	}
	if current == nil {
		if err := fetch(); err != nil {
			return err
		}
	}
	if sipTightens(change, current) {
		if current.WouldStepUp != nil && sipFlipsPasskeysOnly(change, current) {
			// Who the change steps up depends on the passkeys-only setting it proposes, so ask the read
			// to count under that one, not under the current policy's.
			var proposed *api.SignInPolicy
			flipTo := sipEffective(change.PhishingResistantOnly, current.PhishingResistantOnly)
			runSpinner("Counting who the change would step up...", func() { proposed, err = c.GetSignInPolicyStepUp(flipTo) })
			if err != nil {
				return err
			}
			if proposed == nil {
				return errNoRecord("sign-in policy")
			}
			counted := *current
			counted.WouldStepUp = proposed.WouldStepUp
			current = &counted
		}
		p.Warn(signInPolicyStepUpWarning + signInPolicyStepUpList(change, current))
		ok, err := confirmChange(yes, sipCmdSet, "Tighten the sign-in policy?",
			"Members without a compliant factor will be stepped up at their next request.")
		if err != nil || !ok {
			return err
		}
	}
	var updated *api.SignInPolicyUpdated
	runSpinner("Saving the sign-in policy...", func() { updated, err = c.UpdateSignInPolicy(change) })
	if err != nil {
		return err
	}
	if updated == nil {
		return errNoRecord("sign-in policy")
	}
	result.Object = updated
	if !updated.Changed {
		result.Action = ResultUnchanged
		return printChange(p, result, "The sign-in policy already says that. Nothing changed.")
	}
	return printChange(p, result, "Updated the sign-in policy: "+sipChangeSentence(change)+".")
}

func init() {
	f := signInPolicySetCmd.Flags()
	f.StringVar(&sipSetFlags.SecondFactor, sipKeySecondFactor, "", "Require a second factor: on or off")
	f.StringVar(&sipSetFlags.PasskeyOnly, sipKeyPasskeyOnly, "", "Count only a passkey or security key as the second factor: on or off")
	f.StringVar(&sipSetFlags.IdpMfa, sipKeyIdpMfa, "", "Require MFA at the identity provider: on or off")
	f.StringVar(&sipSetFlags.MaxAge, sipKeyMaxAge, "", "Session lifetime: a duration (12h, 7d), minutes, or default")
	f.StringVar(&sipSetFlags.Idle, sipKeyIdle, "", "Idle timeout: a duration (30m, 8h), minutes, or none")
	addYesFlag(signInPolicySetCmd, &sipSetFlags.Yes)
	signInPolicyCmd.AddCommand(signInPolicyGetCmd, signInPolicySetCmd)
	rootCmd.AddCommand(signInPolicyCmd)
}
