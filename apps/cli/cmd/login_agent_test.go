// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The agent half of `alethia login` (DECISIONS A-28, beta exit Z-10): `--no-wait` returns the link,
// the code and the device code at once, `--poll` finishes the sign-in within one shell call, and no
// call an agent makes waits on a browser for longer than two minutes.

// loginAgentServer is a control plane whose exchange route answers what the test sets: 404 while
// nobody has approved, the credential once somebody has, or a refusal.
type loginAgentServer struct {
	mu sync.Mutex
	// status is the exchange's answer: 0 or 404 pending, 200 approved, anything else as it is.
	status int
	// body is the exchange's error body for a status that is not 200 or 404.
	body map[string]string
	// exchanged are the device codes the exchange was asked for, in order.
	exchanged []string
	// starts counts the registrations.
	starts int
	// token is the access token an approved exchange hands out.
	token string
}

// serve answers the sign-in routes.
func (s *loginAgentServer) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch r.URL.Path {
	case "/api/auth/cli/start":
		s.starts++
		authCovJSON(w, http.StatusOK, map[string]int{"expires_in": 600, "interval": 2})
	case "/api/auth/cli/exchange":
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.exchanged = append(s.exchanged, body["device_code"])
		switch s.status {
		case 0, http.StatusNotFound:
			authCovJSON(w, http.StatusNotFound, map[string]string{"error": "authorization_pending"})
		case http.StatusOK:
			authCovJSON(w, http.StatusOK, types.ExchangeResponse{
				AccessToken: s.token, RefreshToken: keychainRefreshCanary, UserEmail: "ada@x.com",
			})
		default:
			authCovJSON(w, s.status, s.body)
		}
	default:
		authCovJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	}
}

// set changes what the exchange answers.
func (s *loginAgentServer) set(status int, body map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status, s.body = status, body
}

// calls returns the device codes the exchange was asked for and the number of registrations.
func (s *loginAgentServer) calls() ([]string, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.exchanged...), s.starts
}

// loginAgentEnv points the CLI at a fresh loginAgentServer in a fresh home, with no supplied token,
// a short poll window and a browser that is recorded rather than opened.
func loginAgentEnv(t *testing.T) (*loginAgentServer, *[]string) {
	t.Helper()
	isolatedHome(t)
	t.Setenv(ServiceTokenEnv, "")
	// An in-memory keychain: nothing a test signs in with reaches the real one.
	useCredentialStore(t, &scriptedStore{entries: map[string]string{}})
	s := &loginAgentServer{token: makeToken(t, time.Now().Add(time.Hour))}
	authCovServer(t, s.serve)
	opened := &[]string{}
	prevBrowser, prevWindow, prevInterval := openBrowser, loginPollWindow, loginPollInterval
	openBrowser = func(u string) error { *opened = append(*opened, u); return nil }
	loginPollWindow, loginPollInterval = 30*time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { openBrowser, loginPollWindow, loginPollInterval = prevBrowser, prevWindow, prevInterval })
	return s, opened
}

// startPending runs `alethia login --no-wait` and returns the request it printed.
func startPending(t *testing.T, extra ...string) loginRequest {
	t.Helper()
	stdout, stderr, code := authRun(t, append([]string{"login", "--no-wait", "--output", "json"}, extra...)...)
	if code != 0 {
		t.Fatalf("login --no-wait exited %d\n%s", code, stderr)
	}
	var request loginRequest
	if err := json.Unmarshal([]byte(stdout), &request); err != nil {
		t.Fatalf("stdout is not one json object: %v\n%q", err, stdout)
	}
	return request
}

