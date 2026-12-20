// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package git

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/utils"
	gogit "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"
	"github.com/go-git/go-git/v5/plumbing/transport/ssh"
)

var (
	ErrRepoNotFound = errors.New("repository not found")
	ErrRepoEmpty    = errors.New("remote repository is empty")
	ErrAuthFailed   = errors.New("authentication failed")
)

// GIT represents a Git repository wrapper.
type GIT struct {
	RepoURL   string
	LocalPath string
	Repo      *gogit.Repository
	DryRun    bool
	Token     string
	// Provider is the git provider that minted Token, as the console named it (see TokenUsername).
	// It decides the HTTP Basic username sent with the token. Empty means "not named".
	Provider string
	// AllowSSH admits an ssh:// or scp-style remote under the repository URL rule (see repourl.go).
	// Only the BYO IaC paths set it; every other remote must be https.
	AllowSSH bool
}

// checkRemote applies the repository URL rule (ValidateRepoURL) to g.RepoURL. Clone,
// CloneAndCheckoutCommit, Pull and Push call it before any network operation.
func (g *GIT) checkRemote(ctx context.Context) error {
	return ValidateRepoURL(ctx, g.RepoURL, RepoURLOptions{AllowSSH: g.AllowSSH})
}

// NewGIT creates a GIT wrapper for a TOKEN-LESS clone, PRESERVING the caller's transport.
//
// Every caller in the tree reaches this constructor on exactly one branch — `if token != "" {
// NewGITWithToken(...) } else { NewGIT(...) }` — and iac_scan.go says what that branch means out
// loud: "No git token (%v); attempting public clone." A public clone is anonymous https.
//
// This used to call transformURLToSSH, so it rewrote the caller's https URL into
// `git@host:owner/repo.git` before anything else saw it. isHTTPTransport then answered false,
// getAuth took the getSSHAuthMethod branch, and the clone died on a box with no agent:
//
//	BYO IaC clone/checkout failed: failed to clone repository
//	'git@github.com:alethialabs-io/alethia-examples.git':
//	error creating SSH agent: "SSH agent requested but SSH_AUTH_SOCK not-specified"
//
// (gcp/maxconfig run 33051613329 — the BYO-IaC fallback teardown, #2905. The DEPLOY of the same
// repo in the same run logged `cloning https://github.com/alethialabs-io/alethia-examples` and
// worked, because it had a token and took the other branch. The repo is PUBLIC and needs no token
// at all; the only difference was which constructor ran.)
//
// #2035 fixed getAuth to return nil for an http(s) remote — correctly — but that fix could never be
// REACHED from this constructor, because by then the URL was no longer http(s). Its tests build
// `&GIT{RepoURL: url}` directly, which is why they passed while this path stayed broken.
//
// An explicit transport is the caller's choice and is now kept: https stays https (anonymous), ssh
// and scp-shorthand stay ssh (still agent-authenticated — see
// TestGetAuth_SSHRemoteStillUsesTheAgent), file:// stays file://. Only a bare `host/owner/repo`
// is completed, to https, which is the assumption isHTTPTransport already documents.
func NewGIT(repoURL string, localPath string, dryRun bool) *GIT {
	return &GIT{
		RepoURL:   normalizeRepoURL(repoURL),
		LocalPath: localPath,
		DryRun:    dryRun,
	}
}

// normalizeRepoURL completes a bare `host/owner/repo` to https and otherwise returns the URL
// untouched. It never changes an explicit transport into another one.
//
// The name is not new: isHTTPTransport's own comment has referred to "normalizeRepoURL" for as long
// as it has existed, describing exactly this behaviour. Until now no such function existed and the
// constructor did the opposite, so the comment described an intent the code contradicted.
func normalizeRepoURL(rawURL string) string {
	u := strings.TrimSpace(rawURL)
	if u == "" {
		return u
	}
	// scp-like shorthand (git@host:owner/repo) and any explicit scheme://.
	if strings.HasPrefix(u, "git@") || strings.Contains(u, "://") {
		return u
	}
	return "https://" + u
}

// NewGITWithToken creates a GIT wrapper that uses HTTPS + token auth. provider is the git provider
// the console said minted token ("github", "gitlab", "bitbucket", or "" when it named none); it
// picks the username sent with the token (see TokenUsername).
func NewGITWithToken(repoURL string, localPath string, dryRun bool, token, provider string) *GIT {
	return &GIT{
		RepoURL:   transformURLToHTTPS(repoURL),
		LocalPath: localPath,
		DryRun:    dryRun,
		Token:     token,
		Provider:  provider,
	}
}

