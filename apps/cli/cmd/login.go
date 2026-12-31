// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/internal/version"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/bubbles/spinner"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/huh"
	"github.com/google/uuid"
	"github.com/imroc/req/v3"
	"github.com/pkg/browser"
	"github.com/spf13/cobra"
)

// --- Preferences for UI ---

// cliPreferences is what the CLI remembers about how this person uses it. Nothing in it is secret.
type cliPreferences struct {
	// HideLoginWarning records that a sign-in has succeeded on this machine, so the line that
	// points a newcomer at the registration page is not shown again.
	HideLoginWarning bool `json:"hide_login_warning"`
}

// The device-login flow talks to three things a test cannot have: a TTY, a desktop
// browser, and a control plane. These four variables are the seams that let the flow
// run headlessly. Each default is exactly the call it replaced, so production
// behaviour is unchanged.
var (
	// authRequiredPrompt asks whether to log in now (opens a TTY form).
	authRequiredPrompt = ui.AuthRequiredPrompt
	// openBrowser launches the system browser at the device-login URL.
	openBrowser = browser.OpenURL
	// loginProgramOptions is nil in production, so tea.NewProgram is called exactly as
	// before; tests pass WithInput(nil)/WithOutput to keep the program off the terminal.
	loginProgramOptions []tea.ProgramOption
	// loginPollInterval is how long pollForToken waits between "pending" (404) polls.
	loginPollInterval = 2 * time.Second
	// loginPollThrottleInterval is the back-off pollForToken uses when the control plane
	// answers 429. A throttle is not a rejection, so the poll keeps waiting — just slower.
	loginPollThrottleInterval = 10 * time.Second
	// loginPollTimeout bounds the WHOLE device-flow poll. req's SetTimeout is a PER-REQUEST
	// timeout, so without a deadline the 404="pending" arm retries forever whenever the
	// browser half is never completed — a headless CI box, a broken browser.OpenURL, a
	// closed tab — and `alethia login` has to be killed.
	loginPollTimeout = 10 * time.Minute
	// loginRequestTimeout bounds a single exchange request.
	loginRequestTimeout = 120 * time.Second
	// loginStartTimeout bounds the one registration call. Short on purpose: registration
	// is best-effort and the login continues without it, so a control plane that is slow
	// to answer must not hold the user at a blank terminal before the URL is even printed.
	loginStartTimeout = 15 * time.Second
)

// deviceAccessDenied is RFC 8628 §3.5's terminal error code for a request the user
// refused. It is a WIRE value shared with the console — `DEVICE_ACCESS_DENIED` in
// apps/console/lib/auth/cli-device-code.ts writes it and this compares against it.
// Spelt differently on either side, the poll falls through to its generic
// "authentication failed (HTTP 403)" arm and the user is told nothing about why.
const deviceAccessDenied = "access_denied"

// deviceClientName is what this client calls itself when registering a login request.
// The console shows it on the consent screen as a CLAIM about who is asking, so it is a
// plain product name rather than anything the reader could mistake for an assertion the
// control plane is making.
const deviceClientName = "alethia-cli"

// deviceUserAgent describes this build to the control plane, which stores it and renders
// it on the consent screen. The OS/arch pair is the part that does work: "the terminal on
// this laptop" and "a device on another continent" look identical without it, and RFC
// 8628's threat model is a phished link.
func deviceUserAgent() string {
	v := version.Version
	if v == "" {
		v = "dev"
	}
	return fmt.Sprintf("%s/%s (%s; %s)", deviceClientName, v, runtime.GOOS, runtime.GOARCH)
}

// deviceRegistration is the control plane's answer to a registered login request: how long the
// person has to approve it, and how often a poll may ask. Both are zero when the control plane
// predates the answer, and the caller then uses its own defaults.
type deviceRegistration struct {
	ExpiresIn int `json:"expires_in"`
	Interval  int `json:"interval"`
}

// registerDeviceRequest tells the control plane about this login BEFORE the browser opens.
//
// Two things did not exist until it did. The user_code was minted here, printed here and
// put in the link, and the console only ever checked its SHAPE — so the code on the consent
// screen carried no server-verified meaning and could not be compared against anything.
// And nothing was known about the requester, so the screen could say no more than "A device
// is asking to sign in to your account" while approval hands over an access token, a 90-day
// refresh token and the raw OAuth token of the first linked git provider.
//
// The caller treats a failure as a WARNING, not a stop: a new CLI must still be able to log
// in to a control plane that predates this route. What is lost when it fails is the detail
// on the consent screen, not the ability to sign in — so the failure is reported and the
// flow continues.
func registerDeviceRequest(startURL, deviceCode, userCode string) (deviceRegistration, error) {
	var errMsg struct {
		Error string `json:"error"`
	}
	var registered deviceRegistration
	resp, err := req.C().SetTimeout(loginStartTimeout).R().
		SetHeader("User-Agent", deviceUserAgent()).
		SetBody(map[string]string{
			"device_code":    deviceCode,
			"user_code":      userCode,
			"client_name":    deviceClientName,
			"client_version": version.Version,
		}).
		SetSuccessResult(&registered).
		SetErrorResult(&errMsg).
		Post(startURL)
	if err != nil {
		return deviceRegistration{}, fmt.Errorf("could not reach the control plane: %w", err)
	}
	if resp.IsErrorState() {
		return deviceRegistration{}, fmt.Errorf("control plane returned %d: %s", resp.StatusCode, errMsg.Error)
	}
	return registered, nil
}

