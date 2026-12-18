// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package git

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	gogit "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/transport"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"
)

// TestMain shortens the network retry waits for the whole package: several tests clone from a remote
// that refuses the connect on purpose, and each would otherwise wait the production back-off.
func TestMain(m *testing.M) {
	networkRetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}
	os.Exit(m.Run())
}

// capturedRefusedConnect is the error of the hetzner full-bar run 50371744200 (#9265), built from
// the types net/http returns so the classifier is tested on structure, and checked against the
// captured TEXT so the structure is the one that run saw.
func capturedRefusedConnect() error {
	return &url.Error{
		Op:  "Get",
		URL: "https://github.com/alethialabs-io/alethia-examples/info/refs?service=git-upload-pack",
		Err: &net.OpError{
			Op:   "dial",
			Net:  "tcp",
			Addr: &net.TCPAddr{IP: net.ParseIP("140.82.113.4"), Port: 443},
			Err:  &os.SyscallError{Syscall: "connect", Err: syscall.ECONNREFUSED},
		},
	}
}

func TestCapturedRefusedConnectMatchesTheRun(t *testing.T) {
	const captured = `Get "https://github.com/alethialabs-io/alethia-examples/info/refs?service=git-upload-pack": dial tcp 140.82.113.4:443: connect: connection refused`
	if got := capturedRefusedConnect().Error(); got != captured {
		t.Fatalf("fixture does not render as the captured error:\n got: %s\nwant: %s", got, captured)
	}
}

// httpStatusErr is what go-git returns for a non-2xx answer it has no sentinel for.
func httpStatusErr(code int) error {
	return plumbing.NewUnexpectedError(&githttp.Err{Response: &http.Response{StatusCode: code}})
}

func TestIsTransientNetworkError(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"the captured refused connect", capturedRefusedConnect(), true},
		{"wrapped by the clone's own message", fmt.Errorf("failed to clone repository 'x': %w", capturedRefusedConnect()), true},
		{"a reset connection", &net.OpError{Op: "read", Net: "tcp", Err: &os.SyscallError{Syscall: "read", Err: syscall.ECONNRESET}}, true},
		{"a connection closed mid-answer", fmt.Errorf("unexpected client error: %w", io.ErrUnexpectedEOF), true},
		{"a temporary DNS failure", &net.DNSError{Err: "server misbehaving", Name: "github.com", IsTemporary: true}, true},
		{"a DNS timeout", &net.DNSError{Err: "i/o timeout", Name: "github.com", IsTimeout: true}, true},
		{"the host answered 503", httpStatusErr(http.StatusServiceUnavailable), true},
		{"the host answered 429", httpStatusErr(http.StatusTooManyRequests), true},
		{"the host answered 400", httpStatusErr(http.StatusBadRequest), false},
		{"no such host is an answer", &net.DNSError{Err: "no such host", Name: "nope.invalid", IsNotFound: true}, false},
		{"repository not found", transport.ErrRepositoryNotFound, false},
		{"authentication required", fmt.Errorf("%w: x", transport.ErrAuthenticationRequired), false},
		{"a missing ref", gogit.NoMatchingRefSpecError{}, false},
		{"the job was cancelled", &url.Error{Op: "Get", URL: "https://x", Err: context.Canceled}, false},
		{"the job ran out of time", &url.Error{Op: "Get", URL: "https://x", Err: context.DeadlineExceeded}, false},
		{"nil", nil, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := isTransientNetworkError(tt.err); got != tt.want {
				t.Errorf("isTransientNetworkError(%v) = %v, want %v", tt.err, got, tt.want)
			}
		})
	}
}

// recordRetrySleeps replaces the retry wait for the rest of the test and returns the waits it saw.
// sleepErr is what each wait returns (non-nil = the job was cancelled during the back-off).
func recordRetrySleeps(t *testing.T, sleepErr error) *[]time.Duration {
	t.Helper()
	prev := networkRetrySleep
	t.Cleanup(func() { networkRetrySleep = prev })
	var waits []time.Duration
	networkRetrySleep = func(_ context.Context, d time.Duration) error {
		waits = append(waits, d)
		return sleepErr
	}
	return &waits
}