// transformURLToHTTPS converts an SSH or scp-like URL to HTTPS format so token (HTTP
// BasicAuth) clones work. It must NEVER re-prefix a URL that already carries a scheme —
// the old bug turned a full `ssh://…` URL into `https://ssh://…`, breaking token clones
// of ssh:// BYO repos (which validateByoRepoURL accepts).
func transformURLToHTTPS(rawURL string) string {
	rawURL = strings.TrimSpace(rawURL)
	// file:// is a real git transport (local-fixture tests / on-box mirrors); keep it.
	if strings.HasPrefix(rawURL, "file://") {
		return rawURL
	}
	if strings.HasPrefix(rawURL, "git@") {
		// scp-like shorthand: git@github.com:owner/repo.git -> https://github.com/owner/repo.git
		rawURL = strings.TrimPrefix(rawURL, "git@")
		rawURL = strings.Replace(rawURL, ":", "/", 1)
		return "https://" + rawURL
	}
	// A full ssh:// URL (e.g. ssh://git@github.com/owner/repo.git, optionally with a
	// :port) already has a scheme. Rewrite it to https — keeping host + path, dropping any
	// user@ and :port — so token BasicAuth authenticates. NEVER fall through to the
	// "https://" + rawURL branch, which would produce "https://ssh://…".
	if strings.HasPrefix(rawURL, "ssh://") {
		if u, err := url.Parse(rawURL); err == nil && u.Host != "" {
			return "https://" + u.Hostname() + u.Path
		}
		return rawURL // unparseable ssh:// — leave untouched rather than mangle it
	}
	if strings.HasPrefix(rawURL, "https://") || strings.HasPrefix(rawURL, "http://") {
		return rawURL
	}
	// Any other explicit scheme (git://, https+git://, …): return untouched — never
	// re-prefix a URL that already has a "scheme://".
	if strings.Contains(rawURL, "://") {
		return rawURL
	}
	// Bare host/path (github.com/owner/repo): assume https.
	return "https://" + rawURL
}

// getAuthMethod returns the appropriate auth method for this GIT instance.
//
// The choice is made by TRANSPORT, not by token presence alone. go-git's HTTP transport rejects an
// ssh.PublicKeysCallback outright with transport.ErrInvalidAuthMethod ("invalid auth method")
// before any request is sent, so handing an SSH agent method to an https URL does not degrade — it
// fails the clone.
//
// That is what killed the token-less public-clone fallback (#2035). NewGITWithToken normalizes a URL
// to https, and the runner's build path deliberately clears the token — "No git token (%v);
// attempting public clone." — so on any host with SSH_AUTH_SOCK set (a developer machine, the native
// local runner, the sandbox box) getAuth SUCCEEDED with an SSH method and the anonymous clone of a
// public repo never reached the network. Clone's error branch could not save it: that branch only
// nils the auth out when getAuth FAILS, and here it succeeded.
//
// A nil AuthMethod is go-git's anonymous request, which is exactly what a public clone wants.
func (g *GIT) getAuth() (transport.AuthMethod, error) {
	if g.Token != "" {
		return &githttp.BasicAuth{
			Username: TokenUsername(g.Provider),
			Password: g.Token,
		}, nil
	}
	if isHTTPTransport(g.RepoURL) {
		// No token on an http(s) remote: anonymous. An SSH agent cannot authenticate this URL and
		// attaching one is strictly worse than sending nothing.
		return nil, nil
	}
	return getSSHAuthMethod()
}

// isHTTPTransport reports whether rawURL is fetched over http(s) rather than ssh.
//
// normalizeRepoURL has already completed a bare `host/owner/repo` to https, so by the time this is
// asked the transport is explicit. The scp-style `git@host:owner/repo` form is matched here
// directly — normalizeRepoURL preserves it verbatim rather than rewriting it to ssh://, so this is
// the branch that classifies it, not a defensive leftover.
func isHTTPTransport(rawURL string) bool {
	u := strings.TrimSpace(rawURL)
	switch {
	case strings.HasPrefix(u, "https://"), strings.HasPrefix(u, "http://"):
		return true
	case strings.HasPrefix(u, "ssh://"), strings.HasPrefix(u, "git://"), strings.HasPrefix(u, "git@"):
		return false
	default:
		// normalizeRepoURL assumes https for a bare host/path, so mirror that assumption rather than
		// falling through to an SSH method the URL cannot use.
		return true
	}
}

func getSSHAuthMethod() (transport.AuthMethod, error) {
	auth, err := ssh.NewSSHAgentAuth("git")
	if err != nil {
		return nil, fmt.Errorf("failed to create SSH agent auth: %w", err)
	}
	return auth, nil
}