// resolveLogin handles the "not authenticated" branch of getAuthTokenInternal:
// it errors fast when prompting is disabled or when the confirm has no terminal to
// draw on, otherwise offers an interactive "log in now?" prompt, runs the device
// flow, and returns the fresh token. This is irreducible interactive glue, kept out
// of the unit-tested token-state logic.
func resolveLogin(_ string, promptLogin bool) (string, error) {
	if !promptLogin {
		return "", errNotSignedIn
	}

	// A confirm that cannot be SEEN cannot be answered. getAuthToken hardcodes
	// promptLogin=true, so before this gate the "log in now?" form was the one huh widget
	// in the CLI with no stream check at all: with stdin a terminal and the form's stream
	// redirected — `alethia … 2> log` — the ANSI frames went into the log and the process
	// then blocked on a keystroke against a terminal showing nothing. The user sees a hang.
	//
	// requireInteractiveForm is the refusing predicate the rest of the package already
	// uses before opening a form, and its errors say WHICH condition failed (errNoInput
	// for --no-input, errNoTTY for a redirected stream) — so wrap rather than replace,
	// while saying the same thing the promptLogin=false arm above says.
	if err := requireInteractiveForm(); err != nil {
		return "", fmt.Errorf("%w: %w", errNotSignedIn, err)
	}

	confirmLogin, err := authRequiredPrompt()
	if err != nil || !confirmLogin {
		return "", errNotSignedIn
	}

	session, err := signInAndSay()
	if err != nil {
		return "", err
	}
	// The credential was issued a moment ago, so it is returned as it is; and it is in the store
	// now, so it can be renewed when it came with the means to.
	if session.renewable {
		api.SetTokenRefresher(renewStoredCredential)
	}
	return session.accessToken, nil
}

func getPreferencesPath() (string, error) {
	configDir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(configDir, "alethia", "preferences.json"), nil
}

func loadPreferences() cliPreferences {
	var prefs cliPreferences
	path, err := getPreferencesPath()
	if err == nil {
		data, err := os.ReadFile(path)
		if err == nil {
			_ = json.Unmarshal(data, &prefs)
		}
	}
	return prefs
}

// savePreferences writes prefs for the owner alone. It is best-effort: a preference that cannot be
// saved costs a repeated hint, never a failed command.
func savePreferences(prefs cliPreferences) {
	path, err := getPreferencesPath()
	if err == nil {
		_ = ensureConfigDir(filepath.Dir(path))
		data, _ := json.MarshalIndent(prefs, "", "  ")
		_ = os.WriteFile(path, data, credentialsFileMode)
		// WriteFile applies the mode only to a file it creates; tighten one an older CLI left wider.
		_ = os.Chmod(path, credentialsFileMode)
	}
}

// --- Bubble Tea Model ---

// model is the spinner shown while the browser half of the sign-in is pending. It records how the
// wait ended and prints nothing about it: the command reports the result, on the stream a result
// belongs on.
type model struct {
	spinner   spinner.Model
	loading   bool
	done      bool
	err       error
	userEmail string
	// response is the control plane's answer to an approved sign-in.
	response *types.ExchangeResponse
}

func initialModel() model {
	s := spinner.New()
	s.Spinner = spinner.Dot
	s.Style = ui.SpinnerStyle
	return model{
		spinner: s,
		loading: true,
	}
}

func (m model) Init() tea.Cmd {
	return m.spinner.Tick
}

type authSuccessMsg struct{ response *types.ExchangeResponse }
type authErrorMsg struct{ err error }

func (m model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.KeyMsg:
		if msg.Type == tea.KeyCtrlC || msg.Type == tea.KeyEsc {
			return m, tea.Quit
		}
	case authSuccessMsg:
		m.loading = false
		m.done = true
		m.userEmail = msg.response.UserEmail
		m.response = msg.response
		return m, tea.Quit
	case authErrorMsg:
		m.loading = false
		m.err = msg.err
		return m, tea.Quit
	default:
		var cmd tea.Cmd
		m.spinner, cmd = m.spinner.Update(msg)
		return m, cmd
	}
	return m, nil
}

func (m model) View() string {
	if m.loading {
		return fmt.Sprintf("%s Waiting for authentication in the browser...", m.spinner.View())
	}
	return ""
}

// --- Polling and Token Handling ---

// exchangeDeviceCode polls the exchange endpoint until the browser half of the device flow is
// approved, the control plane returns a terminal status, or loginPollTimeout elapses. The
// client timeout is per-request; the deadline below is the overall budget.
func exchangeDeviceCode(deviceCode, exchangeURL string) (*types.ExchangeResponse, error) {
	response, pending, err := pollExchange(deviceCode, exchangeURL, loginPollTimeout)
	if err != nil {
		return nil, err
	}
	if pending {
		return nil, loginAgain(fmt.Sprintf(
			"timed out after %s waiting for the login to be approved in the browser", loginPollTimeout))
	}
	return response, nil
}