// --no-wait returns at once with verification_uri, user_code and device_code, asks the exchange
// nothing, stores no credential, and keeps the request in an owner-only file.
func TestLoginAgent_NoWaitPrintsTheRequestAndReturns(t *testing.T) {
	s, opened := loginAgentEnv(t)
	begun := time.Now()
	request := startPending(t)
	if elapsed := time.Since(begun); elapsed > 5*time.Second {
		t.Errorf("--no-wait took %s", elapsed)
	}
	if request.Status != loginRequestStatusPending || request.DeviceCode == "" || request.UserCode == "" ||
		!strings.Contains(request.VerificationURI, "/cli/login?device_code="+request.DeviceCode) ||
		!strings.Contains(request.VerificationURI, "user_code="+request.UserCode) {
		t.Errorf("request = %+v", request)
	}
	if request.ExpiresIn != 600 || request.Interval != 2 || request.Next != loginPollCommand {
		t.Errorf("the control plane's deadline and interval, or the next step, are wrong: %+v", request)
	}
	exchanged, starts := s.calls()
	if len(exchanged) != 0 {
		t.Errorf("--no-wait polled the exchange %d time(s)", len(exchanged))
	}
	if starts != 1 {
		t.Errorf("the request was registered %d times, want once", starts)
	}
	if len(*opened) != 1 || (*opened)[0] != request.VerificationURI {
		t.Errorf("the browser was opened at %v, want the sign-in page once", *opened)
	}
	if _, _, err := loadStoredCredential(); err == nil {
		t.Error("a sign-in nobody approved stored a credential")
	}
	path, err := loginRequestPath()
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("the request is not kept on this machine: %v", err)
	}
	if mode := info.Mode().Perm(); mode != credentialsFileMode {
		t.Errorf("the kept request is mode %o, want %o", mode, credentialsFileMode)
	}
	kept, ok := loadLoginRequest()
	if !ok || kept.DeviceCode != request.DeviceCode {
		t.Errorf("the kept request %+v is not the printed one", kept)
	}
}

// --no-browser leaves the browser closed under --no-wait too.
func TestLoginAgent_NoWaitHonoursNoBrowser(t *testing.T) {
	_, opened := loginAgentEnv(t)
	startPending(t, "--no-browser")
	if len(*opened) != 0 {
		t.Errorf("--no-browser opened %v", *opened)
	}
}

// An agent's plain `alethia login` is --no-wait: it returns the request and never waits.
func TestLoginAgent_AgentModeNeverWaits(t *testing.T) {
	s, _ := loginAgentEnv(t)
	stdout, stderr, code := authRun(t, "login", "--agent", "yes")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	if !strings.Contains(stdout, `"device_code"`) || !strings.Contains(stdout, `"verification_uri"`) {
		t.Errorf("stdout is not the pending request: %q", stdout)
	}
	if exchanged, _ := s.calls(); len(exchanged) != 0 {
		t.Errorf("an agent's login waited on the exchange (%d polls)", len(exchanged))
	}
}

// --poll while nobody has approved exits 9, approval_required, retryable, says what to open, keeps
// the request, and returns within the window.
func TestLoginAgent_PollWhilePendingExitsNine(t *testing.T) {
	s, _ := loginAgentEnv(t)
	request := startPending(t)
	begun := time.Now()
	stdout, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if elapsed := time.Since(begun); elapsed > 5*time.Second {
		t.Errorf("--poll took %s with a %s window", elapsed, loginPollWindow)
	}
	if code != clierr.ExitInputRequired {
		t.Fatalf("exit %d, want %d\n%s", code, clierr.ExitInputRequired, stderr)
	}
	if stdout != "" {
		t.Errorf("a pending poll wrote on stdout: %q", stdout)
	}
	env := lastErrorEnvelope(t, stderr)
	if env.Error.Code != clierr.CodeApprovalRequired || env.Error.Hint != loginPollCommand ||
		!strings.Contains(env.Error.Message, request.UserCode) || !strings.Contains(env.Error.Message, request.VerificationURI) {
		t.Errorf("error = %+v", env.Error)
	}
	if !strings.Contains(stderr, `"retryable":true`) {
		t.Errorf("a pending sign-in is not marked retryable:\n%s", stderr)
	}
	if exchanged, _ := s.calls(); len(exchanged) == 0 || exchanged[0] != request.DeviceCode {
		t.Errorf("the exchange was asked for %v, want the kept device code", exchanged)
	}
	if _, ok := loadLoginRequest(); !ok {
		t.Error("a pending poll forgot the request")
	}
}

