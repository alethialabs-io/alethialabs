#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Prune the repository's GitHub Actions cache down to what a run can still restore (#8563).
#
# The repo has ONE 10 GB cache budget, and GitHub evicts least-recently-ACCESSED entries past it.
# Superseded entries are therefore the dangerous ones: main writes a fresh per-sha Turbo set on
# every push (~25-35 a week), and a set written an hour ago counts as more recently used than the
# e2e nightly's tofu plugin cache, which is read once a day. Left alone, superseded trunk entries
# push the nightly's cache out — which is what happened on 2026-12-03.
#
# Deletes exactly two kinds of entry:
#   closed-pr   every entry on refs/pull/<n>/merge whose PR is no longer OPEN — only that PR
#               could ever restore it. A PR whose state cannot be read is KEPT.
#   superseded  within one ref, every entry but the NEWEST of its key prefix, where the prefix is
#               the key minus a trailing 40- or 64-hex hash (a commit sha or a hashFiles digest).
#               restore-keys resolves to the newest entry of a prefix, so an older one is never
#               restored again. The newest entry of every prefix on every ref is always kept.
# Never touched as "superseded": a key with no trailing hash; buildkit's own `buildkit-*` / `index-*`
# layer entries (content addressed and shared across images, so "older" means nothing); and
# actions/setup-go's `setup-go-*` keys, whose trailing hash is the go.sum digest that IDENTIFIES the
# module (setup-go has no restore-keys and looks up exact keys only), so two of them under one
# prefix are two modules' live caches, not an old and a new one.
#
# Usage: actions-cache-prune.sh [--dry-run] [--self-test]
#   GH_TOKEN with `actions: write` (+ `pull-requests: read`); GITHUB_REPOSITORY or the default below.

set -euo pipefail

REPO="${GITHUB_REPOSITORY:-alethialabs-io/alethialabs}"

# The selection, as one jq program over `gh cache list --json id,key,ref,createdAt,sizeInBytes`,
# with $closed = the refs of PRs that are no longer open. Emits one TSV row per entry to delete.
read -r -d '' SELECT <<'JQ' || true
def prefix:
  if (.key | test("^(buildkit-|index-|setup-go-)")) then null
  else ((.key | capture("^(?<p>.+)-[0-9a-f]{40}(?:[0-9a-f]{24})?$") | .p) // null)
  end;
def isclosed($closed): .ref as $r | any($closed[]; . == $r);
( [ .[] | select(isclosed($closed)) | . + {why: "closed-pr"} ] )
+ ( [ .[] | select(isclosed($closed) | not) | . + {p: prefix} | select(.p != null) ]
    | group_by([.ref, .p])
    | map(sort_by(.createdAt) | .[:-1] | map(. + {why: "superseded"}))
    | add // [] )
| .[]
| [.id, .sizeInBytes, .why, .ref, .key] | @tsv
JQ

# Deletion candidates for a cache list on stdin, given a JSON array of closed refs.
select_doomed() { jq -r --argjson closed "$1" "$SELECT"; }

self_test() {
  local fixture got fails=0
  fixture='[
    {"id":1,"key":"turbo-Linux-build-1111111111111111111111111111111111111111","ref":"refs/heads/main","createdAt":"2026-12-01T00:00:00Z","sizeInBytes":10},
    {"id":2,"key":"turbo-Linux-build-2222222222222222222222222222222222222222","ref":"refs/heads/main","createdAt":"2026-12-02T00:00:00Z","sizeInBytes":10},
    {"id":3,"key":"tofu-plugins-1.9.0-Linux-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ref":"refs/heads/main","createdAt":"2026-11-20T00:00:00Z","sizeInBytes":10},
    {"id":4,"key":"turbo-Linux-build-3333333333333333333333333333333333333333","ref":"refs/pull/7/merge","createdAt":"2026-12-03T00:00:00Z","sizeInBytes":10},
    {"id":5,"key":"turbo-Linux-build-4444444444444444444444444444444444444444","ref":"refs/pull/8/merge","createdAt":"2026-12-03T00:00:00Z","sizeInBytes":10},
    {"id":6,"key":"buildkit-blob-1-sha256:5555555555555555555555555555555555555555555555555555555555555555","ref":"refs/heads/main","createdAt":"2026-11-01T00:00:00Z","sizeInBytes":10},
    {"id":7,"key":"buildkit-blob-1-sha256:6666666666666666666666666666666666666666666666666666666666666666","ref":"refs/heads/main","createdAt":"2026-11-02T00:00:00Z","sizeInBytes":10},
    {"id":8,"key":"some-key-without-hash","ref":"refs/heads/main","createdAt":"2026-11-01T00:00:00Z","sizeInBytes":10},
    {"id":9,"key":"some-key-without-hash-v2","ref":"refs/heads/main","createdAt":"2026-11-02T00:00:00Z","sizeInBytes":10},
    {"id":10,"key":"turbo-Linux-build-7777777777777777777777777777777777777777","ref":"refs/heads/dev","createdAt":"2026-11-01T00:00:00Z","sizeInBytes":10},
    {"id":11,"key":"setup-go-Linux-x64-ubuntu26-go-1.27.1-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","ref":"refs/heads/main","createdAt":"2026-11-01T00:00:00Z","sizeInBytes":10},
    {"id":12,"key":"setup-go-Linux-x64-ubuntu26-go-1.27.1-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","ref":"refs/heads/main","createdAt":"2026-11-02T00:00:00Z","sizeInBytes":10}
  ]'
  got="$(select_doomed '["refs/pull/7/merge"]' <<<"$fixture" | cut -f1,3 | sort -n | tr '\t\n' ': ')"
  if [[ "$got" == "1:superseded 4:closed-pr " ]]; then
    echo "ok   - deletes the superseded trunk entry and the closed PR's entry, nothing else"
  else
    echo "FAIL - expected '1:superseded 4:closed-pr ', got '$got'"; fails=$((fails + 1))
  fi
  # Mutation: with no closed PRs, the closed PR's entry (newest of its prefix on its ref) survives.
  got="$(select_doomed '[]' <<<"$fixture" | cut -f1 | tr '\n' ' ')"
  if [[ "$got" == "1 " ]]; then
    echo "ok   - an open PR's only entry is the newest of its prefix and is kept"
  else
    echo "FAIL - expected '1 ', got '$got'"; fails=$((fails + 1))
  fi
  return "$fails"
}

dry=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --self-test) self_test; exit $? ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