// pollExchange asks the exchange endpoint, every loginPollInterval, whether the browser half of
// the sign-in was approved, for at most budget. It returns the control plane's answer once one is
// approved, an error for every terminal status, and pending=true when budget ran out with the
// request still waiting for a person — which is not a failure, because the request stays
// approvable until the control plane's own deadline and `alethia login --poll` picks it up again.
func pollExchange(deviceCode, exchangeURL string, budget time.Duration) (*types.ExchangeResponse, bool, error) {
	// Per-request timeout, never longer than the whole budget: a poll that promised an agent's
	// shell an answer within budget must not spend longer than that on one request.
	client := req.C().SetTimeout(min(loginRequestTimeout, budget))
	deadline := time.Now().Add(budget)
	for {
		var result types.ExchangeResponse
		var errMsg struct {
			Error       string `json:"error"`
			Description string `json:"error_description"`
		}
		resp, err := client.R().
			SetBody(map[string]string{"device_code": deviceCode}).
			SetSuccessResult(&result).
			SetErrorResult(&errMsg).
			Post(exchangeURL)

		if err != nil {
			return nil, false, clierr.Wrap(clierr.CodeNetworkUnreachable,
				fmt.Errorf("failed to connect to server: %w", err))
		}

		if resp.IsSuccessState() {
			return &result, false, nil
		}

		// Terminal, and the ONLY arm that reports a decision a person made. The refusal
		// used to reach nothing: "This isn't me" set browser-local state and the server
		// was never told, so this loop kept polling to its own ten-minute timeout and
		// the terminal — which in the phishing case is the ATTACKER's — learned nothing
		// either way. Matched on the RFC 8628 error code and not on the 403 alone, so an
		// unrelated forbidden still falls through to the generic arm below rather than
		// being reported to the user as a refusal that never happened.
		if resp.StatusCode == http.StatusForbidden && errMsg.Error == deviceAccessDenied {
			detail := errMsg.Description
			if detail == "" {
				detail = "The sign-in was refused in the browser."
			}
			return nil, false, clierr.New(clierr.CodeForbidden, fmt.Sprintf(
				"%s Nothing was shared and no token was issued (%s)",
				detail, deviceAccessDenied))
		}

		if resp.StatusCode == http.StatusGone {
			// Terminal: the device code expired or was already redeemed. Retrying can
			// never succeed, so say what happened instead of spinning.
			return nil, false, loginAgain(fmt.Sprintf(
				"this login code has expired or was already used — run `alethia login` again (HTTP 410): %s",
				errMsg.Error))
		}

		// 404 is our "pending" state and 429 means the control plane is throttling the
		// poll, not rejecting the login — both keep waiting, 429 with a longer back-off.
		// Any other status is fatal.
		wait := loginPollInterval
		if resp.StatusCode == http.StatusTooManyRequests {
			wait = loginPollThrottleInterval
		} else if resp.StatusCode != http.StatusNotFound {
			failure := fmt.Sprintf("authentication failed (HTTP %d): %s", resp.StatusCode, errMsg.Error)
			if resp.StatusCode >= http.StatusInternalServerError {
				return nil, false, clierr.New(clierr.CodeServiceUnavailable, failure)
			}
			return nil, false, loginAgain(failure)
		}

		if time.Until(deadline) <= wait {
			return nil, true, nil
		}
		time.Sleep(wait)
	}
}

// pollForToken is exchangeDeviceCode as the message the spinner's program is sent when the wait ends.
func pollForToken(deviceCode, exchangeURL string) tea.Cmd {
	return func() tea.Msg {
		response, err := exchangeDeviceCode(deviceCode, exchangeURL)
		if err != nil {
			return authErrorMsg{err: err}
		}
		return authSuccessMsg{response: response}
	}
}

// loginAgain is a sign-in that did not complete and can simply be started again.
func loginAgain(message string) *clierr.Error {
	e := clierr.New(clierr.CodeAuthRequired, message)
	e.Hint = "alethia login"
	return e
}

// --- Login Flow Implementation ---

// sessionInfo is what a sign-in or a sign-out reports about the session it touched. It names the
// place a credential is kept and never the credential.
type sessionInfo struct {
	// User is the account the session belongs to.
	User string `json:"user"`
	// Origin is the control plane the session is for.
	Origin string `json:"origin"`
	// StoredIn is "keychain" or "file".
	StoredIn string `json:"stored_in"`
	// Path is the credentials file, when StoredIn is "file".
	Path string `json:"path,omitempty"`
}

// performLoginFlow signs in through the browser and stores the credential. It is the sign-in other
// commands run on the way to their own work, so what it says goes to stderr and their stdout stays
// their own.
func performLoginFlow() error {
	_, err := signInAndSay()
	return err
}

// signInAndSay signs in and names the account on stderr. It is the sign-in of every command but
// login itself, which reports the session as its own result.
func signInAndSay() (signedIn, error) {
	session, err := signIn()
	if err != nil {
		return signedIn{}, err
	}
	ui.SuccessTo(printer.Err, fmt.Sprintf("Signed in as %s.", session.User))
	return session, nil
}

// signedIn is a completed sign-in: the session to report, and the token to carry on with.
type signedIn struct {
	sessionInfo
	// accessToken is the access token the control plane issued.
	accessToken string
	// renewable reports that the credential came with a refresh token.
	renewable bool
}