// --poll after the approval signs in, stores the credential, forgets the request, and never prints
// the credential.
func TestLoginAgent_PollAfterApprovalSignsIn(t *testing.T) {
	s, _ := loginAgentEnv(t)
	startPending(t)
	s.set(http.StatusOK, nil)
	stdout, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	var result struct {
		Kind   string      `json:"kind"`
		Action string      `json:"action"`
		Object sessionInfo `json:"object"`
	}
	if err := json.Unmarshal([]byte(stdout), &result); err != nil || result.Kind != sessionKind ||
		result.Action != string(ResultCreated) || result.Object.User != "ada@x.com" {
		t.Errorf("result = %+v (%v)\n%q", result, err, stdout)
	}
	if cred, _, err := loadStoredCredential(); err != nil || cred.AccessToken != s.token {
		t.Errorf("the approved credential was not stored: %v", err)
	}
	if _, ok := loadLoginRequest(); ok {
		t.Error("a finished sign-in left its request behind")
	}
	if found := leaked([]string{s.token, keychainRefreshCanary}, stdout, stderr); len(found) > 0 {
		t.Errorf("the credential was printed: %v", found)
	}
}

// `--poll <device_code>` and `--poll=<device_code>` both finish the request the code names.
func TestLoginAgent_PollTakesADeviceCode(t *testing.T) {
	for name, form := range map[string]func(string) []string{
		"space":  func(code string) []string { return []string{"login", "--poll", code} },
		"equals": func(code string) []string { return []string{"login", "--poll=" + code} },
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := loginAgentEnv(t)
			request := startPending(t)
			forgetLoginRequest()
			s.set(http.StatusOK, nil)
			_, stderr, code := authRun(t, append(form(request.DeviceCode), "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d\n%s", code, stderr)
			}
			if exchanged, _ := s.calls(); len(exchanged) != 1 || exchanged[0] != request.DeviceCode {
				t.Errorf("the exchange was asked for %v, want %s", exchanged, request.DeviceCode)
			}
		})
	}
}

// Every way --poll cannot finish a sign-in has its class, and a refused, expired or used request is
// forgotten, because nothing can redeem it any more.
func TestLoginAgent_PollRefusals(t *testing.T) {
	for name, tc := range map[string]struct {
		setup  func(t *testing.T, s *loginAgentServer)
		args   []string
		exit   int
		code   string
		says   string
		forget bool
	}{
		"nothing to finish": {
			setup: func(t *testing.T, s *loginAgentServer) { forgetLoginRequest() },
			args:  []string{"login", "--poll"}, exit: clierr.ExitNotFound, code: clierr.CodeNotFound, says: "--no-wait",
		},
		"refused in the browser": {
			setup: func(t *testing.T, s *loginAgentServer) {
				s.set(http.StatusForbidden, map[string]string{"error": deviceAccessDenied})
			},
			args: []string{"login", "--poll"}, exit: clierr.ExitForbidden, code: clierr.CodeForbidden, says: "refused", forget: true,
		},
		"expired or used at the control plane": {
			setup: func(t *testing.T, s *loginAgentServer) { s.set(http.StatusGone, map[string]string{"error": "expired"}) },
			args:  []string{"login", "--poll"}, exit: clierr.ExitAuth, code: clierr.CodeAuthRequired, says: "expired", forget: true,
		},
		"expired on this machine": {
			setup: func(t *testing.T, s *loginAgentServer) {
				kept, _ := loadLoginRequest()
				kept.ExpiresAt = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
				if err := saveLoginRequest(kept); err != nil {
					t.Fatal(err)
				}
			},
			args: []string{"login", "--poll"}, exit: clierr.ExitAuth, code: clierr.CodeAuthRequired, says: "expired", forget: true,
		},
		"a device code that is not one": {
			args: []string{"login", "--poll", "not-a-code"}, exit: clierr.ExitUsage, code: clierr.CodeInvalidFlag, says: "device code",
		},
		"--no-wait and --poll": {
			args: []string{"login", "--poll", "--no-wait"}, exit: clierr.ExitUsage, code: clierr.CodeInvalidUsage, says: "one or the other",
		},
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := loginAgentEnv(t)
			startPending(t)
			if tc.setup != nil {
				tc.setup(t, s)
			}
			stdout, stderr, code := authRun(t, append(tc.args, "--output", "json")...)
			if code != tc.exit {
				t.Fatalf("exit %d, want %d\n%s", code, tc.exit, stderr)
			}
			if stdout != "" {
				t.Errorf("a refusal wrote on stdout: %q", stdout)
			}
			env := lastErrorEnvelope(t, stderr)
			if env.Error.Code != tc.code || !strings.Contains(env.Error.Message+env.Error.Hint, tc.says) {
				t.Errorf("error = %+v, want code %s saying %q", env.Error, tc.code, tc.says)
			}
			if _, kept := loadLoginRequest(); tc.forget && kept {
				t.Error("a request nothing can redeem was kept")
			}
		})
	}
}