list="$(gh cache list -R "$REPO" -L 1000 --json id,key,ref,createdAt,sizeInBytes)"
total="$(jq '[.[].sizeInBytes] | add // 0' <<<"$list")"
echo "Before: $(jq length <<<"$list") entries, $((total / 1000000)) MB"

closed=()
while read -r n; do
  [[ -z "$n" ]] && continue
  if ! state="$(gh pr view "$n" -R "$REPO" --json state -q .state 2>/dev/null)"; then
    echo "PR #$n: state unreadable — keeping its caches"
    continue
  fi
  [[ "$state" == "OPEN" ]] || closed+=("refs/pull/$n/merge")
done < <(jq -r '.[].ref | capture("^refs/pull/(?<n>[0-9]+)/merge$") | .n' <<<"$list" | sort -u)
closed_json="$(printf '%s\n' "${closed[@]+"${closed[@]}"}" | jq -R . | jq -sc 'map(select(length > 0))')"

doomed="$(select_doomed "$closed_json" <<<"$list")"
freed=0
failed=0
while IFS=$'\t' read -r id size why ref key; do
  [[ -z "$id" ]] && continue
  if [[ "$dry" == 1 ]]; then
    echo "would delete  $why  $ref  $key  ($((size / 1000000)) MB)"
  elif gh cache delete "$id" -R "$REPO" >/dev/null; then
    echo "deleted  $why  $ref  $key  ($((size / 1000000)) MB)"
  else
    # Another run may have deleted it first; count it, do not fail the prune for it.
    echo "could not delete $id ($key)"; failed=$((failed + 1)); continue
  fi
  freed=$((freed + size))
done <<<"$doomed"

echo "$([[ "$dry" == 1 ]] && echo 'Would free' || echo 'Freed'): $((freed / 1000000)) MB of $((total / 1000000)) MB; $failed delete(s) failed"