// signIn runs the device-code flow against the current control plane, stores the credential it
// yields, says where it was stored, and returns the session.
//
// Everything it prints goes to stderr: the URL and the code are instructions to the person, not the
// command's result.
//
// For an agent the wait is bounded by loginPollWindow, not loginPollTimeout: a coding agent's shell
// call must come back with something it can act on, and ten minutes of silence is not that. When the
// window passes with the request still waiting, the request is kept on this machine and the agent is
// told to show the person the link and run `alethia login --poll` (exit 9).
func signIn() (signedIn, error) {
	origin := WebOrigin()
	prefs := loadPreferences()
	if !prefs.HideLoginWarning {
		printer.Note(fmt.Sprintf("No account yet? Create one at %s/auth/signin", origin))
	}

	request := startLoginRequest(origin)
	notice := printer.Err
	fmt.Fprintln(notice, ui.CyanStyle.Render("Please open the following URL in your browser to log in:"))
	fmt.Fprintln(notice, request.VerificationURI)
	fmt.Fprintln(notice)
	fmt.Fprintln(notice, ui.TextStyle.Render("Approve the login only if the browser shows this code:"))
	fmt.Fprintln(notice, ui.CyanStyle.Render(request.UserCode))
	openLoginPage(request.VerificationURI)

	var response *types.ExchangeResponse
	var err error
	if printer.Mode.Agent {
		response, err = awaitApprovalWithin(request, origin)
	} else {
		response, err = awaitApproval(request.DeviceCode, deviceExchangeURL(origin))
	}
	if err != nil {
		return signedIn{}, err
	}
	session, err := storeSignIn(response, origin)
	if err != nil {
		return signedIn{}, err
	}
	if !prefs.HideLoginWarning {
		prefs.HideLoginWarning = true
		savePreferences(prefs)
	}
	return session, nil
}

// storeSignIn keeps the credential an approved sign-in returned, says where it went, and returns
// the session. A sign-in that was approved and returned no credential is refused.
func storeSignIn(response *types.ExchangeResponse, origin string) (signedIn, error) {
	if response.AccessToken == "" {
		return signedIn{}, loginAgain("the control plane approved the sign-in but returned no credential")
	}
	write, err := storeCredential(storedCredential{ExchangeResponse: *response, KeepInFile: loginInsecureStorage})
	if err != nil {
		return signedIn{}, err
	}
	reportCredentialWrite(write, "", true)
	return signedIn{
		sessionInfo: sessionInfo{
			User:     response.UserEmail,
			Origin:   normalizeOrigin(origin),
			StoredIn: string(write.Source),
			Path:     write.Path,
		},
		accessToken: response.AccessToken,
		renewable:   response.RefreshToken != "",
	}, nil
}

// deviceExchangeURL is where origin's control plane redeems an approved device code.
func deviceExchangeURL(origin string) string {
	return strings.TrimRight(origin, "/") + "/api/auth/cli/exchange"
}

// openLoginPage opens the sign-in page in the system browser unless --no-browser was passed. A
// browser that cannot be opened is a note, not a failure: the link is printed either way.
func openLoginPage(link string) {
	if loginNoBrowser {
		return
	}
	if err := openBrowser(link); err != nil {
		printer.Note("Could not open a browser automatically. Open the URL above yourself.")
	}
}

// awaitApprovalWithin is the agent's wait: the request is kept on this machine first, so whatever
// happens to this call `alethia login --poll` can finish it, and then origin's exchange is asked for
// at most loginPollWindow.
func awaitApprovalWithin(request loginRequest, origin string) (*types.ExchangeResponse, error) {
	if err := saveLoginRequest(request); err != nil {
		return nil, err
	}
	printer.Progress("Waiting for the sign-in to be approved in the browser")
	response, pending, err := pollExchange(request.DeviceCode, deviceExchangeURL(origin), loginPollWindow)
	if err != nil {
		forgetLoginRequest()
		return nil, err
	}
	if pending {
		return nil, errLoginPending(request)
	}
	forgetLoginRequest()
	return response, nil
}

// errLoginInterrupted is a sign-in the person stopped before the browser half was approved.
var errLoginInterrupted = clierr.New(clierr.CodeInterrupted, "the sign-in was cancelled before it was approved")

// awaitApproval waits for the browser half of the sign-in and returns the control plane's answer.
//
// A person at a terminal gets a spinner, drawn on stderr. An agent, a pipeline or a redirected
// stdin gets one plain progress line instead: there is nobody to animate for, and the spinner's
// program would try to read keys from a terminal that is not there.
func awaitApproval(deviceCode, exchangeURL string) (*types.ExchangeResponse, error) {
	if printer.Mode.NoInput {
		printer.Progress("Waiting for the sign-in to be approved in the browser")
		return exchangeDeviceCode(deviceCode, exchangeURL)
	}
	poll := pollForToken(deviceCode, exchangeURL)

	options := append([]tea.ProgramOption{tea.WithOutput(os.Stderr)}, loginProgramOptions...)
	p := tea.NewProgram(initialModel(), options...)
	go func() {
		// This is a bit of a hack to ensure the Bubble Tea UI has time to render before polling starts
		time.Sleep(100 * time.Millisecond)
		p.Send(poll())
	}()

	final, err := p.Run()
	if err != nil {
		return nil, fmt.Errorf("an error occurred during login: %w", err)
	}
	// The program was started with a model, so that is what it ends with.
	finished, _ := final.(model)
	switch {
	case finished.err != nil:
		return nil, finished.err
	case finished.response != nil:
		return finished.response, nil
	}
	return nil, errLoginInterrupted
}

// --- A sign-in that returns at once (agents) ---
//
// A coding agent runs `alethia login` in a shell call that its harness kills after a minute or two,
// and it sees what the call printed only when the call ends. A login that waits for the browser
// therefore hands the person the link too late, or never. So an agent's sign-in is RFC 8628 split in
// two calls: `--no-wait` registers the request and returns the link, the code and the device code at
// once; `--poll` waits at most loginPollWindow for a person to approve it, and exits 9 while nobody
// has. The pending request is kept in an owner-only file on this machine, so `--poll` needs no value
// copied out of the first call and the device code never has to go on a command line.