// login takes one positional, and only as the device code of `--poll <device_code>`.
func TestLoginAgent_ArgumentsOnlyAfterPoll(t *testing.T) {
	t.Cleanup(resetAllFlags)
	resetAllFlags()
	if err := loginArgs(loginCmd, []string{"something"}); err == nil {
		t.Error("an argument without --poll was accepted")
	}
	if err := loginCmd.Flags().Set(loginFlagPoll, loginPollLast); err != nil {
		t.Fatal(err)
	}
	if err := loginArgs(loginCmd, []string{"a", "b"}); err == nil {
		t.Error("two arguments after --poll were accepted")
	}
	if err := loginArgs(loginCmd, []string{"a"}); err != nil {
		t.Errorf("the device code after --poll was refused: %v", err)
	}
	if got := loginPollTarget([]string{" a "}); got != "a" {
		t.Errorf("loginPollTarget = %q, want a", got)
	}
}

// A sign-in another command starts for an agent (init, up) waits at most the poll window, keeps the
// request, and exits 9 pointing at `alethia login --poll`.
func TestLoginAgent_SignInForAnAgentIsBounded(t *testing.T) {
	loginAgentEnv(t)
	prev := printer
	p := *printer
	p.Mode.Agent, p.Mode.NoInput = true, true
	printer = &p
	t.Cleanup(func() { printer = prev })

	_, stderr := captureStreams(t, func() {
		_, err := signIn()
		e := clierr.From(err)
		if e.Code != clierr.CodeApprovalRequired || e.Exit != clierr.ExitInputRequired || e.Hint != loginPollCommand {
			t.Errorf("an agent's unapproved sign-in = %+v, want approval_required exit 9", e)
		}
	})
	if !strings.Contains(stderr, "/cli/login?device_code=") {
		t.Errorf("the page to open is not on stderr:\n%s", stderr)
	}
	if _, ok := loadLoginRequest(); !ok {
		t.Error("the request was not kept for --poll")
	}
}

// Z-10: no call an agent makes waits on the browser for two minutes or more.
func TestLoginAgent_PollWindowFitsAShellCall(t *testing.T) {
	// Read the shipped value, not the one loginAgentEnv shortens.
	if loginPollWindow >= 2*time.Minute {
		t.Errorf("loginPollWindow = %s, want under two minutes", loginPollWindow)
	}
	if loginPollWindow < 10*time.Second {
		t.Errorf("loginPollWindow = %s is too short to catch a person approving", loginPollWindow)
	}
}