func TestWithNetworkRetry(t *testing.T) {
	refused := capturedRefusedConnect()
	notFound := transport.ErrRepositoryNotFound

	t.Run("a refused connect, then success", func(t *testing.T) {
		waits := recordRetrySleeps(t, nil)
		calls := 0
		err := withNetworkRetry(context.Background(), "Clone of x", "https://x", func() error {
			calls++
			if calls < 3 {
				return refused
			}
			return nil
		})
		if err != nil || calls != 3 {
			t.Fatalf("err %v after %d call(s), want nil after 3", err, calls)
		}
		if len(*waits) != 2 || (*waits)[0] != networkRetryDelays[0] || (*waits)[1] != networkRetryDelays[1] {
			t.Errorf("waits = %v, want the first two of %v", *waits, networkRetryDelays)
		}
	})

	t.Run("a refused connect every time", func(t *testing.T) {
		waits := recordRetrySleeps(t, nil)
		calls := 0
		err := withNetworkRetry(context.Background(), "Clone of x", "https://x", func() error { calls++; return refused })
		want := len(networkRetryDelays) + 1
		if calls != want || len(*waits) != len(networkRetryDelays) {
			t.Fatalf("%d call(s) and %d wait(s), want %d and %d", calls, len(*waits), want, len(networkRetryDelays))
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			t.Errorf("the last cause is not reachable: %v", err)
		}
		if !strings.Contains(err.Error(), fmt.Sprintf("persisted over %d attempts", want)) {
			t.Errorf("the error does not say how many attempts ran: %v", err)
		}
		if !isTransientNetworkError(err) {
			t.Error("an exhausted retry no longer reads as a network error, so the caller would try the next ref")
		}
	})

	t.Run("a missing repository is not retried", func(t *testing.T) {
		waits := recordRetrySleeps(t, nil)
		calls := 0
		err := withNetworkRetry(context.Background(), "Clone of x", "https://x", func() error { calls++; return notFound })
		if calls != 1 || len(*waits) != 0 || !errors.Is(err, notFound) {
			t.Errorf("%d call(s), %d wait(s), err %v; want one call, no wait, the same error", calls, len(*waits), err)
		}
	})

	t.Run("cancelled during the back-off", func(t *testing.T) {
		waits := recordRetrySleeps(t, context.Canceled)
		calls := 0
		err := withNetworkRetry(context.Background(), "Clone of x", "https://x", func() error { calls++; return refused })
		if calls != 1 || len(*waits) != 1 || !errors.Is(err, syscall.ECONNREFUSED) {
			t.Errorf("%d call(s), %d wait(s), err %v; want one call, one wait, the refused connect", calls, len(*waits), err)
		}
	})

	t.Run("a cancelled context is not retried", func(t *testing.T) {
		waits := recordRetrySleeps(t, nil)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		calls := 0
		_ = withNetworkRetry(ctx, "Clone of x", "https://x", func() error { calls++; return refused })
		if calls != 1 || len(*waits) != 0 {
			t.Errorf("%d call(s), %d wait(s); want one call and no wait", calls, len(*waits))
		}
	})
}

// closedLoopbackURL returns an http URL on a loopback port nothing listens on, so a connect to it is
// refused the way github.com's was in run 50371744200.
func closedLoopbackURL(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	return "http://" + addr + "/alethialabs-io/alethia-examples"
}

// The BYO IaC path end to end against a real refused connect: the branch attempt is retried, and a
// network error that outlasts its retries is NOT then spent on the tag and default-branch guesses —
// before this, run 50371744200 made all three connects inside ~130 ms and failed the stage.
func TestCloneAndCheckoutCommit_RetriesARefusedConnect(t *testing.T) {
	waits := recordRetrySleeps(t, nil)
	g := &GIT{RepoURL: closedLoopbackURL(t), LocalPath: t.TempDir()}

	err := g.CloneAndCheckoutCommit(context.Background(), "main", "d47365763d0003a62765df1a7e2b8541e075780c", true)
	if err == nil {
		t.Fatal("a clone from a closed port succeeded")
	}
	if len(*waits) != len(networkRetryDelays) {
		t.Errorf("waited %d time(s), want %d: one retry series for the branch attempt, none for the tag or default-branch guesses", len(*waits), len(networkRetryDelays))
	}
	if !errors.Is(err, syscall.ECONNREFUSED) {
		t.Errorf("the refused connect is not reachable through the clone error: %v", err)
	}
	if !strings.Contains(err.Error(), fmt.Sprintf("persisted over %d attempts", len(networkRetryDelays)+1)) {
		t.Errorf("the clone error does not say it was retried: %v", err)
	}
}

// The scan path (cloneRef, a full commit SHA): the shallow fetch is retried, and a network error that
// outlasts its retries does not fall back to a full clone over the same network.
func TestCloneRef_CommitSHARetriesAndDoesNotFallBackOnANetworkError(t *testing.T) {
	waits := recordRetrySleeps(t, nil)
	g := &GIT{RepoURL: closedLoopbackURL(t), LocalPath: t.TempDir()}

	_, err := g.cloneRef(context.Background(), "d47365763d0003a62765df1a7e2b8541e075780c", nil)
	if err == nil {
		t.Fatal("a fetch from a closed port succeeded")
	}
	if len(*waits) != len(networkRetryDelays) {
		t.Errorf("waited %d time(s), want %d: one retry series for the fetch, none for a full-clone fallback", len(*waits), len(networkRetryDelays))
	}
	if !errors.Is(err, syscall.ECONNREFUSED) {
		t.Errorf("the refused connect is not reachable through the error: %v", err)
	}
}
