// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia license` — the instance license of a self-managed instance from the CLI (#8937): its
// status, and checking a license before it is installed.
//
// The routes behind these (apps/console/app/api/cli/license) run the console License page's own read
// and Check a license's own check as the token's caller, so who sees the licensee and who may check a
// license are decided where the page decides them (apps/console/lib/license/manage.ts), and every
// sentence printed here is the console's (apps/console/components/settings/license/license-copy.ts).
//
// Every way a license cannot be used is ONE sentence, licenseUnusable. The reason is in the instance
// log; nothing here names what about a license was wrong.

// The console's sentences (license-copy.ts), verbatim except where a terminal has no paste box.
const (
	licenseUnusable       = "This license can't be used on this instance. Ask Alethia Labs for a new one."
	licenseNotALicense    = "This isn't a license. Check that the file holds the whole text you received."
	licenseAlreadyExpired = "Already expired. Installing it would not turn anything on. Use the renewal you were sent."
	licenseInstalled      = "Already installed. This is the license the instance is running now. Nothing to do."
	licenseCheckFailed    = "Couldn't check the license. Try again."
	licenseInstall        = "Install: set ALETHIA_LICENSE_KEY, then restart the console."
)

// licenseBadge is what each license state is called on screen: the console's state badges.
var licenseBadge = map[string]string{
	"active":   "Active",
	"expiring": "Expires soon",
	"grace":    "Ended · grace period",
	"expired":  "Expired",
	"invalid":  "Not valid",
	"unknown":  "Unknown",
	"none":     "No license",
}

// licenseMaxRead is how much of a license file is read. A license is well under the control plane's
// 16384-character limit; reading a little past it lets the control plane answer an oversized file as
// not a license, without reading an arbitrarily large one into memory.
const licenseMaxRead = 64 * 1024

// licenseNow is the clock the "in 18 days" distances are counted from. A variable so a test can pin it.
var licenseNow = time.Now

var licenseCmd = &cobra.Command{
	Use:   "license",
	Short: "Show and check this instance's license",
	Long: `Show the Enterprise license of this self-managed instance, and check a license before you
install it. The license applies to every organization on the instance.

Any member can read its status. Who it is licensed to, and checking a license, are for someone who
runs the instance: an instance admin (ALETHIA_INSTANCE_ADMINS), or, on an instance with one
organization, its owners.

The hosted service has no instance license; these commands answer "not found" there.`,
}

