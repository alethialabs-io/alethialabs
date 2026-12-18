// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package git

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"syscall"
	"time"

	"github.com/go-git/go-git/v5/plumbing"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"
)

// Network retries for clones and fetches (#9265).
//
// A clone is ONE TCP connect to the git host, and the job it feeds can be an hour of real-cloud
// work. The hetzner full-bar nightly 50371744200 lost its byo-iac stage to one refused connect:
//
//	BYO IaC clone/checkout failed: failed to clone repository
//	'https://github.com/alethialabs-io/alethia-examples': Get "https://github.com/alethialabs-io/
//	alethia-examples/info/refs?service=git-upload-pack": dial tcp 140.82.113.4:443: connect:
//	connection refused
//
// Same repo, same pinned commit, same stage passed that morning (run 50271412145), and the same
// runner had cloned another github.com repository minutes earlier. The job ran in-process
// (PassthroughSandbox), so no egress policy was in play. CloneAndCheckoutCommit had then tried the
// ref as a branch, a tag and the default branch — three connects inside ~130 ms, none of them a
// retry, because a network error is not a missing ref.
//
// So a clone or fetch that fails on a TRANSIENT network error is tried again after a short wait.
// Only that: a missing repository, a refused credential, a missing ref and a cancelled job are
// returned at once — retrying them only delays the same answer. A retry is safe because every
// attempt starts from an empty directory and a clone writes nothing remote.

// networkRetryDelays is the wait before each RE-try of a clone or fetch that failed on a transient
// network error, so len+1 attempts in all. A package var so tests can shorten it.
var networkRetryDelays = []time.Duration{2 * time.Second, 5 * time.Second, 10 * time.Second}

// networkRetrySleep waits d or until ctx is done, whichever comes first. A package var so tests can
// observe the waits instead of sleeping.
var networkRetrySleep = func(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// withNetworkRetry runs op and re-runs it while it fails on a transient network error, up to
// len(networkRetryDelays) more times. what names the operation in the progress line, and rawURL is
// the remote as configured: the cause printed there is scrubbed of its userinfo (scrubCause), because
// go-git's error text carries the URL as the request saw it. The last error is returned, noting how
// many attempts ran when there was more than one.
func withNetworkRetry(ctx context.Context, what, rawURL string, op func() error) error {
	var err error
	for attempt := 0; ; attempt++ {
		err = op()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil || !isTransientNetworkError(err) {
			return err
		}
		if attempt >= len(networkRetryDelays) {
			return &networkRetryExhaustedError{attempts: attempt + 1, err: err}
		}
		delay := networkRetryDelays[attempt]
		fmt.Printf("%s hit a transient network error (attempt %d of %d): %v; retrying in %s\n",
			what, attempt+1, len(networkRetryDelays)+1, scrubCause(rawURL, err), delay)
		if networkRetrySleep(ctx, delay) != nil {
			return err
		}
	}
}

// networkRetryExhaustedError is the last transient error after every attempt failed. It unwraps to
// that error, so callers (mapCloneError, errors.Is) see the same cause as before.
type networkRetryExhaustedError struct {
	attempts int
	err      error
}

// Error says how many attempts ran, then the cause.
func (e *networkRetryExhaustedError) Error() string {
	return fmt.Sprintf("network error persisted over %d attempts: %v", e.attempts, e.err)
}

// Unwrap returns the last attempt's error.
func (e *networkRetryExhaustedError) Unwrap() error { return e.err }

// transientErrnos are the socket errors a later attempt can plausibly not hit.
var transientErrnos = []syscall.Errno{
	syscall.ECONNREFUSED,
	syscall.ECONNRESET,
	syscall.ECONNABORTED,
	syscall.ETIMEDOUT,
	syscall.EHOSTUNREACH,
	syscall.ENETUNREACH,
	syscall.ENETDOWN,
	syscall.EPIPE,
}

// isTransientNetworkError reports whether err is a network failure worth one more attempt: a
// refused, reset or timed-out connection, a temporary DNS failure, a connection closed mid-answer,
// or the host's own 5xx / 429. It reads the error's TYPES, not its text. A cancelled or expired
// context is never transient: that is the job being stopped, not the network.
func isTransientNetworkError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	// go-git wraps some transport errors in plumbing.UnexpectedError, which has no Unwrap.
	var ue *plumbing.UnexpectedError
	if errors.As(err, &ue) && ue.Err != nil && isTransientNetworkError(ue.Err) {
		return true
	}
	for _, errno := range transientErrnos {
		if errors.Is(err, errno) {
			return true
		}
	}
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		// "no such host" is an answer, not a blip.
		return dnsErr.IsTimeout || dnsErr.IsTemporary
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	var httpErr *githttp.Err
	if errors.As(err, &httpErr) && httpErr.Response != nil {
		code := httpErr.Response.StatusCode
		return code >= 500 || code == 429
	}
	return false
}