// The default lifetime matches the console's pending-request lifetime, which is ten minutes.
func TestLoginAgent_DefaultLifetimeIsTheConsoles(t *testing.T) {
	src, err := os.ReadFile(docsRepoRoot() + "/apps/console/lib/auth/cli-device-code.ts")
	if err != nil {
		t.Fatalf("read the console's device-code module: %v", err)
	}
	if !strings.Contains(string(src), "export const PENDING_DEVICE_CODE_TTL_MS = 10 * 60_000;") ||
		loginRequestDefaultTTL != 10*time.Minute {
		t.Errorf("loginRequestDefaultTTL (%s) and the console's PENDING_DEVICE_CODE_TTL_MS disagree", loginRequestDefaultTTL)
	}
}

// A person who runs --no-wait reads the page, the code and the next step; a csv carries one row
// without the device code.
func TestLoginAgent_NoWaitForAPersonAndAsCSV(t *testing.T) {
	loginAgentEnv(t)
	stdout, stderr, code := authRun(t, "login", "--no-wait", "--output", "table")
	if code != 0 {
		t.Fatalf("exit %d\n%s", code, stderr)
	}
	kept, _ := loadLoginRequest()
	for _, want := range []string{kept.VerificationURI, kept.UserCode, loginPollCommand} {
		if !strings.Contains(stdout, want) {
			t.Errorf("the sentence for a person does not carry %q:\n%s", want, stdout)
		}
	}
	stdout, stderr, code = authRun(t, "login", "--no-wait", "--output", "csv")
	if code != 0 {
		t.Fatalf("csv exit %d\n%s", code, stderr)
	}
	kept, _ = loadLoginRequest()
	if !strings.HasPrefix(stdout, strings.Join(loginRequestColumns, ",")) || !strings.Contains(stdout, kept.UserCode) ||
		strings.Contains(stdout, kept.DeviceCode+",") {
		t.Errorf("csv = %q", stdout)
	}
}

// With no configuration directory the request cannot be kept, so --no-wait refuses instead of
// handing out a sign-in --poll could never finish; --poll finds nothing.
func TestLoginAgent_NoPlaceToKeepTheRequest(t *testing.T) {
	loginAgentEnv(t)
	t.Setenv("HOME", "")
	t.Setenv("XDG_CONFIG_HOME", "")
	_, stderr, code := authRun(t, "login", "--no-wait", "--output", "json")
	if code == 0 || !strings.Contains(stderr, "could not be kept on this machine") {
		t.Errorf("exit %d\n%s", code, stderr)
	}
	if _, ok := loadLoginRequest(); ok {
		t.Error("a request was read with no configuration directory")
	}
}

// A configuration directory that is a file refuses the write, and leaves no temporary file.
func TestLoginAgent_AKeptRequestThatCannotBeWritten(t *testing.T) {
	loginAgentEnv(t)
	path, err := loginRequestPath()
	if err != nil {
		t.Fatal(err)
	}
	// The destination is a directory, so the rename fails after the temporary file was written.
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := saveLoginRequest(loginRequest{DeviceCode: "d"}); err == nil {
		t.Fatal("a write onto a directory succeeded")
	}
	entries, _ := os.ReadDir(filepath.Dir(path))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".login-request-") {
			t.Errorf("a temporary file was left behind: %s", e.Name())
		}
	}
	// A directory where the config directory should be.
	t.Setenv("XDG_CONFIG_HOME", path+"/x")
	if err := os.WriteFile(path+"/x", []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", path+"/x")
	if err := saveLoginRequest(loginRequest{DeviceCode: "d"}); err == nil {
		t.Error("a write under a file succeeded")
	}
}

// A kept file that is not a request reads as no request.
func TestLoginAgent_AGarbledKeptRequestIsNone(t *testing.T) {
	loginAgentEnv(t)
	startPending(t)
	path, _ := loginRequestPath()
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if code != clierr.ExitNotFound {
		t.Errorf("exit %d, want %d\n%s", code, clierr.ExitNotFound, stderr)
	}
}