// licenseClientFor returns the control-plane client for the stored credentials.
func licenseClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// licenseError returns err classified for the fatal path, with what to do next. A 404 is the hosted
// service, which has no instance license; a refused check (check is true) names who may check one.
func licenseError(err error, check bool) error {
	if err == nil {
		return nil
	}
	e := clierr.From(governanceError(err))
	switch e.Class {
	case clierr.ClassNotFound:
		e.Hint = "the hosted service has no instance license: `alethia license` reads a self-managed instance's"
	case clierr.ClassForbidden:
		if !check {
			break
		}
		e.Hint = "an instance admin (ALETHIA_INSTANCE_ADMINS), or on an instance with one organization its owners, " +
			"can check a license; `alethia license status` shows the installed one"
	}
	return e
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────

var licenseStatusCmd = &cobra.Command{
	Use:   "status",
	Short: "Show the instance license",
	Long: `Show the instance license: its status, tier, expiry and how many features it unlocks. Who it
is licensed to is shown only to someone who runs the instance, as in the console.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := licenseClientFor()
		if err != nil {
			fail(err)
		}
		if err := runLicenseStatus(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(licenseError(err, false))
		}
	},
}

// runLicenseStatus fetches the license and prints it as a card.
func runLicenseStatus(c licenseClient, out io.Writer, format string) error {
	var status *api.LicenseStatus
	var err error
	runSpinner("Fetching the instance license...", func() { status, err = c.GetLicenseStatus() })
	if err != nil {
		return err
	}
	if status == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "", licenseStatusRows(status, licenseNow()), status)
}

// licenseStatusRows are the license's facts as a card's rows, the rows the console's status card
// draws. An invalid or unknown license shows no claims: an unverified license has no trusted
// contents, and an unknown one was not read.
func licenseStatusRows(s *api.LicenseStatus, now time.Time) [][]string {
	rows := [][]string{{"Status", licenseBadgeOf(s.State)}}
	if s.Build == "community" {
		return append(rows, []string{"Build", "Self-managed · Community build"})
	}
	claimsKnown := s.State != "invalid" && s.State != "unknown"
	if s.CanManage && s.State != "unknown" {
		rows = append(rows, []string{"Licensed to", licenseOrDash(claimsKnown, s.LicensedTo)})
	}
	if claimsKnown && s.Tier != "" {
		rows = append(rows, []string{"Tier", licenseTier(s.Tier)})
	}
	if claimsKnown && s.State != "none" {
		rows = append(rows, licenseDateRows(s, now)...)
	}
	return append(rows, licenseUnlocksRow(s))
}

// licenseDateRows are the rows of a license whose claims are known: when it ends, or ended, and its
// grace period.
func licenseDateRows(s *api.LicenseStatus, now time.Time) [][]string {
	switch {
	case s.State == "grace" && s.ExpiresAt != "" && s.GraceEndsAt != "":
		return [][]string{
			{"Ended", licenseDateWithDistance(s.ExpiresAt, now)},
			{"Grace ends", licenseDateWithDistance(s.GraceEndsAt, now)},
		}
	case s.State == "expired":
		ended := "—"
		if s.ExpiresAt != "" {
			ended = licenseDay(s.ExpiresAt)
		}
		if s.GraceEndsAt != "" {
			ended += " · grace ended " + licenseDay(s.GraceEndsAt)
		}
		return [][]string{{"Ended", ended}}
	case s.ExpiresAt == "":
		return [][]string{{"Expires", "No end date"}}
	default:
		return [][]string{{"Expires", licenseDateWithDistance(s.ExpiresAt, now)}}
	}
}

// licenseUnlocksRow is what the license unlocks, or the console's sentence for a state that unlocks
// nothing.
func licenseUnlocksRow(s *api.LicenseStatus) []string {
	switch s.State {
	case "invalid":
		return []string{"Unlocks", "Nothing. Enterprise features are off."}
	case "unknown":
		return []string{"Unlocks", "Nothing until the status can be read."}
	case "expired":
		return []string{"Was unlocking", "Nothing until a new license is installed."}
	default:
		return []string{"Unlocks", licenseFeatureCount(len(s.Capabilities))}
	}
}

// licenseBadgeOf is a state's on-screen name; a state this CLI does not know is shown as sent.
func licenseBadgeOf(state string) string {
	if badge, ok := licenseBadge[state]; ok {
		return badge
	}
	return state
}

// licenseOrDash is v when the claims are known and v is set, otherwise a dash.
func licenseOrDash(claimsKnown bool, v string) string {
	if !claimsKnown || v == "" {
		return "—"
	}
	return v
}

// licenseTier is the tier as a person reads it: the license's own word, first letter capitalised.
func licenseTier(tier string) string {
	if tier == "" {
		return tier
	}
	return strings.ToUpper(tier[:1]) + tier[1:]
}

// licenseFeatureCount is "16 features" / "1 feature".
func licenseFeatureCount(n int) string {
	if n == 1 {
		return "1 feature"
	}
	return strconv.Itoa(n) + " features"
}

// licenseParse reads an ISO 8601 instant; ok is false for one that does not parse.
func licenseParse(iso string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339Nano, iso)
	return t, err == nil
}

// licenseDay is a license date — "24 Dec 2026" — pinned to UTC as the console pins it. An instant
// that does not parse is shown as sent.
func licenseDay(iso string) string {
	t, ok := licenseParse(iso)
	if !ok {
		return iso
	}
	return t.UTC().Format("2 Jan 2006")
}

// licenseDaysUntil is whole days from now to t, rounded up for a future instant and negative for a
// past one, as the console counts them.
func licenseDaysUntil(t, now time.Time) int {
	days := t.Sub(now).Hours() / 24
	if days >= 0 {
		return int(math.Ceil(days))
	}
	return -int(math.Ceil(-days))
}

// licenseDays is "1 day" / "18 days".
func licenseDays(n int) string {
	if n == 1 {
		return "1 day"
	}
	return strconv.Itoa(n) + " days"
}

// licenseDateWithDistance is "24 Dec 2026 (in 18 days)": the date and how far it is from now.
func licenseDateWithDistance(iso string, now time.Time) string {
	t, ok := licenseParse(iso)
	if !ok {
		return iso
	}
	n := licenseDaysUntil(t, now)
	distance := "today"
	switch {
	case n > 0:
		distance = "in " + licenseDays(n)
	case n < 0:
		distance = licenseDays(-n) + " ago"
	}
	return fmt.Sprintf("%s (%s)", licenseDay(iso), distance)
}

// ── check ───────────────────────────────────────────────────────────────────────────────────────

var licenseCheckCmd = &cobra.Command{
	Use:   "check [file]",
	Short: "Check a license before you install it",
	Long: `Check a license file on this instance and say what installing it would do, as Check a
license does in the console. Nothing is stored and nothing is sent to Alethia Labs; installing stays
your step: set ALETHIA_LICENSE_KEY in the instance environment, then restart the console.

Pass the file that holds the license, or - to read it from standard input. With no file, the
command asks for its path on a terminal.

It exits 0 for a license the instance can use, or the one it already runs. A license it cannot use,
an expired one, or a file that is not a license exits 8, with one sentence that says so. Checking
needs someone who runs the instance; anyone else gets exit 5.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		path := ""
		if len(args) == 1 {
			path = args[0]
		}
		path, err := licenseFilePath(path)
		if err != nil {
			fail(err)
		}
		text, err := readLicenseFile(path, cmd.InOrStdin())
		if err != nil {
			fail(err)
		}
		client, err := licenseClientFor()
		if err != nil {
			fail(err)
		}
		if err := runLicenseCheck(client, resultPrinter(cmd), text); err != nil {
			fail(licenseError(err, true))
		}
	},
}