// loginPollWindow is the longest one `alethia login --poll` (or an agent's `alethia login`) waits
// for the approval. Under two minutes, so it returns inside a coding agent's shell-call limit.
var loginPollWindow = 90 * time.Second

// loginRequestDefaultTTL is how long a registered request stays approvable when the control plane
// does not say: the console's PENDING_DEVICE_CODE_TTL_MS (apps/console/lib/auth/cli-device-code.ts).
const loginRequestDefaultTTL = 10 * time.Minute

// loginRequestStatusPending is the status of a sign-in that waits for a person.
const loginRequestStatusPending = "pending"

// loginPollCommand is the command that finishes a pending sign-in.
const loginPollCommand = "alethia login --poll"

// loginPollLast is --poll's value when it is given none: finish the sign-in this machine started
// last. A device code is a UUID, so it can never be mistaken for this word.
const loginPollLast = "last"

// loginRequest is a sign-in that waits for a person: the page to open, the code that page must
// show, and the device code that redeems it once approved. It is `--no-wait`'s result, and what
// this machine keeps until the sign-in finishes. The field names are RFC 8628 §3.2's.
type loginRequest struct {
	// Status is "pending".
	Status string `json:"status"`
	// VerificationURI is the page the person opens to approve the sign-in.
	VerificationURI string `json:"verification_uri"`
	// UserCode is the code the page must show; approve only when it matches.
	UserCode string `json:"user_code"`
	// DeviceCode redeems the approved sign-in, once, before ExpiresAt.
	DeviceCode string `json:"device_code"`
	// ExpiresIn is how many seconds the request stays approvable, counted from when it was made.
	ExpiresIn int `json:"expires_in"`
	// ExpiresAt is the moment it stops being approvable, in RFC 3339.
	ExpiresAt string `json:"expires_at"`
	// Interval is the fewest seconds between two polls.
	Interval int `json:"interval"`
	// Origin is the control plane the request was made at.
	Origin string `json:"origin"`
	// Next is the command that finishes the sign-in.
	Next string `json:"next"`
}

// loginRequestColumns are the csv columns of a loginRequest.
var loginRequestColumns = []string{"status", "verification_uri", "user_code", "expires_at", "next"}

// Table returns the request as one csv row. The device code has no column: a csv lands in files
// and spreadsheets, and the person needs only the link and the code.
func (r loginRequest) Table() ui.TableSpec {
	return ui.TableSpec{
		Columns: loginRequestColumns,
		Rows:    [][]string{{r.Status, r.VerificationURI, r.UserCode, r.ExpiresAt, r.Next}},
	}
}

// startLoginRequest mints a device code and a user code, registers them with origin's control
// plane, and returns the request. Registration is best-effort, as it is for every sign-in: a control
// plane that predates it still signs the person in, and the failure is reported on stderr.
func startLoginRequest(origin string) loginRequest {
	deviceCode := uuid.New().String()
	// RFC 8628 user_code: the browser shows the code it is about to approve and the user
	// compares it against this line. The alphabet is URL-safe, so it needs no escaping.
	userCode := newUserCode()
	base := strings.TrimRight(origin, "/")

	// Register BEFORE the URL is printed, so the consent screen the user is about to open
	// already has something to name. Best-effort: a control plane that predates this route
	// answers 404 and the login still works, it just shows less.
	//
	// The failure is REPORTED rather than swallowed. Silently degrading would leave the
	// user comparing a code and reading a requester line with no way to know that neither
	// was checked against anything.
	registered, err := registerDeviceRequest(base+"/api/auth/cli/start", deviceCode, userCode)
	if err != nil {
		printer.Warn(fmt.Sprintf(
			"could not register this login with the control plane (%v). "+
				"The browser will show fewer details about this request.", err))
	}
	ttl := loginRequestDefaultTTL
	if registered.ExpiresIn > 0 {
		ttl = time.Duration(registered.ExpiresIn) * time.Second
	}
	interval := int(loginPollInterval / time.Second)
	if registered.Interval > 0 {
		interval = registered.Interval
	}
	return loginRequest{
		Status:          loginRequestStatusPending,
		VerificationURI: fmt.Sprintf("%s/cli/login?device_code=%s&user_code=%s", base, deviceCode, userCode),
		UserCode:        userCode,
		DeviceCode:      deviceCode,
		ExpiresIn:       int(ttl / time.Second),
		ExpiresAt:       time.Now().Add(ttl).UTC().Format(time.RFC3339),
		Interval:        interval,
		Origin:          normalizeOrigin(origin),
		Next:            loginPollCommand,
	}
}

// loginRequestPath is the file a pending sign-in is kept in, beside the credentials file.
func loginRequestPath() (string, error) {
	path, err := getCredentialsPath()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(path), "login-request.json"), nil
}

// saveLoginRequest keeps request on this machine, for the owner alone, so `alethia login --poll`
// can finish it. The device code redeems the sign-in once it is approved, so the file is written
// like the credentials file: owner-only, beside it, and replaced whole.
func saveLoginRequest(request loginRequest) error {
	path, err := loginRequestPath()
	if err == nil {
		err = writeLoginRequestFile(path, request)
	}
	if err != nil {
		return fmt.Errorf("the sign-in could not be kept on this machine: %w", err)
	}
	return nil
}