// Clone clones a repository or opens an existing one. ctx bounds every network operation (clone /
// fetch / pull) so a hung remote is interrupted by a job cancel or timeout instead of blocking
// forever (#987).
//
// branch is a ref: empty or `HEAD` (the default branch), a branch, a tag or a full commit SHA — see
// cloneRef, which resolves it on every fresh clone. The reuse path (an existing clone of the same
// remote with force=false) still checks a non-empty ref out as a BRANCH only; every caller that
// passes a user-supplied ref (chart scan, IaC scan, repo analysis) passes force=true and so never
// reaches it.
func (g *GIT) Clone(ctx context.Context, branch string, force bool) error {
	if err := g.checkRemote(ctx); err != nil {
		return err
	}
	fmt.Printf("Cloning %s into %s...\n", g.redactedURL(), g.LocalPath)
	// `HEAD` names the remote's default branch, exactly as an empty ref does. It is NOT a branch
	// called "HEAD": handing it to NewBranchReferenceName asks the remote for refs/heads/HEAD,
	// which no repository has (cli-demo grid 36652642517: `couldn't find remote ref
	// "refs/heads/HEAD"`, so every CHART_SCAN of a chart attached at HEAD failed).
	branch = strings.TrimSpace(branch)
	if branch == string(plumbing.HEAD) {
		branch = ""
	}

	if _, err := os.Stat(g.LocalPath); err == nil && !force && g.isCorrectRepo() {
		// Repository already exists and is correct, open it
		repo, err := gogit.PlainOpen(g.LocalPath)
		if err != nil {
			return fmt.Errorf("failed to open existing repository '%s': %w", g.LocalPath, err)
		}
		g.Repo = repo

		// Checkout branch if specified
		if branch != "" {
			w, err := g.Repo.Worktree()
			if err != nil {
				return fmt.Errorf("failed to get worktree: %w", err)
			}
			err = w.Checkout(&gogit.CheckoutOptions{
				Branch: plumbing.NewBranchReferenceName(branch),
			})
			if err != nil {
				// If branch checkout fails, try to fetch it first
				fetchOptions := &gogit.FetchOptions{
					RemoteName: "origin",
					RefSpecs:   []config.RefSpec{config.RefSpec(fmt.Sprintf("+refs/heads/%s:refs/remotes/origin/%s", branch, branch))},
					Auth:       nil,
				}
				auth, authErr := g.getAuth()
				if authErr == nil {
					fetchOptions.Auth = auth
				}
				_ = g.Repo.FetchContext(ctx, fetchOptions)

				err = w.Checkout(&gogit.CheckoutOptions{
					Branch: plumbing.NewBranchReferenceName(branch),
				})
				if err != nil {
					return fmt.Errorf("failed to checkout branch '%s' after fetch attempt: %w", branch, err)
				}
			}
		}
		_ = g.ResetAndRestoreChanges() // Discard local changes and untracked files
		return g.pull(ctx)
	} else {
		// Remove existing directory if not correct repo or force is true
		_ = os.RemoveAll(g.LocalPath)
		_ = os.MkdirAll(g.LocalPath, 0755)

		auth, err := g.getAuth()
		if err != nil {
			fmt.Printf("Warning: Could not get auth method: %v. Attempting public clone.\n", err)
		}

		repo, err := g.cloneRef(ctx, branch, auth)
		if err != nil {
			return err
		}
		g.Repo = repo
	}
	return nil
}

