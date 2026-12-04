<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Releases

How Alethia is versioned, which branch owns each version number, and how a platform release note is
written. User-facing material lives in the docs changelog section
(`apps/docs/content/docs/changelog/`); this file is the contributor half.

## Two kinds of version

| What | Versioned by | Lives where |
|---|---|---|
| **Components**: the CLI (`apps/cli`) and the runner (`apps/runner`) | release-please, from conventional commits | `.release-please-manifest.json` and each component's `CHANGELOG.md` **on `main`**; tags `cli-vX.Y.Z` and `runner-vX.Y.Z` |
| **Platform**: the console (enterprise and community), its migrations, the runner and the docs, published together | release-please package `deploy` (component `platform`), at a version a person chooses | `.release-please-manifest.json`, `deploy/CHANGELOG.md` and `deploy/releases.json` **on `main`**; tag `vX.Y.Z`; images `ghcr.io/alethialabs-io/<image>:X.Y.Z` |

Versions are SemVer pre-releases toward 1.0 (founder ruling 2026-12-03): `1.0.0-alpha.N` is shown as
"Alethia 1.0 Early Access N", `1.0.0-beta.N` as "Beta N". The platform package uses release-please's
`prerelease` versioning with type `alpha`, so an ordinary release moves `alpha.N` to `alpha.N+1`.

## Cutting a platform release

1. **Choose the version** with `"release-as"` on the `deploy` package in `release-please-config.json`,
   in a PR into `dev`. The config is used rather than a `Release-As:` footer because it is reviewed as
   a diff and does not depend on how the squash merge rewrites commit messages. The PR must change a
   file under `deploy/`, or release-please has no commit for the package and opens no release PR.
2. **Promote.** On `main`, release-please opens
   `release-please--branches--main--components--platform`. It changes only the manifest,
   `deploy/CHANGELOG.md` and `deploy/releases.json`, so `.claude/hooks/guard-merge.sh` admits it under
   the release-PR rule (CLAUDE.md §4) once its checks are green and `dev` holds nothing under
   `deploy/` that `main` lacks.
3. **Merging it** creates the tag `vX.Y.Z` and a GitHub pre-release, and the tag runs
   `.github/workflows/release-platform.yml`. That workflow tags `console`, `console-migrate`, `docs` and
   `runner` with the version from the images `deploy-console.yml` already pushed for an equivalent
   commit, builds and boots `console-community`, and checks each image anonymously
   (`scripts/ci/release-platform.sh` says when re-tagging is honest).
4. **Remove `release-as`** in a follow-up PR once the tag exists. Left in place, it makes release-please
   propose the same version again.

A platform release is **silent** unless a person makes it otherwise. Nothing in this repository
writes a release post, sends a release email or adds a news entry. Posts are MDX in the private web
repository, and its `release-email.yml` runs only when a person dispatches it. Release posts stay
goal-gated (founder ruling 2026-12-04).

`console-community` is the one image the release builds itself, and GHCR creates its package
**private**. A person makes it public once, at
`https://github.com/orgs/alethialabs-io/packages/container/console-community/settings`. The API cannot
change a package's visibility. Until then, the release's `verify` job warns and does not fail.

`console-migrate` is built from the enterprise `Dockerfile`, so it carries `ee/`. The community image's
migrate stage (`Dockerfile.community --target migrate`) is booted by the release but not published.

## Why `dev` and `main` disagree on the manifest, and why that is correct

On 2026-11-23 the two branches read:

| Branch | `apps/cli` | `apps/runner` |
|---|---|---|
| `main` | 0.11.1 | 0.11.0 |
| `dev` | 0.6.1 | 0.6.0 |

`main` is right. Its values match the newest `cli-v*` and `runner-v*` tags.

**Why they differ.** release-please runs only on `main` (`.github/workflows/release-please.yml`,
`on: push: branches: [main]`). Each release PR it opens targets `main`, and merging one writes the
manifest and the component `CHANGELOG.md` **on `main` only**. Nothing carries those commits back to
`dev`: a promotion goes the other way (`release/<sha>` → `main`, `.github/workflows/promote.yml`),
and there is no back-merge. So `dev`'s copy stays wherever it last was.

**Why `dev` reads 0.6.x rather than 0.2.x.** `dev`'s copy moved exactly once by accident. Dependabot
PR #4382 (2026-09-09, a gRPC bump) was built on a branch that already held `main`'s release commits
for runner 0.3.0 through cli 0.6.1. Its squash merge carried them into `dev` with it. That is
the only manifest change on `dev` since release 0.3.0 / 0.2.0
(`git log origin/dev -- .release-please-manifest.json`).