// writeLoginRequestFile writes request to path as an owner-only (0600) file in an owner-only
// directory, beside the destination first and then renamed into place, so a reader never sees half
// of it.
func writeLoginRequestFile(path string, request loginRequest) error {
	dir := filepath.Dir(path)
	if err := ensureConfigDir(dir); err != nil {
		return err
	}
	// Every field is a string or an int, so encoding cannot fail.
	data, _ := json.Marshal(request)
	tmp, err := os.CreateTemp(dir, ".login-request-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Chmod(credentialsFileMode)
	_, writeErr := tmp.Write(data)
	if closeErr := tmp.Close(); writeErr == nil {
		writeErr = closeErr
	}
	if writeErr == nil {
		writeErr = os.Rename(tmpPath, path)
	}
	if writeErr != nil {
		_ = os.Remove(tmpPath)
	}
	return writeErr
}

// loadLoginRequest returns the sign-in this machine keeps, and false when there is none or the file
// cannot be read as one.
func loadLoginRequest() (loginRequest, bool) {
	path, err := loginRequestPath()
	if err != nil {
		return loginRequest{}, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return loginRequest{}, false
	}
	var request loginRequest
	if json.Unmarshal(data, &request) != nil || request.DeviceCode == "" {
		return loginRequest{}, false
	}
	return request, true
}

// forgetLoginRequest removes the kept sign-in. Best-effort: the request it held can no longer be
// redeemed by then, approved, refused or expired.
func forgetLoginRequest() {
	if path, err := loginRequestPath(); err == nil {
		_ = os.Remove(path)
	}
}

// expired reports whether the request is past the moment it stops being approvable. A request
// whose deadline cannot be read is treated as expired.
func (r loginRequest) expired(now time.Time) bool {
	at, err := time.Parse(time.RFC3339, r.ExpiresAt)
	return err != nil || !now.Before(at)
}

// errLoginPending is a sign-in still waiting for a person. Exit 9, the code that always means "a
// person has to confirm or approve something"; repeating `alethia login --poll` is the next step.
func errLoginPending(request loginRequest) *clierr.Error {
	message := "the sign-in is waiting for a person to approve it in the browser"
	if request.VerificationURI != "" {
		message = fmt.Sprintf("the sign-in is waiting for a person to open %s and approve code %s (it expires at %s)",
			request.VerificationURI, request.UserCode, request.ExpiresAt)
	}
	e := clierr.New(clierr.CodeApprovalRequired, message)
	e.Hint = loginPollCommand
	e.Retryable = true
	return e
}

// errNoLoginRequest is `--poll` with nothing to finish on this machine.
var errNoLoginRequest = refusal(clierr.CodeNotFound, "alethia login --no-wait",
	"no sign-in is waiting on this machine: start one first")

// runLoginStart is `alethia login --no-wait`: it registers a sign-in, opens the page unless
// --no-browser, keeps the request on this machine and returns it without waiting.
func runLoginStart() (loginRequest, error) {
	request := startLoginRequest(WebOrigin())
	if err := saveLoginRequest(request); err != nil {
		return loginRequest{}, err
	}
	openLoginPage(request.VerificationURI)
	return request, nil
}

// runLoginPoll is `alethia login --poll`: it finishes the sign-in this machine keeps, or the one
// deviceCode names, waiting at most loginPollWindow for a person to approve it.
func runLoginPoll(deviceCode string) (MutationResult, error) {
	if _, source := suppliedToken(); source != "" {
		return MutationResult{}, errLoginWithSuppliedToken(source)
	}
	origin := WebOrigin()
	request, kept := loadLoginRequest()
	// forget removes the kept request once nothing can redeem it — and only when it is the one
	// being finished: a device code passed for another request leaves this machine's alone.
	forget := forgetLoginRequest
	switch {
	case deviceCode != "" && (!kept || request.DeviceCode != deviceCode):
		forget = func() {}
		if _, err := uuid.Parse(deviceCode); err != nil {
			return MutationResult{}, refusal(clierr.CodeInvalidFlag, "",
				"invalid --poll %q: a device code is the device_code `alethia login --no-wait` printed", deviceCode)
		}
		// A code this machine did not keep: its page and its deadline are unknown here, and the
		// control plane alone says whether it is still pending.
		request = loginRequest{DeviceCode: deviceCode, Origin: normalizeOrigin(origin)}
	case !kept:
		return MutationResult{}, errNoLoginRequest
	case request.Origin != normalizeOrigin(origin):
		return MutationResult{}, refusal(clierr.CodeConflict, "alethia login --no-wait",
			"the sign-in waiting on this machine was started at %s, and the CLI now points at %s", request.Origin, normalizeOrigin(origin))
	case request.expired(time.Now()):
		forget()
		return MutationResult{}, loginAgain("the sign-in waiting on this machine expired before it was approved: start a new one")
	}

	response, pending, err := pollExchange(request.DeviceCode, deviceExchangeURL(origin), loginPollWindow)
	if err != nil {
		// Refused, expired, already used: nothing can redeem it any more.
		forget()
		return MutationResult{}, err
	}
	if pending {
		return MutationResult{}, errLoginPending(request)
	}
	forget()
	session, err := storeSignIn(response, origin)
	if err != nil {
		return MutationResult{}, err
	}
	prefs := loadPreferences()
	if !prefs.HideLoginWarning {
		prefs.HideLoginWarning = true
		savePreferences(prefs)
	}
	return sessionResult(ResultCreated, session.sessionInfo), nil
}

// printLoginRequest writes a pending sign-in for a person: the page, the code, and the command that
// finishes it.
func printLoginRequest(w io.Writer, r loginRequest) {
	fmt.Fprintln(w, ui.CyanStyle.Render("Open this page to sign in:"))
	fmt.Fprintln(w, r.VerificationURI)
	fmt.Fprintln(w, ui.TextStyle.Render("Approve it only if the page shows this code:"))
	fmt.Fprintln(w, ui.CyanStyle.Render(r.UserCode))
	fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf("Then run %s. The request expires at %s.", r.Next, r.ExpiresAt)))
}