// cloneRef performs a FRESH clone of ref into g.LocalPath and returns the opened repository.
//
// The ref fields a user types (`alethia chart attach --ref`, `alethia iac attach --ref`) are
// documented as "the branch, tag or commit"; this is where each of those becomes a clone:
//
//   - empty (Clone has already folded `HEAD` into empty) → the remote's default branch, shallow;
//   - a fully-qualified `refs/heads/…` or `refs/tags/…` → exactly that reference, shallow;
//   - a full 40-hex commit SHA → a depth-1 fetch of exactly that commit (fetchCommitShallow), so
//     a commit only a pull-request ref reaches still resolves; when the host refuses a want by
//     object id, a full clone and a lookup in its history. Either way the checkout is detached and
//     fail-closed: a commit found by neither leaves an error, never some other commit;
//   - anything else → a branch of that name, and only when the remote has no such branch, a tag.
//
// A name that is neither a branch nor a tag FAILS; it never falls back to the default branch,
// because a scan that silently reads different bytes from the ones the user named reports on the
// wrong code. Every attempt starts from an empty directory, and ctx bounds every network call.
func (g *GIT) cloneRef(ctx context.Context, ref string, auth transport.AuthMethod) (*gogit.Repository, error) {
	clone := func(opts *gogit.CloneOptions) (*gogit.Repository, error) {
		opts.URL = g.RepoURL
		opts.Progress = os.Stdout
		opts.Auth = auth
		var repo *gogit.Repository
		// A transient network error is tried again from an empty directory (retry.go).
		err := withNetworkRetry(ctx, "Clone of "+g.redactedURL(), g.RepoURL, func() error {
			_ = os.RemoveAll(g.LocalPath)
			if err := os.MkdirAll(g.LocalPath, 0755); err != nil {
				return fmt.Errorf("failed to create clone directory '%s': %w", g.LocalPath, err)
			}
			var err error
			repo, err = gogit.PlainCloneContext(ctx, g.LocalPath, false, opts)
			return err
		})
		return repo, err
	}
	shallow := func(name plumbing.ReferenceName) (*gogit.Repository, error) {
		return clone(&gogit.CloneOptions{ReferenceName: name, SingleBranch: true, Depth: 1})
	}

	switch {
	case ref == "":
		repo, err := clone(&gogit.CloneOptions{Depth: 1})
		if err != nil {
			return nil, mapCloneError(g.RepoURL, err)
		}
		return repo, nil

	case strings.HasPrefix(ref, "refs/heads/"), strings.HasPrefix(ref, "refs/tags/"):
		repo, err := shallow(plumbing.ReferenceName(ref))
		if err != nil {
			return nil, mapCloneError(g.RepoURL, err)
		}
		return repo, nil

	case isFullCommitSHA(ref):
		if repo, err := g.fetchCommitShallow(ctx, ref, auth); err == nil {
			return repo, nil
		} else if ctx.Err() != nil || isTransientNetworkError(err) {
			// Cancelled, or a network error that outlasted its retries: a full clone would only
			// meet the same network.
			return nil, mapCloneError(g.RepoURL, err)
		}
		// The host refused the exact-SHA want (it does not advertise allow-*-sha1-in-want, or the
		// commit is not one it will serve by id): fetch full history and look the commit up there.
		repo, err := clone(&gogit.CloneOptions{})
		if err != nil {
			return nil, mapCloneError(g.RepoURL, err)
		}
		g.Repo = repo
		if err := g.Checkout(ref); err != nil {
			return nil, err
		}
		return repo, nil
	}

	repo, err := shallow(plumbing.NewBranchReferenceName(ref))
	if err == nil {
		return repo, nil
	}
	if !errors.Is(err, gogit.NoMatchingRefSpecError{}) {
		return nil, mapCloneError(g.RepoURL, err)
	}
	repo, tagErr := shallow(plumbing.NewTagReferenceName(ref))
	if tagErr == nil {
		return repo, nil
	}
	if errors.Is(tagErr, gogit.NoMatchingRefSpecError{}) {
		return nil, fmt.Errorf("failed to clone repository '%s': ref %q is neither a branch nor a tag on the remote (a commit must be given as its full 40-character SHA)", g.redactedURL(), ref)
	}
	return nil, mapCloneError(g.RepoURL, tagErr)
}