**Why the stale copy is harmless.** Nothing reads `dev`'s manifest:

- release-please reads the manifest of the branch it releases, which is `main`. A manual
  `workflow_dispatch` of the workflow still targets the repository's default branch.
- A promotion merge is three-way. The merge base is the previously promoted `dev` commit, whose
  manifest is the same 0.6.x, so `dev` has not changed the file and `main`'s value wins with no
  conflict. The component changelogs behave the same way.

**Why `dev` is not hand-synced to `main`.** A one-off edit on `dev` to `main`'s values buys no
behaviour, does not stay true, and adds a way to break a promotion:

1. It stops being true at `main`'s next release, because release commits never flow back.
2. If `main` releases between the sync landing on `dev` and the next promotion merging, both sides
   have changed the same two adjacent lines differently. The promotion PR then has a merge conflict.
   Because a `release/<sha>` head is never moved, the conflict has to be resolved by hand.
   Reproduced with `git merge-file`: base 0.6.1, `dev` 0.11.1, `main` 0.12.0 → conflict. Without
   the sync, the same merge is clean.

So the rule is: **`main` is the only source of truth for component versions. Do not edit
`.release-please-manifest.json` or a component `CHANGELOG.md` on `dev`.** To read the released
version from a `dev` checkout:

```bash
git fetch origin main
git show origin/main:.release-please-manifest.json
```

To force a version (the release-candidate cut), put a `Release-As: X.Y.Z` footer in a commit that
touches the component and let release-please propose it on `main`. Do not edit the manifest.
"Touches" means the commit changes a file under the package directory. release-please assigns a
commit with no changed files (`git commit --allow-empty`) to every package, so an empty
`Release-As:` commit would set the version of the CLI and the runner together.

## A release can miss a commit

release-please finds a component's new commits by walking `main` from newest to oldest. The walk
uses GitHub's commit history, which has the same order as `git log`: by commit date, across every
parent. release-please stops the component's list at its last release commit, **by position in that
walk, not by ancestry** (`commitsAfterSha` in release-please's `manifest.js`). The upstream README
states the assumption: with squash merges, "commits are sorted by merge date".

Our promotions break that assumption. A promotion merges a pinned `dev` commit into `main`, so dev's
squash commits reach `main` hours after their commit date. Take a `dev` commit X that changes
`apps/cli`, and the merge commit R of a CLI release PR. If X is committed before R but promoted after
it, X sorts below R in the walk. release-please then never sees X: X is not in the changelog and does
not count towards the version bump. If X is the only CLI change, release-please opens no release PR,
and the run log says `No commits for path: apps/cli, skipping`.

This has happened three times. `scripts/release-cursor.sh lost <ref>` finds each one when it is run
at the commit before each release:

| Release | Hidden commit | Effect |
|---|---|---|
| runner 0.9.0 | #5344 | not in the changelog |
| runner 0.10.0 | #6566 | not in the changelog |
| cli 0.11.1 | #7237 (`feat`) | released as a patch, not a minor |

Two things stop it:

- **`.claude/hooks/guard-merge.sh` refuses to merge a release PR while `dev` holds commits under that
  component that `main` does not.** Wait for the next promotion. release-please adds those commits
  to the same release PR, and you then merge it. To see what is waiting, run
  `scripts/release-cursor.sh pending origin/main origin/dev`.
- **The `release-cursor` job in `release-please.yml` runs after every push to `main`.** It fails, and
  names each commit, when a commit on `main` is hidden from release-please. A failure means a release
  PR was merged in some way that the guard did not check.

When the job fails, the hidden commits are on `main` but no release includes them. To release them,
merge a PR into `dev` that changes a file under the component. Give it a conventional subject such
as `fix(cli): …`, and optionally a `Release-As: X.Y.Z` footer. This commit is newer than every
release commit, so release-please sees it, and the next promotion opens the release PR. Write the
hidden commits' changes into that PR's description so that the changelog entry says what was
released.

## Writing a platform release note

1. Copy [`TEMPLATE.md`](./TEMPLATE.md) to `apps/docs/content/docs/changelog/<release>.mdx`, for
   example `1.0.0-beta.1.mdx`, and add the file to that folder's `meta.json`, newest first after
   `index`.
2. Fill every field from `main` at the commit being released: the console image digest, the CLI and
   runner versions from `main`'s manifest, and the commit SHA.
3. Open the PR into `dev` like any docs change. The note reaches the site with the next promotion.