// --- Cobra Command ---

var (
	forceLogin     bool
	loginWebOrigin string
	// loginNoBrowser leaves the browser closed: the URL is printed for the person to open, on this
	// machine or another.
	loginNoBrowser bool
	// loginInsecureStorage keeps the credential in the owner-only file even where a system keychain
	// is available.
	loginInsecureStorage bool
	// loginNoWait starts the sign-in and returns without waiting for the browser.
	loginNoWait bool
	// loginPoll finishes a pending sign-in: loginPollLast for the one kept on this machine, or a
	// device code.
	loginPoll string
)

// sessionKind is the kind a sign-in and a sign-out name in their result.
const sessionKind = "session"

// sessionResult builds the result of a command that created, kept or removed a session.
func sessionResult(action ResultAction, info sessionInfo) MutationResult {
	return MutationResult{
		ID:     credentialAccount(info.Origin),
		Kind:   sessionKind,
		Action: action,
		Object: info,
	}
}

// errLoginWithSuppliedToken refuses a sign-in while a token is supplied directly: every command
// would go on using the supplied token, so the sign-in would change nothing the person can see.
func errLoginWithSuppliedToken(source credentialSource) *clierr.Error {
	name := ServiceTokenEnv
	if source == credentialFromFlag {
		name = "--token"
	}
	e := clierr.New(clierr.CodeConflict, fmt.Sprintf(
		"%s is set, and every command uses it ahead of a stored sign-in, so signing in would change nothing", name))
	e.Hint = fmt.Sprintf("remove %s, then run `alethia login`; `alethia auth status` shows the credential in use", name)
	return e
}

// runLogin is the body of `alethia login`: it keeps a session that is already there unless asked to
// replace it, and otherwise signs in. It returns the result and prints nothing on stdout.
//
// With --no-wait, and always for an agent, the sign-in is started and NOT waited for: the request
// comes back instead of the session, and `alethia login --poll` finishes it.
func runLogin() (MutationResult, *loginRequest, error) {
	if _, source := suppliedToken(); source != "" {
		return MutationResult{}, nil, errLoginWithSuppliedToken(source)
	}

	if !forceLogin {
		if _, err := getAuthTokenInternal(false); err == nil {
			cred, source, _ := loadStoredCredential()
			printer.Note(fmt.Sprintf("You are already logged in as: %s", cred.UserEmail))
			again, err := askLoginAgain(cred.UserEmail)
			if err != nil {
				return MutationResult{}, nil, err
			}
			if !again {
				if !promptsEnabled() {
					printer.Note("Use --force to log in again.")
				}
				info := sessionInfo{User: cred.UserEmail, Origin: normalizeOrigin(WebOrigin()), StoredIn: string(source)}
				if source == credentialFromFile {
					info.Path, _ = getCredentialsPath()
				}
				return sessionResult(ResultUnchanged, info), nil, nil
			}
		}
	}

	if loginNoWait || printer.Mode.Agent {
		request, err := runLoginStart()
		if err != nil {
			return MutationResult{}, nil, err
		}
		return MutationResult{}, &request, nil
	}

	session, err := signIn()
	if err != nil {
		return MutationResult{}, nil, err
	}
	return sessionResult(ResultCreated, session.sessionInfo), nil, nil
}