// fetchCommitShallow materialises exactly one commit into a fresh repository at g.LocalPath — the
// equivalent of `git init` + `git fetch --depth 1 origin <sha>` + `git checkout FETCH_HEAD` — and
// leaves HEAD detached at it.
//
// It reaches commits a normal clone cannot (a pull request's head under refs/pull/…, which no
// refs/heads/* or tag refspec fetches) and transfers one commit instead of the whole history. It
// works only where the host serves a want by object id (GitHub and GitLab advertise
// allow-reachable-sha1-in-want); otherwise go-git refuses before fetching and the caller falls back
// to a full clone. Any error leaves nothing the caller relies on: the fallback clears the directory.
func (g *GIT) fetchCommitShallow(ctx context.Context, sha string, auth transport.AuthMethod) (*gogit.Repository, error) {
	sha = strings.ToLower(sha)
	_ = os.RemoveAll(g.LocalPath)
	if err := os.MkdirAll(g.LocalPath, 0755); err != nil {
		return nil, fmt.Errorf("failed to create clone directory '%s': %w", g.LocalPath, err)
	}
	repo, err := gogit.PlainInit(g.LocalPath, false)
	if err != nil {
		return nil, err
	}
	if _, err := repo.CreateRemote(&config.RemoteConfig{Name: "origin", URLs: []string{g.RepoURL}}); err != nil {
		return nil, err
	}
	pinned := plumbing.ReferenceName("refs/remotes/origin/alethia-pinned")
	// A fetch writes only into this fresh repository, so a retry after a network error is safe.
	err = withNetworkRetry(ctx, "Fetch of "+g.redactedURL(), g.RepoURL, func() error {
		err := repo.FetchContext(ctx, &gogit.FetchOptions{
			RemoteName: "origin",
			RefSpecs:   []config.RefSpec{config.RefSpec(sha + ":" + pinned.String())},
			Depth:      1,
			Tags:       gogit.NoTags,
			Auth:       auth,
			Progress:   os.Stdout,
		})
		if errors.Is(err, gogit.NoErrAlreadyUpToDate) {
			return nil
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	g.Repo = repo
	if err := g.Checkout(sha); err != nil {
		return nil, err
	}
	return repo, nil
}

// isFullCommitSHA reports whether ref is a full 40-character hex SHA-1 object id.
func isFullCommitSHA(ref string) bool {
	if len(ref) != 40 {
		return false
	}
	for _, c := range ref {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return false
		}
	}
	return true
}

// mapCloneError normalizes go-git clone/transport errors to the package's sentinel
// errors so callers can distinguish not-found / empty / auth failures.
//
// The remote is named by RedactURL(repoURL), never by the URL as given, and the wrapped cause has
// the URL's userinfo scrubbed from its text (scrubCause), so the error can be logged or shown as is.
func mapCloneError(repoURL string, err error) error {
	shown := RedactURL(repoURL)
	switch {
	case errors.Is(err, transport.ErrRepositoryNotFound):
		return fmt.Errorf("%w: %s", ErrRepoNotFound, shown)
	case errors.Is(err, transport.ErrEmptyRemoteRepository):
		return fmt.Errorf("%w: %s", ErrRepoEmpty, shown)
	case errors.Is(err, transport.ErrAuthorizationFailed), errors.Is(err, transport.ErrAuthenticationRequired):
		return fmt.Errorf("%w: %s", ErrAuthFailed, shown)
	default:
		return fmt.Errorf("failed to clone repository '%s': %w", shown, scrubCause(repoURL, err))
	}
}

// CloneAndCheckoutCommit clones repoURL's branch/tag `ref` with FULL history (no
// shallow depth) and then checks out the exact pinned commitSHA in DETACHED HEAD.
//
// This is the bring-your-own-IaC clone: unlike Clone it fetches full history so any
// commit reachable from ref — not just its tip — is present, and it FAILS HARD if
// commitSHA cannot be checked out. The caller must NEVER fall back to the moving
// branch tip: a ref can advance after the static safety gate pins (and scans) a
// commit (TOCTOU), so only the pinned bytes may be provisioned.
func (g *GIT) CloneAndCheckoutCommit(ctx context.Context, ref, commitSHA string, force bool) error {
	if strings.TrimSpace(commitSHA) == "" {
		return fmt.Errorf("commit SHA is required for a pinned checkout of %s", g.redactedURL())
	}
	if err := g.checkRemote(ctx); err != nil {
		return err
	}
	fmt.Printf("Cloning %s (ref %q) and pinning commit %s into %s...\n", g.redactedURL(), ref, commitSHA, g.LocalPath)

	auth, authErr := g.getAuth()
	if authErr != nil {
		fmt.Printf("Warning: Could not get auth method: %v. Attempting public clone.\n", authErr)
	}

	// FULL history (no Depth): a shallow clone only carries the ref tip, which would
	// break a pinned checkout the moment the ref advanced past commitSHA.
	// Each attempt starts from an empty directory, and one that fails on a transient network error
	// is tried again after a wait (retry.go, #9265).
	tryClone := func(refName plumbing.ReferenceName) (*gogit.Repository, error) {
		opts := &gogit.CloneOptions{
			URL:      g.RepoURL,
			Progress: os.Stdout,
			Auth:     auth,
		}
		if refName != "" {
			opts.ReferenceName = refName
			opts.SingleBranch = true
		}
		var repo *gogit.Repository
		err := withNetworkRetry(ctx, "Clone of "+g.redactedURL(), g.RepoURL, func() error {
			_ = os.RemoveAll(g.LocalPath)
			if err := os.MkdirAll(g.LocalPath, 0755); err != nil {
				return err
			}
			var err error
			repo, err = gogit.PlainCloneContext(ctx, g.LocalPath, false, opts)
			return err
		})
		return repo, err
	}

	var (
		repo     *gogit.Repository
		cloneErr error
	)
	switch {
	case ref != "":
		// Try the ref as a branch, then a tag; last-resort clone the default branch
		// (the pinned SHA must still be reachable or Checkout fails hard below). A network error
		// that outlasted its retries says nothing about the ref, so it is returned rather than
		// spent again on the next guess (run 50371744200 made all three connects inside ~130 ms).
		if repo, cloneErr = tryClone(plumbing.NewBranchReferenceName(ref)); cloneErr != nil && !isTransientNetworkError(cloneErr) {
			if repo, cloneErr = tryClone(plumbing.NewTagReferenceName(ref)); cloneErr != nil && !isTransientNetworkError(cloneErr) {
				repo, cloneErr = tryClone("")
			}
		}
	default:
		repo, cloneErr = tryClone("")
	}
	if cloneErr != nil {
		return mapCloneError(g.RepoURL, cloneErr)
	}
	g.Repo = repo
	return g.Checkout(commitSHA)
}

// Checkout checks out a specific commit by its full SHA in DETACHED HEAD. It
// FAILS HARD if the commit object is not present in the local clone — the caller
// must never silently land on the branch tip (TOCTOU: a ref can move after a scan
// pins the commit). SHA-1 git object ids are 40 hex chars.
func (g *GIT) Checkout(sha string) error {
	if g.Repo == nil {
		return fmt.Errorf("repository not initialized")
	}
	trimmed := strings.TrimSpace(sha)
	if len(trimmed) != 40 {
		return fmt.Errorf("commit SHA %q must be a full 40-character hex object id", sha)
	}
	h := plumbing.NewHash(trimmed)
	// Confirm the object is present so we fail closed rather than checking out
	// whatever HEAD happens to be.
	if _, err := g.Repo.CommitObject(h); err != nil {
		return fmt.Errorf("pinned commit %s not present in clone of %s (fail-closed; no fallback to ref tip): %w", trimmed, g.redactedURL(), err)
	}
	w, err := g.Repo.Worktree()
	if err != nil {
		return fmt.Errorf("failed to get worktree: %w", err)
	}
	if err := w.Checkout(&gogit.CheckoutOptions{Hash: h, Force: true}); err != nil {
		return fmt.Errorf("failed to checkout pinned commit %s: %w", trimmed, err)
	}
	fmt.Printf("Checked out pinned commit %s (detached HEAD).\n", trimmed)
	return nil
}

// HeadSHA returns the full 40-character commit SHA at the clone's current HEAD. The BYO
// IaC scan calls it immediately after cloning a ref to PIN the exact commit it scanned,
// so the later deploy checks out those precise bytes (TOCTOU-safe).
func (g *GIT) HeadSHA() (string, error) {
	if g.Repo == nil {
		return "", fmt.Errorf("repository not initialized")
	}
	ref, err := g.Repo.Head()
	if err != nil {
		return "", fmt.Errorf("failed to resolve HEAD for %s: %w", g.redactedURL(), err)
	}
	return ref.Hash().String(), nil
}

// isCorrectRepo checks if the local path contains the correct repository.
func (g *GIT) isCorrectRepo() bool {
	repo, err := gogit.PlainOpen(g.LocalPath)
	if err != nil {
		return false
	}

	remotes, err := repo.Remotes()
	if err != nil {
		return false
	}

	for _, r := range remotes {
		for _, u := range r.Config().URLs {
			if u == g.RepoURL {
				return true
			}
		}
	}
	return false
}

// Pull pulls the latest changes from the remote repository, after checking the remote against the
// repository URL rule.
func (g *GIT) Pull(ctx context.Context) error {
	if g.Repo == nil {
		return fmt.Errorf("repository not initialized")
	}
	if err := g.checkRemote(ctx); err != nil {
		return err
	}
	return g.pull(ctx)
}

// pull is Pull without the remote check, for Clone's reuse path, which has already made it. The
// caller guarantees g.Repo is set.
func (g *GIT) pull(ctx context.Context) error {
	fmt.Printf("Pulling changes for %s...\n", g.redactedURL())

	w, err := g.Repo.Worktree()
	if err != nil {
		return fmt.Errorf("failed to get worktree: %w", err)
	}

	pullOptions := &gogit.PullOptions{
		RemoteName: "origin",
	}

	auth, err := g.getAuth()
	if err == nil {
		pullOptions.Auth = auth
	}

	err = w.PullContext(ctx, pullOptions)
	if err != nil && err != gogit.NoErrAlreadyUpToDate {
		if err == transport.ErrEmptyRemoteRepository {
			fmt.Printf("Remote repository %s is empty.\n", g.redactedURL())
			return nil
		}
		return fmt.Errorf("failed to pull changes: %w", scrubCause(g.RepoURL, err))
	}

	fmt.Println("Pulled latest changes.")
	return nil
}

// Push pushes local commits to the remote repository.
//
// ctx bounds the network operation, for the reason Clone's doc records (#987): go-git's HTTP
// transport has NO default client timeout, so a remote that accepts the TCP connection and then
// stalls — a hung proxy, a black-holed firewall, a wedged git server — blocks forever. Push is the
// GitOps WRITE path (addons_gitops.go, manifests_gen.go), and both callers already hold a live ctx;
// without this the job could not be cancelled, had no deadline, and held its runner slot until the
// process was killed (#2034).
func (g *GIT) Push(ctx context.Context) error {
	if g.Repo == nil {
		return fmt.Errorf("repository not initialized")
	}

	if g.DryRun {
		fmt.Printf("Dry-run mode: Skipping actual push for %s.\n", g.redactedURL())
		return nil
	}

	if err := g.checkRemote(ctx); err != nil {
		return err
	}
	fmt.Printf("Pushing changes to %s...\n", g.redactedURL())
	auth, err := g.getAuth()
	if err != nil {
		return fmt.Errorf("failed to get auth method for push: %w", err)
	}

	pushOptions := &gogit.PushOptions{
		RemoteName: "origin",
		Auth:       auth,
	}

	err = g.Repo.PushContext(ctx, pushOptions)
	if err != nil && err != gogit.NoErrAlreadyUpToDate {
		return fmt.Errorf("failed to push changes: %w", scrubCause(g.RepoURL, err))
	}

	fmt.Println("Pushed changes successfully.")
	return nil
}

// FallbackAuthorName and FallbackAuthorEmail are the commit identity used only when no git config
// (repo, global or system) names one.
const (
	FallbackAuthorName  = "Alethia"
	FallbackAuthorEmail = "no-reply@alethialabs.io"
)

// commitOptions returns the options for a commit in r. An identity found in git config wins, so
// a self-hosted runner with user.name/user.email set commits as that identity. Without one —
// the runner container and CI have no ~/.gitconfig — go-git refuses with ErrMissingAuthor, and
// before this fallback every product commit (the app-manifest scaffold among them) failed there.
func commitOptions(r *gogit.Repository) *gogit.CommitOptions {
	probe := &gogit.CommitOptions{}
	if err := probe.Validate(r); errors.Is(err, gogit.ErrMissingAuthor) {
		sig := &object.Signature{Name: FallbackAuthorName, Email: FallbackAuthorEmail, When: time.Now()}
		return &gogit.CommitOptions{Author: sig, Committer: sig}
	}
	return &gogit.CommitOptions{}
}

// AddAndCommit stages all changes and commits them.
func (g *GIT) AddAndCommit(message string) error {
	if g.Repo == nil {
		return fmt.Errorf("repository not initialized")
	}

	if g.DryRun {
		fmt.Printf("Dry-run mode: Skipping commit for %s.\n", g.redactedURL())
		return nil
	}

	w, err := g.Repo.Worktree()
	if err != nil {
		return fmt.Errorf("failed to get worktree: %w", err)
	}

	// Add all changes
	_, err = w.Add(".")
	if err != nil {
		return fmt.Errorf("failed to add changes to git index: %w", err)
	}

	_, err = w.Commit(message, commitOptions(g.Repo))
	if err != nil {
		return fmt.Errorf("failed to commit changes: %w", err)
	}

	fmt.Printf("Committed changes with message: '%s'\n", message)
	return nil
}

// ResetAndRestoreChanges discards local changes and untracked files.
func (g *GIT) ResetAndRestoreChanges() error {
	if g.Repo == nil {
		return fmt.Errorf("repository not initialized")
	}

	w, err := g.Repo.Worktree()
	if err != nil {
		return fmt.Errorf("failed to get worktree: %w", err)
	}

	// Discard all changes in the working directory and staging area
	err = w.Reset(&gogit.ResetOptions{
		Mode: gogit.HardReset,
	})
	if err != nil {
		return fmt.Errorf("failed to reset worktree: %w", err)
	}

	// Clean untracked files and directories
	err = w.Clean(&gogit.CleanOptions{
		Dir: true, // Clean untracked directories
	})
	if err != nil {
		return fmt.Errorf("failed to clean worktree: %w", err)
	}

	fmt.Println("Reset staged and restored all changes.")
	return nil
}

// IsDirty checks if the repository has uncommitted changes or untracked files.
func (g *GIT) IsDirty() (bool, error) {
	if g.Repo == nil {
		return false, fmt.Errorf("repository not initialized")
	}
	w, err := g.Repo.Worktree()
	if err != nil {
		return false, fmt.Errorf("failed to get worktree: %w", err)
	}

	s, err := w.Status()
	if err != nil {
		return false, fmt.Errorf("failed to get worktree status: %w", err)
	}

	return !s.IsClean(), nil
}

// FileExists reports whether a usable file exists at relativePath within the local
// repository path. It answers "is there a file here we can work with", so only a
// successful stat is a yes: an ambiguous failure (ENOTDIR when a parent component is a
// regular file, EACCES, ELOOP) reports false rather than being read as "already present",
// which would let a caller skip writing to a destination it can never reach.
func (g *GIT) FileExists(relativePath string) bool {
	fullPath := filepath.Join(g.LocalPath, relativePath)
	_, err := os.Stat(fullPath)
	return err == nil
}

// CopyFiles copies files from source to destination, ignoring specified files.
func (g *GIT) CopyFiles(src, dst string, ignoreFiles []string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}

		relPath, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}

		// Check if the file/directory should be ignored
		for _, ignore := range ignoreFiles {
			if relPath == ignore || strings.HasPrefix(relPath, ignore+"/") {
				if info.IsDir() {
					return filepath.SkipDir
				} else {
					return nil
				}
			}
		}

		destPath := filepath.Join(dst, relPath)

		if info.IsDir() {
			return os.MkdirAll(destPath, info.Mode())
		}

		srcFile, err := os.Open(path)
		if err != nil {
			return err
		}
		defer srcFile.Close()

		dstFile, err := os.Create(destPath)
		if err != nil {
			return err
		}
		defer dstFile.Close()

		_, err = io.Copy(dstFile, srcFile)
		return err
	})
}