// licenseFilePath is the file to check: the one given, or — with none — the path a person types at
// the prompt. With nobody to ask, the refusal names the argument.
func licenseFilePath(path string) (string, error) {
	if path != "" {
		return path, nil
	}
	if ferr := requireInteractiveForm(); ferr != nil {
		e := refusal(clierr.CodeInputRequired, "alethia license check ./license.txt",
			"no license file given: `alethia license check` takes the file that holds the license, or - for standard input (%v)", ferr)
		e.Cause = ferr
		return "", e
	}
	if err := runHuhForm(huh.NewGroup(
		huh.NewInput().
			Title("License file").
			Description("The file that holds the license you received. It is checked on the instance and not saved.").
			Value(&path).
			Validate(requireNonEmpty("license file")),
	)); err != nil {
		return "", err
	}
	return strings.TrimSpace(path), nil
}

// readLicenseFile reads the license text from path, or from stdin for "-". It reads at most
// licenseMaxRead bytes, which is already past anything the control plane accepts as a license.
func readLicenseFile(path string, stdin io.Reader) (string, error) {
	var src io.Reader = stdin
	if path != "-" {
		f, err := os.Open(path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return "", invalidInputError("no file at %s: pass the file that holds the license", path)
			}
			return "", invalidInputError("could not read %s: %v", path, err)
		}
		defer func() { _ = f.Close() }()
		src = f
	}
	b, err := io.ReadAll(io.LimitReader(src, licenseMaxRead))
	if err != nil {
		return "", invalidInputError("could not read the license: %v", err)
	}
	return strings.TrimSpace(string(b)), nil
}

// runLicenseCheck sends the text to be checked and prints what installing it would do. A license the
// instance cannot use comes back as a classified error carrying the console's one sentence, so it
// exits non-zero; the instance log holds the reason.
func runLicenseCheck(c licenseClient, p *Printer, text string) error {
	var result *api.LicenseCheck
	var err error
	runSpinner("Checking the license...", func() { result, err = c.CheckLicense(text) })
	if err != nil {
		return err
	}
	if result == nil {
		return errNoRecord("request")
	}
	switch result.Kind {
	case "valid":
		return p.Result(result, func(w io.Writer) {
			fmt.Fprintln(w, licenseValidSentence(result))
			fmt.Fprintln(w, licenseInstall)
		})
	case "installed":
		return p.Result(result, func(w io.Writer) { fmt.Fprintln(w, licenseInstalled) })
	case "expired":
		return clierr.New(clierr.CodeValidationFailed, licenseAlreadyExpired)
	case "not-a-license":
		return clierr.New(clierr.CodeValidationFailed, licenseNotALicense)
	case "failed":
		return clierr.New(clierr.CodeServiceUnavailable, licenseCheckFailed)
	default:
		// unusable, and any kind this CLI does not know: the one refusal.
		return clierr.New(clierr.CodeValidationFailed, licenseUnusable)
	}
}

// licenseValidSentence is "Valid for this instance. Licensed to Example GmbH, expires 1 Dec 2027."
func licenseValidSentence(r *api.LicenseCheck) string {
	ends := "with no end date"
	if r.ExpiresAt != "" {
		ends = "expires " + licenseDay(r.ExpiresAt)
	}
	return fmt.Sprintf("Valid for this instance. Licensed to %s, %s.", r.LicensedTo, ends)
}

func init() {
	licenseCmd.AddCommand(licenseStatusCmd, licenseCheckCmd)
	rootCmd.AddCommand(licenseCmd)
}