// `alethia login` asks ONE question, and only when there is something to decide.
//
// A first sign-in asks nothing: login works with zero input, and putting a form in front of the
// single most frequent command in the product would cost every user a keystroke to collect an
// answer that almost never changes. The control-plane URL stays flag-only here — it is a
// once-per-machine setting, `alethia init` is the guided form for it, and `--web-origin` below is
// the flag, so the contract stays complete either way.
//
// The question is `--force`'s, asked when a session ALREADY exists. That is the one moment login
// needs a decision from the person. On a terminal it offers the choice (askLoginAgain); with
// prompting disabled it keeps the session, says so, and exits 0, so a script's behaviour is
// unchanged.
var loginCmd = &cobra.Command{
	Use:   "login",
	Short: "Sign in to the control plane from the browser",
	Long: `Sign in to the Alethia control plane through the browser device-code flow.

Needs no input: it prints a URL and a code, opens the browser, and waits for you to
approve the code there. The URL, the code and every notice go to stderr; the result
goes to stdout, as a sentence or as json under --output json.

A coding agent's shell must never sit waiting on a browser, so a sign-in can be split
in two calls. --no-wait starts it and returns at once with the page to open, the code
that page must show and the device code (json: verification_uri, user_code,
device_code, expires_in). --poll then waits at most 90 seconds for a person to approve
it: it exits 0 signed in, or 9 while the sign-in is still waiting, and can simply be
run again until the request expires (10 minutes). The request is kept in an owner-only
file on this machine, so --poll needs no value; --poll <device_code> names one. In
agent mode login always behaves as --no-wait.

The credential is stored in the operating system's credential store (Keychain on
macOS, the Secret Service on Linux, Credential Manager on Windows). Where there is
none — a container, a CI runner, a Linux host with no desktop session — it is stored
in an owner-only file in the CLI's configuration directory, and login says which of
the two it used. --insecure-storage chooses the file. A credential is used only for
the control plane that issued it.

In a pipeline do not log in: set ALETHIA_TOKEN to a token from 'alethia token create'.
While ALETHIA_TOKEN or --token is set, login refuses, because every command would
keep using that token. Use 'alethia init' for the guided first-run setup, and
'alethia auth status' to see which credential is in use.`,
	Args: loginArgs,
	Run: func(cmd *cobra.Command, args []string) {
		polling := cmd.Flags().Changed(loginFlagPoll)
		if polling && loginNoWait {
			fail(refusal(clierr.CodeInvalidUsage, "",
				"--no-wait starts a sign-in and --poll finishes one: pass one or the other"))
			return
		}
		// Persist a control-plane URL passed for this login (self-host/dev). Its confirmation is a
		// notice, so it goes to stderr with the rest of them.
		if loginWebOrigin != "" {
			if err := runConfigSet(printer.Err, "web-origin", loginWebOrigin); err != nil {
				fail(err)
				return
			}
		}

		if polling {
			result, err := runLoginPoll(loginPollTarget(args))
			if err != nil {
				fail(err)
				return
			}
			firstRunEmit(result, func(w io.Writer) { printSession(w, result) })
			return
		}

		result, request, err := runLogin()
		if err != nil {
			fail(err)
			return
		}
		if request != nil {
			firstRunEmit(*request, func(w io.Writer) { printLoginRequest(w, *request) })
			return
		}
		if err := printer.Result(result, func(w io.Writer) { printSession(w, result) }); err != nil {
			fail(err)
		}
	},
}

// loginFlagPoll is the flag that finishes a pending sign-in.
const loginFlagPoll = "poll"

// loginArgs admits one positional and only one: the device code of `--poll <device_code>`. --poll
// takes an optional value, so the flag parser reads `--poll X` as a bare --poll followed by X.
func loginArgs(cmd *cobra.Command, args []string) error {
	if len(args) == 0 {
		return nil
	}
	if len(args) == 1 && cmd.Flags().Changed(loginFlagPoll) && loginPoll == loginPollLast {
		return nil
	}
	return refusal(clierr.CodeInvalidUsage, "alethia login --help",
		"login takes no arguments (a device code goes after --poll)")
}

// loginPollTarget is the device code --poll was given, or empty for the sign-in kept on this
// machine.
func loginPollTarget(args []string) string {
	if loginPoll != loginPollLast {
		return strings.TrimSpace(loginPoll)
	}
	if len(args) == 1 {
		return strings.TrimSpace(args[0])
	}
	return ""
}

// printSession writes the one sentence a person reads for a sign-in result.
func printSession(w io.Writer, result MutationResult) {
	info, _ := result.Object.(sessionInfo)
	if result.Action == ResultUnchanged {
		ui.InfoTo(w, fmt.Sprintf("Signed in as %s. The session was kept.", info.User))
		return
	}
	ui.SuccessTo(w, fmt.Sprintf("Signed in as %s.", info.User))
}

// askLoginAgain is `--force` asked as a question: with a session already stored, it offers to keep
// it or to sign in again. It returns false without asking when prompting is disabled (--no-input, or
// no terminal) — the headless answer is "keep the session", the same one login gave before this
// question existed. "Keep" is the first option, so pressing enter changes nothing.
func askLoginAgain(email string) (bool, error) {
	if !promptsEnabled() {
		return false, nil
	}
	again := false
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[bool]().
			Title(fmt.Sprintf("Signed in as %s. Sign in again?", email)).
			Description("Signing in again replaces the stored session — to switch accounts, for instance.").
			Options(
				huh.NewOption("Keep this session", false),
				huh.NewOption("Sign in again (same as --force)", true),
			).
			Value(&again),
	)); err != nil {
		return false, err
	}
	return again, nil
}

func init() {
	rootCmd.AddCommand(loginCmd)
	loginCmd.Flags().BoolVarP(&forceLogin, "force", "f", false, "Sign in again even when a session is already stored")
	loginCmd.Flags().StringVar(&loginWebOrigin, "web-origin", "", "Control-plane URL to use & persist (self-host/dev)")
	loginCmd.Flags().BoolVar(&loginNoBrowser, "no-browser", false, "Print the sign-in URL without opening a browser")
	loginCmd.Flags().BoolVar(&loginInsecureStorage, "insecure-storage", false,
		"Store the credential in an owner-only file instead of the system keychain")
	loginCmd.Flags().BoolVar(&loginNoWait, "no-wait", false,
		"Start the sign-in and return at once with the page, the code and the device code (finish it with --poll)")
	loginCmd.Flags().StringVar(&loginPoll, loginFlagPoll, "",
		"Finish a sign-in started with --no-wait, waiting at most 90 seconds (exits 9 while it still waits). "+
			"Alone: the one started on this machine; or name its `device_code`")
	loginCmd.Flags().Lookup(loginFlagPoll).NoOptDefVal = loginPollLast
}