// A request kept for another control plane is never sent to this one.
func TestLoginAgent_PollRefusesAnotherControlPlanesRequest(t *testing.T) {
	s, _ := loginAgentEnv(t)
	kept := startPending(t)
	kept.Origin = "https://elsewhere.example"
	if err := saveLoginRequest(kept); err != nil {
		t.Fatal(err)
	}
	_, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if code != clierr.ExitConflict || !strings.Contains(stderr, "elsewhere.example") {
		t.Errorf("exit %d\n%s", code, stderr)
	}
	if exchanged, _ := s.calls(); len(exchanged) != 0 {
		t.Errorf("the device code was sent: %v", exchanged)
	}
}

// --poll refuses while a token is supplied, as login does.
func TestLoginAgent_PollRefusesASuppliedToken(t *testing.T) {
	loginAgentEnv(t)
	startPending(t)
	t.Setenv(ServiceTokenEnv, "svc-token")
	_, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if code != clierr.ExitConflict {
		t.Errorf("exit %d, want %d\n%s", code, clierr.ExitConflict, stderr)
	}
}

// An approval that comes back with no credential stores nothing and says so.
func TestLoginAgent_PollApprovedWithoutACredential(t *testing.T) {
	s, _ := loginAgentEnv(t)
	startPending(t)
	s.mu.Lock()
	s.token = ""
	s.mu.Unlock()
	s.set(http.StatusOK, nil)
	_, stderr, code := authRun(t, "login", "--poll", "--output", "json")
	if code != clierr.ExitAuth || !strings.Contains(stderr, "no credential") {
		t.Errorf("exit %d\n%s", code, stderr)
	}
}

// An agent's bounded sign-in finishes when the person approves inside the window, and stops with
// the refusal when they refuse; either way the kept request is gone.
func TestLoginAgent_SignInForAnAgentFinishesOrStops(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		body   map[string]string
		ok     bool
	}{
		"approved": {http.StatusOK, nil, true},
		"refused":  {http.StatusForbidden, map[string]string{"error": deviceAccessDenied}, false},
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := loginAgentEnv(t)
			s.set(tc.status, tc.body)
			prev := printer
			p := *printer
			p.Mode.Agent, p.Mode.NoInput = true, true
			printer = &p
			t.Cleanup(func() { printer = prev })
			captureStreams(t, func() {
				_, err := signIn()
				if (err == nil) != tc.ok {
					t.Errorf("signIn() = %v, want ok=%v", err, tc.ok)
				}
			})
			if _, kept := loadLoginRequest(); kept {
				t.Error("a finished sign-in left its request behind")
			}
		})
	}
}

// A person who polls reads one sentence naming the account.
func TestLoginAgent_PollForAPerson(t *testing.T) {
	s, _ := loginAgentEnv(t)
	startPending(t)
	s.set(http.StatusOK, nil)
	stdout, stderr, code := authRun(t, "login", "--poll", "--output", "table")
	if code != 0 || !strings.Contains(stdout, "Signed in as ada@x.com") {
		t.Errorf("exit %d, stdout %q\n%s", code, stdout, stderr)
	}
}

// A configuration directory nobody may write into: the temporary file cannot be created, so the
// request is not kept, and an agent's sign-in stops before it polls.
func TestLoginAgent_AConfigDirectoryThatRefusesWrites(t *testing.T) {
	s, _ := loginAgentEnv(t)
	path, err := loginRequestPath()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if f, err := os.CreateTemp(dir, "probe-*"); err == nil {
		_ = f.Close()
		t.Skip("this user can write into a read-only directory (root)")
	}
	prev := printer
	p := *printer
	p.Mode.Agent, p.Mode.NoInput = true, true
	printer = &p
	t.Cleanup(func() { printer = prev })
	captureStreams(t, func() {
		if _, err := signIn(); err == nil || !strings.Contains(err.Error(), "could not be kept") {
			t.Errorf("signIn() = %v", err)
		}
	})
	if exchanged, _ := s.calls(); len(exchanged) != 0 {
		t.Errorf("a sign-in that could not be kept polled %d time(s)", len(exchanged))
	}
}