// ClearRepoContents removes all files and directories (except .git) from the local repository path.
func (g *GIT) ClearRepoContents() error {
	// Ensure the local path exists and is a directory. A stat failure that is not
	// ENOENT (ENOTDIR, EACCES, ELOOP, ENAMETOOLONG) leaves info nil, so it has to be
	// reported before info is dereferenced.
	info, err := os.Stat(g.LocalPath)
	if err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("failed to stat local path %s: %w", g.LocalPath, err)
	}
	if err != nil || !info.IsDir() {
		return fmt.Errorf("local path %s does not exist or is not a directory", g.LocalPath)
	}

	dirEntries, err := os.ReadDir(g.LocalPath)
	if err != nil {
		return fmt.Errorf("failed to read local repository directory: %w", err)
	}

	for _, entry := range dirEntries {
		if entry.Name() != ".git" {
			itemPath := filepath.Join(g.LocalPath, entry.Name())
			if err := os.RemoveAll(itemPath); err != nil {
				return fmt.Errorf("failed to remove %s: %w", itemPath, err)
			}
		}
	}
	return nil
}

// Bootstrap bootstraps the infrastructure-as-code repository. ctx bounds the push it ends with.
//
// It has no production caller, and that is deliberate: it is kept as groundwork
// for the starter-template flow of epic #2766 (maintainer ruling B on #4109,
// 2026-09-18). It copies a template repository into a project's IaC repository,
// skipping ".git" and the "variable-template" directory, then copies each
// template file named in repoFilesMap to its destination path. That
// template-instantiation contract is what a scaffold-from-template flow needs,
// so do not delete this as dead code because nothing calls it; wire it into
// #2766 instead, or ask the maintainer to reverse the ruling on #4109.
//
// No checker flags it today, so it carries no suppression. golangci-lint's
// `unused` linter (.golangci.yml) does not report exported identifiers, and the
// repo's dead-code check (apps/console `check:dead-code`) reads only the console's
// TypeScript. Only the tests in this package call it: git_ops_test.go,
// git_more_test.go and cov_git_test.go.
func (g *GIT) Bootstrap(ctx context.Context, templateRepo *GIT, repoFilesMap map[string]string, updateRepo bool, logger *utils.Logger) error {
	logger.Info(fmt.Sprintf("Bootstrapping infrastructure-as-code git repository into %s...", g.LocalPath), "git")
	changes := false
	ignoreFiles := []string{".git", "variable-template"}

	if !g.FileExists("main.tf") {
		logger.Info("Initial infrastructure repo bootstrap", "git")
		if err := g.ClearRepoContents(); err != nil {
			return err
		}
		if err := g.CopyFiles(templateRepo.LocalPath, g.LocalPath, ignoreFiles); err != nil {
			return err
		}
		changes = true
	} else if updateRepo {
		logger.Info("Updating repo due to update flag", "git")
		if err := g.CopyFiles(templateRepo.LocalPath, g.LocalPath, ignoreFiles); err != nil {
			return err
		}
		changes = true
	} else {
		logger.Warn("main.tf file exists and will not overwrite!", "git")
	}

	for varFileSrc, varFileDst := range repoFilesMap {
		fullVarFileDstPath := filepath.Join(g.LocalPath, varFileDst)
		if !g.FileExists(varFileDst) || updateRepo {
			if err := os.MkdirAll(filepath.Dir(fullVarFileDstPath), 0755); err != nil {
				return err
			}
			srcPath := filepath.Join(templateRepo.LocalPath, varFileSrc)
			if err := g.copyFile(srcPath, fullVarFileDstPath); err != nil {
				return err
			}
			changes = true
		} else {
			logger.Warn(fmt.Sprintf("%s file exists and will not overwrite it!", varFileDst), "git")
		}
	}

	dirty, err := g.IsDirty()
	if err != nil {
		return err
	}
	if dirty {
		changes = true
	}

	if changes {
		if err := g.AddAndCommit("idp-installer: auto-committing changes"); err != nil {
			return err
		}
		return g.Push(ctx)
	}

	logger.Info("No changes found in client tf repository", "git")
	return nil
}

func (g *GIT) copyFile(src, dst string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return err
	}
	defer srcFile.Close()

	dstFile, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer dstFile.Close()

	_, err = io.Copy(dstFile, srcFile)
	return err
}
