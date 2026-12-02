// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package git

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	gogit "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/plumbing"
)

// shaFixture is a bare repository built for the commit-SHA clone path that ANALYZE_REPO re-scans
// rely on (#8463): each job is queued with `ref: <commit sha>`, which may be a branch head, an
// older commit, or a commit no branch or tag reaches at all (a pull request's head).
type shaFixture struct {
	url     string // file:// URL of the bare repo
	headSHA string // tip of the default branch "trunk" (a.txt = "head")
	midSHA  string // an older, UNTAGGED commit on trunk — no ref points at it (a.txt = "mid")
	pullSHA string // reachable only from refs/pull/1/head, never from a branch or tag (a.txt = "pull")
}

// makeBareSHAFixture builds the fixture. allowSHAWant sets uploadpack.allowReachableSHA1InWant on
// the bare repo, so its upload-pack advertises fetch-by-SHA as GitHub and GitLab do; without it the
// server refuses an exact-SHA want, as some self-hosted servers do.
func makeBareSHAFixture(t *testing.T, allowSHAWant bool) shaFixture {
	t.Helper()
	work := t.TempDir()
	write := func(content string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		gitCmd(t, work, "add", ".")
		gitCmd(t, work, "commit", "-q", "-m", content)
		return gitCmd(t, work, "rev-parse", "HEAD")
	}
	gitCmd(t, work, "init", "-q", "-b", "trunk")
	write("root")
	midSHA := write("mid")
	headSHA := write("head")
	gitCmd(t, work, "checkout", "-q", "-b", "pr", midSHA)
	pullSHA := write("pull")
	gitCmd(t, work, "checkout", "-q", "trunk")

	bare := filepath.Join(t.TempDir(), "remote.git")
	gitCmd(t, work, "clone", "-q", "--bare", work, bare)
	// Move the pull request's commit off every branch: GitHub keeps it under refs/pull/<n>/head,
	// which a normal clone (refs/heads/* and tags) never fetches.
	gitCmd(t, bare, "update-ref", "refs/pull/1/head", pullSHA)
	gitCmd(t, bare, "update-ref", "-d", "refs/heads/pr")
	if allowSHAWant {
		gitCmd(t, bare, "config", "uploadpack.allowReachableSHA1InWant", "true")
	}
	return shaFixture{url: "file://" + bare, headSHA: headSHA, midSHA: midSHA, pullSHA: pullSHA}
}

// cloneAt clones fx at ref into a fresh directory and asserts the working tree and HEAD are exactly
// the commit wantSHA with a.txt = wantFile. It returns the opened clone.
func cloneAt(t *testing.T, url, ref, wantFile, wantSHA string) *GIT {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "clone")
	g := &GIT{RepoURL: url, LocalPath: dir}
	if err := g.Clone(context.Background(), ref, true); err != nil {
		t.Fatalf("Clone(ref=%q): %v", ref, err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != wantFile {
		t.Fatalf("Clone(ref=%q) checked out a.txt=%q, want %q", ref, got, wantFile)
	}
	sha, err := g.HeadSHA()
	if err != nil {
		t.Fatalf("HeadSHA after Clone(ref=%q): %v", ref, err)
	}
	if sha != wantSHA {
		t.Fatalf("HeadSHA after Clone(ref=%q) = %s, want %s", ref, sha, wantSHA)
	}
	return g
}

// countCommits walks the clone's history from HEAD and returns how many commits it holds.
func countCommits(t *testing.T, repo *gogit.Repository) int {
	t.Helper()
	head, err := repo.Head()
	if err != nil {
		t.Fatal(err)
	}
	iter, err := repo.Log(&gogit.LogOptions{From: head.Hash()})
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for {
		if _, err := iter.Next(); err != nil {
			break
		}
		n++
	}
	return n
}

// TestCloneChecksOutAnyCommitSHA locks the re-scan contract: a branch, a tag-less older commit, the
// branch head by SHA, and a commit that only a pull-request ref reaches all clone to exactly those
// bytes when the host allows fetch-by-SHA.
func TestCloneChecksOutAnyCommitSHA(t *testing.T) {
	fx := makeBareSHAFixture(t, true)
	cases := []struct {
		name     string
		ref      string
		wantFile string
		wantSHA  string
	}{
		{"branch", "trunk", "head", fx.headSHA},
		{"SHA of the branch head", fx.headSHA, "head", fx.headSHA},
		{"SHA of an older commit no ref points at", fx.midSHA, "mid", fx.midSHA},
		{"uppercase SHA of an older commit", upperHex(fx.midSHA), "mid", fx.midSHA},
		{"SHA reachable only from a pull-request ref", fx.pullSHA, "pull", fx.pullSHA},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cloneAt(t, fx.url, tc.ref, tc.wantFile, tc.wantSHA)
		})
	}
}

// TestCloneFetchesASHAShallowWhenTheHostAllowsIt asserts the SHA path fetches one commit, not the
// repository's full history, when the host advertises fetch-by-SHA — a re-scan runs on every push.
func TestCloneFetchesASHAShallowWhenTheHostAllowsIt(t *testing.T) {
	fx := makeBareSHAFixture(t, true)
	g := cloneAt(t, fx.url, fx.headSHA, "head", fx.headSHA)
	if n := countCommits(t, g.Repo); n != 1 {
		t.Fatalf("SHA clone holds %d commits, want a depth-1 fetch (1)", n)
	}
}

// TestCloneFallsBackToAFullFetchWhenTheHostRefusesSHAWants asserts a host that does not allow
// fetch-by-SHA still yields the pinned commit — via the full-history clone — for a branch head and
// for an older commit, and that a commit no branch or tag reaches fails closed rather than leaving
// some other commit checked out.
func TestCloneFallsBackToAFullFetchWhenTheHostRefusesSHAWants(t *testing.T) {
	fx := makeBareSHAFixture(t, false)
	g := cloneAt(t, fx.url, fx.midSHA, "mid", fx.midSHA)
	if n := countCommits(t, g.Repo); n != 2 {
		t.Fatalf("fallback clone at the older commit holds %d commits of history, want 2 (a full fetch)", n)
	}
	cloneAt(t, fx.url, fx.headSHA, "head", fx.headSHA)

	h := &GIT{RepoURL: fx.url, LocalPath: filepath.Join(t.TempDir(), "clone")}
	if err := h.Clone(context.Background(), fx.pullSHA, true); err == nil {
		t.Fatal("Clone of a SHA the host will neither serve by id nor advertise succeeded; it must fail closed")
	}
}

// TestCloneSHAClonesAreDetachedAtTheCommit asserts the SHA path leaves HEAD detached at the commit
// rather than on a branch that could later be pulled forward.
func TestCloneSHAClonesAreDetachedAtTheCommit(t *testing.T) {
	fx := makeBareSHAFixture(t, true)
	g := cloneAt(t, fx.url, fx.midSHA, "mid", fx.midSHA)
	head, err := g.Repo.Reference(plumbing.HEAD, false)
	if err != nil {
		t.Fatal(err)
	}
	if head.Type() != plumbing.HashReference {
		t.Fatalf("HEAD after a SHA clone is %s, want detached at %s", head.Target(), fx.midSHA)
	}
}

// upperHex returns s with its hex letters upper-cased.
func upperHex(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'a' && c <= 'f' {
			b[i] = c - 'a' + 'A'
		}
	}
	return string(b)
}
