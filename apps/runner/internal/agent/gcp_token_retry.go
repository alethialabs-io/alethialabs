// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"errors"
	"net"
	"regexp"
	"time"

	"golang.org/x/oauth2"
)

// gcpTokenAttempts bounds how many times a GCP access token is requested when Google answers with
// a transient failure. A Workload Identity Federation mint is two Google calls (STS, then
// iamcredentials generateAccessToken); either can return a 5xx. On 2026-12-11 one 504 ("upstream
// request timeout") from iamcredentials failed a whole GKE deploy at the ArgoCD repo-credential
// step (nightly 48858571950, #9305), and the next two nightlies passed unchanged.
const gcpTokenAttempts = 3

// gcpTokenRetryDelay is the wait before the second attempt; it doubles for each later one.
// A variable so tests do not sleep.
var gcpTokenRetryDelay = 2 * time.Second

// gcpStatus5xx matches the external-account error text, which carries the status code only as
// prose ("status code 504: upstream request timeout") rather than as a typed error.
var gcpStatus5xx = regexp.MustCompile(`status code 5\d\d`)

// gcpTokenTransient reports whether a token error is worth retrying: a 5xx from Google's token
// endpoints or a network timeout. A 4xx (a refused or misconfigured identity) is permanent and
// returns at once, so a real misconfiguration is not hidden behind retries.
func gcpTokenTransient(err error) bool {
	var re *oauth2.RetrieveError
	if errors.As(err, &re) && re.Response != nil {
		return re.Response.StatusCode >= 500
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	return gcpStatus5xx.MatchString(err.Error())
}

// gcpAccessToken asks ts for a token, retrying a transient failure up to gcpTokenAttempts times.
// The oauth2 token source does not cache an error, so each call is a fresh request.
func gcpAccessToken(ctx context.Context, ts oauth2.TokenSource) (*oauth2.Token, error) {
	delay := gcpTokenRetryDelay
	var err error
	for attempt := 1; ; attempt++ {
		var tok *oauth2.Token
		tok, err = ts.Token()
		if err == nil {
			return tok, nil
		}
		if attempt >= gcpTokenAttempts || !gcpTokenTransient(err) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, err
		case <-time.After(delay):
		}
		delay *= 2
	}
}
