#!/usr/bin/env bash
#
# Atomically claim the next ready work unit from the GitHub Issues board — the
# instance-fleet analogue of the runner's claim_next_job. See .claude/COORDINATION.md.
#
# The pick-and-assign critical section is serialized across SAME-box instances by an atomic
# mkdir-lock (same primitive as compose-up.sh). Because instances on DIFFERENT machines can't see
# each other's lock (and all auth as the same GitHub user, so the assignee can't tell them apart),
# two extra guards give cross-box safety:
#   1. Pre-claim PR guard — skip a unit that already has an open/merged PR closing it (in flight on
#      another box, or merged-but-stale-open like an issue GitHub never auto-closed).
#   2. Claim-and-verify — after assigning, re-read the issue's lease comments and let the EARLIEST
#      lease (GitHub's server clock → skew-free) win; a later claimer cedes and re-picks. This is
#      the documented cross-box consensus. NEVER hand-claim an issue (assign/label by hand) — that
#      skips BOTH the lock and this verify; if this script offers a stale/wrong unit, fix the board
#      (close it / remove its class label) so it's skipped.
#
# Usage:
#   scripts/claim-work.sh [--class backend|ui|any]   # claim the next ready unit (default backend)
#   scripts/claim-work.sh --issue <n>                 # claim ONE named unit through the same path
#   scripts/claim-work.sh --issue <n> --takeover      # …and override the two guards, IF it is stalled
#   scripts/claim-work.sh --heartbeat <issue>         # re-stamp your lease (liveness; defeats reclaim)
#   scripts/claim-work.sh --release <n> [--reason <text>]  # give a claim back unfinished (label, assignee, comment)
#   scripts/claim-work.sh --self-test                 # run the claim-winner unit fixtures (no board)
#
# --issue exists because `needs:human` units were UNCLAIMABLE and therefore UNPROTECTED: the filter
# below skips them, so the only way to work one was a hand-claim — which bypasses the lock AND the
# verify, leaves no lease, and lets two instances start the same unit with nothing recording either.
# That is the first domino in issue #1247. A named claim still goes through the whole path; it just
# can't be picked autonomously, which is what the needs:human exclusion is actually for.
#
# --takeover exists because COORDINATION.md's documented remedy for a STALLED unit — "take one over
# with `claim-work.sh --issue <n>`" — could not work, for 100% of stalled units (#4428). A stalled
# unit is DEFINED as claimed AND held by a stuck PR, and the two `--issue` guards below refuse on
# exactly those two conditions. The instruction named an action the script forbids.
#
# It is not a relaxation of those guards, and deliberately not a general `--force`: it is refused
# unless the unit ACTUALLY satisfies the stalled predicate — `board_unit_is_stalled`, which is
# COORDINATION.md's definition (lease older than the lease TTL, and a PR holding it CONFLICTING or
# idle past ALETHIA_PR_IDLE_TTL — or, since #8240, NO PR referencing it and the lease's holder
# process provably gone) and is shared with the report rather than restated here, so the two
# cannot come to disagree about what "stalled" means. Every arm of that predicate is fail-closed: an
# unreadable lease, an unreachable PR list, a holder that cannot be proven gone or a fresh lease all
# answer "not stalled", because this flag's whole job is to justify overriding a guard and an
# UNKNOWN must never read as permission.
# Env: ALETHIA_CLAIM_VERIFY_DELAY (default 5s; 0 disables the cross-box verify) ·
#      ALETHIA_CLAIM_WINDOW (default 45s — the near-simultaneous contention window).
# This script intentionally single-quotes jq programs, JSON fixtures, and the ```lease``` printf
# template, so `$`/backtick content is meant to stay literal — SC2016 is a false positive here.
# shellcheck disable=SC2016
set -euo pipefail
cd "$(dirname "$0")/.."

CLASS="backend"
HEARTBEAT=""
SELFTEST=""
ONLY_ISSUE=""
TAKEOVER=""
RELEASE=""
REASON=""
# STALLED is resolved only on the --issue path, but Guard 1 in the pick loop reads it on EVERY path.
# Under `set -u` an unset STALLED aborted the autonomous loop the moment any candidate had a closing
# PR ("STALLED: unbound variable", exit 0, nothing claimed). Empty means "not a validated takeover".
STALLED=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --class) CLASS="${2:?}"; shift 2 ;;
    --class=*) CLASS="${1#*=}"; shift ;;
    --issue) ONLY_ISSUE="${2:?}"; shift 2 ;;
    --issue=*) ONLY_ISSUE="${1#*=}"; shift ;;
    --heartbeat) HEARTBEAT="${2:?}"; shift 2 ;;
    --takeover) TAKEOVER=1; shift ;;
    --release) RELEASE="${2:?--release needs an issue number}"; shift 2 ;;
    --release=*) RELEASE="${1#*=}"; shift ;;
    --reason) REASON="${2:?--reason needs a text}"; shift 2 ;;
    --reason=*) REASON="${1#*=}"; shift ;;
    --self-test) SELFTEST=1; shift ;;
    -h|--help) sed -n '2,31p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

VERIFY_DELAY="${ALETHIA_CLAIM_VERIFY_DELAY:-5}"
WINDOW="${ALETHIA_CLAIM_WINDOW:-45}"

command -v gh >/dev/null || { echo "gh (GitHub CLI) required" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq required" >&2; exit 1; }

INSTANCE="${ALETHIA_INSTANCE_ID:-$(hostname -s 2>/dev/null || hostname)-$$}"

# lease_body <branch>: the ```lease``` comment. `pid:` is this script's own `$$` and dies seconds after
# the claim, so it proves nothing about the holder; `holder_pid:` / `holder_start:` / `host:` name the
# AGENT process (the identity the worktree lease keys on, scripts/lib/wt-lease.sh), which is what
# board_unit_is_stalled reads to prove a dead lane's holder is gone (#8240). Outside an agent they are
# empty, and an empty identity can never prove anything gone.
lease_body() { # <branch>
  local holder holder_start=""
  holder="$(wt_self_pid)"
  [ -n "$holder" ] && holder_start="$(wt_procstart "$holder")"
  printf '```lease\ninstance: %s\npid: %s\nhost: %s\nholder_pid: %s\nholder_start: %s\nbranch: %s\nstamped_at: %s\n```' \
    "$INSTANCE" "$$" "$(wt_host)" "$holder" "$holder_start" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

# has_closing_pr / has_active_pr / active_pr_ref — the board↔PR guards. They live in
# scripts/lib/board-pr.sh because coordinate.sh needs the identical predicates, and this file used
# to carry a verbatim copy: one protocol with two call sites, where a drift is a silent false-ALLOW
# (two instances on one unit). Same reasoning as scripts/lib/wt-lease.sh; read that file for the
# fail-closed contract before changing either.
# (Sourced by path from the repo root — `cd "$(dirname "$0")/.."` above already put us there, so
# `$0`-relative would resolve against the caller's cwd instead.)
# shellcheck source=scripts/lib/board-pr.sh
. scripts/lib/board-pr.sh

# claim_winner <window_start_epoch>: read a `gh issue view --json comments` payload on STDIN and
# print the instance whose lease comment has the EARLIEST server createdAt within the window
# (tiebreak: lexicographically-smallest instance). Empty when no in-window lease exists. Using
# GitHub's server timestamps (not the client-stamped `stamped_at`) makes the winner skew-free, so
# every contender computes the SAME winner: the true first claimer always sees itself earliest and
# keeps; every later claimer sees someone earlier and cedes — no double-keep.
claim_winner() { # <window_start_epoch>  (comments JSON on stdin)
  jq -r --argjson ws "$1" '
    [ .comments[]?
      | select(.body | startswith("```lease"))
      | { c: (.createdAt | fromdateiso8601),
          i: ((.body | capture("instance: (?<x>[^\r\n]+)").x) // "") }
      | select(.c >= $ws and .i != "") ]
    | sort_by(.c, .i) | (.[0].i // "")'
}

# READY_JQ: the autonomous ready filter, applied to `gh issue list --json number,title,labels`.
# Ready = open, in class, not claimed, not blocked, not needs:human, not needs:design, not epic;
# ordered by wave then issue number. needs:human marks a unit awaiting a MAINTAINER decision (e.g. a
# product A/B/C call) — autonomous instances repeatedly mis-claimed those (#648, twice in one night)
# because only claimed/blocked were filtered. needs:design marks a unit awaiting the Claude-Design
# build (COORDINATION.md, "the routing rule"): nothing an autonomous builder can start; #6939 was handed
# out with it because only needs:human was filtered. Those two are every `needs:*` label the board
# defines (scripts/lib/board-labels.json). `epic` marks an umbrella/tracking issue that is decomposed
# into sub-issues and NEVER directly built — excluding it keeps `--class any` (and a mislabeled epic
# that also carries a class) from ever being handed to a builder.
#
# `--class any` passes NO label filter, so it must require a `class:` label in the jq instead —
# otherwise it returns every open issue in the repo and can hand a builder something that was
# never a board unit at all (coordinate.sh already gates on this; this didn't).
#
# coordinate.sh --self-test reads the `index("…")|not` lines below and pins the exclusion set, so a
# label added here is one deliberate decision there too.
READY_JQ='
  def waveord:
    (.labels | map(.name) | map(select(startswith("wave:"))) | (.[0] // "wave:z"))
    | ltrimstr("wave:")
    | (if . == "hygiene" then 50 else (ltrimstr("W") | tonumber? // 99) end);
  map(select(
    (.labels|map(.name)|any(startswith("class:")))
    and (.labels|map(.name)|index("claimed")|not)
    and (.labels|map(.name)|index("blocked")|not)
    and (.labels|map(.name)|index("needs:human")|not)
    and (.labels|map(.name)|index("needs:design")|not)
    and (.labels|map(.name)|index("epic")|not)
  ))
  | map(. + {ord: waveord})
  | sort_by(.ord, .number)
'

# Return success when a closing PR must block this candidate. Only a named issue whose stalled
# predicate was already validated may pass through; all ordinary claims remain fail-closed.
closing_pr_blocks_candidate() { # <named-issue-or-empty> <validated-stalled-or-empty>
  [ -z "$1" ] || [ -z "$2" ]
}

# run_self_test: exercise claim_winner against fixtures (no board / no gh). Server timestamps are
# the trust anchor, so these lock the winner-selection contract.
run_self_test() {
  local fails=0 ws
  _a() { if [ "$1" = "$2" ]; then echo "ok   - $3"; else echo "FAIL - $3: want '$1' got '$2'" >&2; fails=$((fails+1)); fi; }
  # window start = 2026-07-20T09:59:30Z (portable macOS/BSD -j -f, else GNU -d)
  ws="$(date -u -j -f '%Y-%m-%dT%H:%M:%SZ' '2026-07-20T09:59:30Z' +%s 2>/dev/null \
        || date -u -d '2026-07-20T09:59:30Z' +%s)"
  _a "box-A" "$(printf '%s' '{"comments":[{"createdAt":"2026-07-20T10:00:00Z","body":"```lease\ninstance: box-A\npid: 1\n```"}]}' | claim_winner "$ws")" "sole claimant wins"
  _a "box-A" "$(printf '%s' '{"comments":[{"createdAt":"2026-07-20T10:00:05Z","body":"```lease\ninstance: box-B\n```"},{"createdAt":"2026-07-20T10:00:02Z","body":"```lease\ninstance: box-A\n```"}]}' | claim_winner "$ws")" "earliest of two wins (order-independent)"
  _a "box-A" "$(printf '%s' '{"comments":[{"createdAt":"2026-07-20T10:00:02Z","body":"```lease\ninstance: box-B\n```"},{"createdAt":"2026-07-20T10:00:02Z","body":"```lease\ninstance: box-A\n```"}]}' | claim_winner "$ws")" "same-second tie -> lowest instance"
  _a "box-A" "$(printf '%s' '{"comments":[{"createdAt":"2026-01-01T00:00:00Z","body":"```lease\ninstance: box-OLD\n```"},{"createdAt":"2026-07-20T10:00:03Z","body":"```lease\ninstance: box-A\n```"}]}' | claim_winner "$ws")" "out-of-window (stale) lease ignored"
  _a "" "$(printf '%s' '{"comments":[{"createdAt":"2026-07-20T10:00:00Z","body":"just a normal comment"}]}' | claim_winner "$ws")" "no lease -> empty"

  # board_pr_links — the keyword discrimination behind Guard 1/1b (scripts/lib/board-pr.sh). Pinned
  # offline because the regex is where this silently regresses: too narrow and a live PR stops being
  # seen (#1389 handed to a second instance); too broad and an incidental mention locks a unit
  # forever. `_l` asserts LINKS, `_n` asserts DOES NOT.
  _l() { if board_pr_links "$1" "$2" "$3"; then echo "ok   - $4"; else echo "FAIL - $4: expected a link" >&2; fails=$((fails+1)); fi; }
  _n() { if board_pr_links "$1" "$2" "$3"; then echo "FAIL - $4: expected NO link" >&2; fails=$((fails+1)); else echo "ok   - $4"; fi; }

  _l "Part of #1389. Completes the namespace tier." 1389 "$BOARD_PR_LINKING_KW" "linking: 'Part of #n' (the #1408 case that caused this)"
  _l "part of epic #1419"                           1419 "$BOARD_PR_LINKING_KW" "linking: 'part of epic #n'"
  _l "Stacked on #1405"                             1405 "$BOARD_PR_LINKING_KW" "linking: 'Stacked on #n'"
  _n "Closes #1389"                                 1389 "$BOARD_PR_LINKING_KW" "linking: 'Closes #n' is NOT a linking match (Guard 1 owns it)"
  _n "behaves similar to #1389 but unrelated"       1389 "$BOARD_PR_LINKING_KW" "linking: an incidental mention must NOT lock the unit"
  _n "Part of #13890"                               1389 "$BOARD_PR_LINKING_KW" "linking: word boundary — #13890 is not #1389"
  # All NINE GitHub closing keywords. The old `(close|fix|resolve)(s|d)?` shorthand expanded to
  # fix/fixs/fixd, so "Fixes #n" — the commonest phrasing there is — silently never matched.
  for kw in close closes closed fix fixes fixed resolve resolves resolved; do
    _l "$kw #84" 84 "$BOARD_PR_CLOSING_KW" "closing: '$kw #n'"
  done
  _n "closes #842"                                  84   "$BOARD_PR_CLOSING_KW" "closing: word boundary — #842 is not #84"
  _n "Part of #1389"                                1389 "$BOARD_PR_CLOSING_KW" "closing: 'Part of #n' is NOT a closing match (the original bug)"
  _n "fixing #84"                                   84   "$BOARD_PR_CLOSING_KW" "closing: 'fixing' is not a GitHub keyword"

  # Pin the second closing-PR gate as a pure decision. The network-backed predicate is exercised
  # separately above; these cases prove that --takeover cannot be re-blocked after validation.
  if closing_pr_blocks_candidate "" ""; then
    echo "ok   - closing PR blocks an autonomous candidate"
  else
    echo "FAIL - closing PR did not block an autonomous candidate" >&2; fails=$((fails+1))
  fi
  if closing_pr_blocks_candidate "84" ""; then
    echo "ok   - closing PR blocks an ordinary named candidate"
  else
    echo "FAIL - closing PR did not block an ordinary named candidate" >&2; fails=$((fails+1))
  fi
  if closing_pr_blocks_candidate "84" "1"; then
    echo "FAIL - closing PR re-blocked a validated stalled takeover" >&2; fails=$((fails+1))
  else
    echo "ok   - validated stalled takeover passes the candidate-loop guard"
  fi

  # board_pr_is_stalled — the "is the PR holding this unit actually dead?" predicate behind
  # coordinate.sh's stalled report. Pinned offline like the rest, and the two directions matter
  # differently: calling a LIVE PR dead sends a human to take over work in flight, while calling a
  # DEAD one alive is the invisibility #1426/#1461 sat in for 8h with nothing surfacing it.
  _s() { if board_pr_is_stalled "$1" "$2" "$3" "$4"; then echo "ok   - $5"; else echo "FAIL - $5: expected STALLED" >&2; fails=$((fails+1)); fi; }
  _ns() { if board_pr_is_stalled "$1" "$2" "$3" "$4"; then echo "FAIL - $5: expected ALIVE" >&2; fails=$((fails+1)); else echo "ok   - $5"; fi; }
  _now=1000000; _ttl=14400   # 4h, the default PR_IDLE_TTL (4 x LEASE_TTL)
  _s  CONFLICTING "$_now"           "$_now" "$_ttl" "stalled: conflicting counts even when just updated"
  _s  MERGEABLE   "$((_now-20000))" "$_now" "$_ttl" "stalled: mergeable but idle past the TTL"
  _ns MERGEABLE   "$((_now-100))"   "$_now" "$_ttl" "alive: mergeable and recently updated"
  _ns MERGEABLE   "$((_now-14399))" "$_now" "$_ttl" "alive: idle just under the TTL (boundary)"
  _ns UNKNOWN     ""                "$_now" "$_ttl" "alive: missing timestamp must not accuse a live PR"
  _ns MERGEABLE   "not-a-number"    "$_now" "$_ttl" "alive: garbage timestamp must not accuse a live PR"

  # ── board_unit_is_stalled: BOTH halves, and every unknown answers NOT stalled (#4428) ─────────
  #
  # The composite is glue over two network reads, so the halves are STUBBED — the same technique
  # coordinate.sh's own self-test uses for the scope matcher (ALETHIA_SCOPE_MATCHER). What is under
  # test is the composition and its fail-closed DIRECTION, which is the only part that can be wrong
  # in a way nobody notices: `--takeover` overrides the guard that prevents the #1247 double-claim, so
  # an unknown reading as permission would hand a live instance's unit to a second one.
  # The stubs bake their value into a variable rather than reading $1: the real functions take the
  # ISSUE NUMBER as $1, so a stub that echoed $1 returned "X" and every `[ "$age" -gt ... ]` errored —
  # which made four of these pass for the wrong reason on the first run. A stub has to answer the
  # question the real function answers, not the one it is asked.
  _stub_age() { _AGE="$1"; board_lease_age_seconds() { printf '%s' "$_AGE"; }; }
  _stub_pr()  { _PRREF="$1"; stalled_pr_ref() { printf '%s' "$_PRREF"; }; }
  # These RETURN a status instead of touching `fails`, because they run inside `( … )` — a subshell's
  # variable assignment does not reach the parent, so an in-subshell counter printed FAIL and the
  # summary still said "all passed". Caught by mutating the predicate and watching the run stay green:
  # a self-test that cannot fail the run is a report, not a test.
  _us() { if board_unit_is_stalled X 3600 14400; then echo "ok   - $1"; else echo "FAIL - $1: expected STALLED" >&2; return 1; fi; }
  _nus() { if board_unit_is_stalled X 3600 14400; then echo "FAIL - $1: expected NOT stalled" >&2; return 1; else echo "ok   - $1"; fi; }

  ( _stub_age 99999; _stub_pr "#1 (CONFLICTING, idle 9h)"; _us "stalled: dead lease AND a stuck PR" ) || fails=$((fails+1))
  # Each half alone is NOT enough, and these are the two arms that matter most:
  ( _stub_age 99999; _stub_pr ""; _nus "not stalled: dead lease but the PR looks alive — someone is on it" ) || fails=$((fails+1))
  ( _stub_age 100;   _stub_pr "#1 (CONFLICTING, idle 9h)"; _nus "not stalled: stuck PR but a FRESH lease — the holder is heartbeating" ) || fails=$((fails+1))
  # And the unknowns. An unreadable lease is the one that would otherwise silently permit a takeover.
  ( _stub_age "";    _stub_pr "#1 (CONFLICTING, idle 9h)"; _nus "not stalled: lease age unreadable — an unknown is not permission" ) || fails=$((fails+1))
  ( _stub_age 3600;  _stub_pr "#1 (CONFLICTING, idle 9h)"; _nus "not stalled: lease exactly AT the TTL, not past it (boundary)" ) || fails=$((fails+1))

  # ── the dead-lane-with-no-PR arm (#8240) ─────────────────────────────────────────────────────
  # board_lease_holder_gone_in is driven with REAL processes, not a stub: the liveness test is
  # wt-lease.sh's, and stubbing it would test nothing but the glue. A dead pid is a finished child; a
  # live one is this shell, recorded with its true start time.
  local _dead _host _me_start _body
  ( : ) & _dead=$!; wait "$_dead" 2>/dev/null || true
  _host="$(wt_host)"; _me_start="$(wt_procstart "$$")"
  _lease() { printf '```lease\ninstance: x\npid: 1\nhost: %s\nholder_pid: %s\nholder_start: %s\nstamped_at: 2020-01-01T00:00:00Z\n```' "$1" "$2" "$3"; }
  _g()  { if board_lease_holder_gone_in "$1"; then echo "ok   - $2"; else echo "FAIL - $2: expected GONE" >&2; fails=$((fails+1)); fi; }
  _ng() { if board_lease_holder_gone_in "$1"; then echo "FAIL - $2: expected NOT provably gone" >&2; fails=$((fails+1)); else echo "ok   - $2"; fi; }
  _g  "$(_lease "$_host" "$_dead" "Thu Jan  1 00:00:00 1970")" "holder: a finished pid on this host is gone"
  _g  "$(_lease "$_host" "$$" "Thu Jan  1 00:00:00 1970")"     "holder: a live pid with ANOTHER start time is a recycled pid — gone"
  _ng "$(_lease "$_host" "$$" "$_me_start")"                   "holder: a live pid with its own start time is alive"
  _ng "$(_lease "some-other-box" "$_dead" "Thu Jan  1 00:00:00 1970")" "holder: another host cannot be proven gone (we cannot see its ps)"
  _ng "$(_lease "$_host" "" "")"                                "holder: no agent identity (written outside an agent) proves nothing"
  _ng '```lease
instance: x
pid: 1
stamped_at: 2020-01-01T00:00:00Z
```'                                                            "holder: a pre-#8240 lease (only claim-work's own pid) proves nothing"
  _ng "$(_lease "$_host" "abc" "Thu Jan  1 00:00:00 1970")"     "holder: a non-numeric pid proves nothing"

  # The composite's new arm. Stubbed like the halves above: what is under test is the composition.
  _stub_gone()  { _GONE="$1"; board_lease_holder_gone() { [ "$_GONE" = 1 ]; }; }
  _stub_nopr()  { _NOPR="$1"; board_unit_has_no_pr() { [ "$_NOPR" = 1 ]; }; }
  ( _stub_age 99999; _stub_pr ""; _stub_gone 1; _stub_nopr 1; _us "stalled: dead lease, dead holder, NO PR (the #8240 case)" ) || fails=$((fails+1))
  ( _stub_age 99999; _stub_pr ""; _stub_gone 0; _stub_nopr 1; _nus "not stalled: dead lease, no PR, but the holder is alive or unprovable" ) || fails=$((fails+1))
  ( _stub_age 99999; _stub_pr ""; _stub_gone 1; _stub_nopr 0; _nus "not stalled: dead holder but a live PR references the unit, or the PR list was unreachable" ) || fails=$((fails+1))
  ( _stub_age 100;   _stub_pr ""; _stub_gone 1; _stub_nopr 1; _nus "not stalled: dead holder and no PR, but the lease is FRESH" ) || fails=$((fails+1))
  ( _stub_age "";    _stub_pr ""; _stub_gone 1; _stub_nopr 1; _nus "not stalled: dead holder and no PR, but the lease age is unreadable" ) || fails=$((fails+1))

  # board_unit_has_no_pr reads the PR queries in the OTHER direction from the guards, so a gh failure
  # must answer "a PR may exist". Stub gh: once failing, once returning an empty list, once a live PR.
  ( gh() { return 1; }
    if board_unit_has_no_pr 84; then echo "FAIL - no-pr: an unreachable PR list read as 'no PR'" >&2; exit 1; fi
    echo "ok   - no-pr: an unreachable PR list answers 'a PR may exist'" ) || fails=$((fails+1))
  ( gh() { printf '[]'; }
    if board_unit_has_no_pr 84; then echo "ok   - no-pr: an empty PR list is 'no PR'"; else echo "FAIL - no-pr: an empty PR list did not read as 'no PR'" >&2; exit 1; fi ) || fails=$((fails+1))
  ( gh() { printf '[{"number":9,"state":"OPEN","title":"wip","body":"Part of #84"}]'; }
    if board_unit_has_no_pr 84; then echo "FAIL - no-pr: an open 'Part of #n' PR read as 'no PR'" >&2; exit 1; fi
    echo "ok   - no-pr: an open 'Part of #n' PR is a reference" ) || fails=$((fails+1))
  ( gh() { printf '[{"number":9,"state":"MERGED","title":"x","body":"Closes #84"}]'; }
    if board_unit_has_no_pr 84; then echo "FAIL - no-pr: a merged closing PR read as 'no PR'" >&2; exit 1; fi
    echo "ok   - no-pr: a merged closing PR is a reference" ) || fails=$((fails+1))

  # --takeover without --issue must REFUSE, not quietly do nothing: it overrides guards that exist
  # only on the named-claim path, so on its own it is a flag that looks like it worked.
  if ( "$0" --takeover >/dev/null 2>&1 ); then
    echo "FAIL - --takeover without --issue was accepted" >&2; fails=$((fails+1))
  else
    echo "ok   - --takeover without --issue is refused rather than ignored"
  fi

  # READY_JQ — the autonomous exclusion set, run offline against a fixture board. #6939 carried
  # needs:design and was handed out because only needs:human was filtered.
  local board got_ready
  board='[
    {"number":1,"title":"ready","labels":[{"name":"class:backend"},{"name":"wave:W2"}]},
    {"number":2,"title":"design","labels":[{"name":"class:backend"},{"name":"needs:design"}]},
    {"number":3,"title":"human","labels":[{"name":"class:ui"},{"name":"needs:human"}]},
    {"number":4,"title":"claimed","labels":[{"name":"class:backend"},{"name":"claimed"}]},
    {"number":5,"title":"blocked","labels":[{"name":"class:backend"},{"name":"blocked"}]},
    {"number":6,"title":"epic","labels":[{"name":"class:backend"},{"name":"epic"}]},
    {"number":7,"title":"no class","labels":[{"name":"wave:W1"}]},
    {"number":8,"title":"earlier wave","labels":[{"name":"class:ui"},{"name":"wave:W1"}]}
  ]'
  got_ready="$(printf '%s' "$board" | jq -r "$READY_JQ | map(.number) | join(\" \")")"
  _a "8 1" "$got_ready" "ready filter skips needs:design, needs:human, claimed, blocked, epic and class-less units; wave order"

  # --release is its own mode: refused with a second mode, without a number, and --reason without it.
  # Each refusal happens before any board read, so these run offline.
  if ( "$0" --release 1 --issue 2 >/dev/null 2>&1 ); then
    echo "FAIL - --release with --issue was accepted" >&2; fails=$((fails+1))
  else
    echo "ok   - --release refuses a second mode flag"
  fi
  if ( "$0" --release >/dev/null 2>&1 ); then
    echo "FAIL - --release without an issue number was accepted" >&2; fails=$((fails+1))
  else
    echo "ok   - --release without an issue number is refused"
  fi
  if ( "$0" --reason "x" >/dev/null 2>&1 ); then
    echo "FAIL - --reason without --release was accepted" >&2; fails=$((fails+1))
  else
    echo "ok   - --reason without --release is refused rather than ignored"
  fi
  if ( "$0" --release abc >/dev/null 2>&1 ); then
    echo "FAIL - --release with a non-number was accepted" >&2; fails=$((fails+1))
  else
    echo "ok   - --release with a non-number is refused"
  fi

  if [ "$fails" -eq 0 ]; then echo "self-test: all passed"; exit 0; fi
  echo "self-test: $fails check(s) FAILED" >&2; exit 1
}

if [ -n "$SELFTEST" ]; then run_self_test; fi

# --takeover overrides guards that only exist on the --issue path, so on its own it would silently do
# nothing — the shape of flag that gets typed once, appears to work, and is then trusted.
if [ -n "$TAKEOVER" ] && [ -z "$ONLY_ISSUE" ]; then
  echo "✗ --takeover has no meaning without --issue <n>: it overrides the two guards on the NAMED-claim" >&2
  echo "  path, and the autonomous loop skips a claimed or PR-held unit by design." >&2
  exit 2
fi

# --release is a mode of its own; --reason only annotates it. Both refusals come before any board read.
if [ -n "$REASON" ] && [ -z "$RELEASE" ]; then
  echo "✗ --reason only annotates --release <n>." >&2; exit 2
fi
if [ -n "$RELEASE" ]; then
  if [ -n "$ONLY_ISSUE$HEARTBEAT$TAKEOVER" ]; then
    echo "✗ --release <n> is a mode of its own; drop --issue/--heartbeat/--takeover." >&2; exit 2
  fi
  case "$RELEASE" in ''|*[!0-9]*) echo "✗ --release needs an issue number, got '$RELEASE'." >&2; exit 2 ;; esac
fi

# --- release: give a claim back unfinished, then exit ---
# COORDINATION.md's reclaim, done by the holder instead of waiting out the lease TTL: the `claimed`
# label and the assignee come off, and a `released:` comment says who gave it back and why. It is
# NOT a cede (a cede leaves the shared label in place for the winner) and it does not touch the
# worktree lease (`pnpm wt:release`). An open PR still referencing the unit keeps every instance off
# it (Guard 1 / 1b), so releasing past one warns: close or hand over that PR too.
if [ -n "$RELEASE" ]; then
  rel_meta="$(gh issue view "$RELEASE" --json state,labels 2>/dev/null)" || {
    echo "✗ #$RELEASE not found." >&2; exit 1; }
  if [ -z "$(echo "$rel_meta" | jq -r '[.labels[].name]|index("claimed")//empty')" ]; then
    echo "✗ #$RELEASE is not claimed — nothing to release." >&2; exit 1
  fi
  if has_closing_pr "$RELEASE" || has_active_pr "$RELEASE"; then
    echo "⚠ #$RELEASE still has a PR referencing it — releasing the claim does not make it pickable while" >&2
    echo "  that PR is open (Guard 1 / 1b skip it). Close it, or say in it who takes it over." >&2
  fi
  gh issue edit "$RELEASE" --remove-label claimed --remove-assignee @me >/dev/null
  rel_body="released: $INSTANCE gave #$RELEASE back unfinished; the claimed label and assignee are off and the unit is back on the board."
  [ -n "$REASON" ] && rel_body="$rel_body Reason: $REASON"
  gh issue comment "$RELEASE" --body "$rel_body" >/dev/null
  echo "↩ released #$RELEASE ($INSTANCE)"
  exit 0
fi

# --- heartbeat: re-stamp the lease on an issue this instance holds, then exit ---
# Ownership is CHECKED, not assumed: an unchecked heartbeat lets any instance keep any issue's
# lease warm, which defeats coordinate.sh's reclaim of work its actual holder has abandoned.
# `assignees` is the check available — every instance authenticates as the same GitHub user, so
# this catches the honest mistake (heartbeating the wrong number) rather than an impostor.
if [ -n "$HEARTBEAT" ]; then
  hb_claimed="$(gh issue view "$HEARTBEAT" --json labels --jq '[.labels[].name]|index("claimed")//empty' 2>/dev/null || echo "")"
  if [ -z "$hb_claimed" ]; then
    echo "✗ #$HEARTBEAT is not claimed — nothing to heartbeat." >&2
    echo "  Claim it first: scripts/claim-work.sh --issue $HEARTBEAT" >&2
    exit 1
  fi
  gh issue comment "$HEARTBEAT" --body "$(lease_body "heartbeat")" >/dev/null
  echo "♥ heartbeat on #$HEARTBEAT ($INSTANCE)"
  exit 0
fi

LOCK=/tmp/alethia-claim.lock
acquire_lock() {
  if ! mkdir "$LOCK" 2>/dev/null; then
    holder="$(cat "$LOCK/pid" 2>/dev/null || echo "")"
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
      echo "⏳ Another instance is claiming (pid $holder). Retrying in 3s…" >&2
      sleep 3; acquire_lock; return
    fi
    echo "↻ Reclaiming stale claim-lock (holder '${holder:-?}' gone)." >&2
    rm -rf "$LOCK"; mkdir "$LOCK"
  fi
  echo $$ > "$LOCK/pid"
}
acquire_lock
trap 'rm -rf "$LOCK"' EXIT

class_filter=()
case "$CLASS" in
  backend) class_filter=(--label "class:backend") ;;
  ui)      class_filter=(--label "class:ui") ;;
  any)     class_filter=() ;;
  *) echo "unknown --class $CLASS (backend|ui|any)" >&2; exit 2 ;;
esac

# Is a migration-mutex unit already held? (never two db:generate at once)
mig_held="$(gh issue list --state open --label claimed --label "mutex:migration" --json number --jq 'length')"

# READY_JQ (defined above, next to claim_winner, so --self-test can run it offline) is the filter.
ready="$(gh issue list --state open "${class_filter[@]}" --limit 200 --json number,title,labels --jq "$READY_JQ")"

# --issue <n>: claim exactly this unit, through the same lock + lease + verify. The autonomous
# exclusions (needs:human, class) don't apply — a human named it — but the guards that prevent a
# DOUBLE claim very much do: it must still be open, unclaimed, and free of a closing PR.
if [ -n "$ONLY_ISSUE" ]; then
  meta="$(gh issue view "$ONLY_ISSUE" --json number,title,state,labels 2>/dev/null)" || {
    echo "✗ #$ONLY_ISSUE not found." >&2; exit 1; }
  [ "$(echo "$meta" | jq -r .state)" = "OPEN" ] || { echo "✗ #$ONLY_ISSUE is not open." >&2; exit 1; }
  # --takeover is resolved ONCE, before either guard, because both refuse a stalled unit and the
  # answer must be the same for both. The predicate is a network read, so it is not run at all unless
  # the flag was passed.
  STALLED=""
  if [ -n "$TAKEOVER" ]; then
    if board_unit_is_stalled "$ONLY_ISSUE" "${ALETHIA_LEASE_TTL:-3600}" \
        "${ALETHIA_PR_IDLE_TTL:-$(( ${ALETHIA_LEASE_TTL:-3600} * 4 ))}"; then
      STALLED=1
      stuck_ref="$(stalled_pr_ref "$ONLY_ISSUE" "${ALETHIA_PR_IDLE_TTL:-$(( ${ALETHIA_LEASE_TTL:-3600} * 4 ))}")"
      if [ -n "$stuck_ref" ]; then
        echo "⚠ --takeover: #$ONLY_ISSUE IS stalled — lease dead ($(board_lease_age_seconds "$ONLY_ISSUE")s) and its PR $stuck_ref is stuck." >&2
      else
        echo "⚠ --takeover: #$ONLY_ISSUE IS stalled — lease dead ($(board_lease_age_seconds "$ONLY_ISSUE")s), its holder process is gone, and no PR references it." >&2
      fi
      echo "  Overriding the claimed/closing-PR guards. The WORKTREE is leased separately and this does" >&2
      echo "  not touch it: if the previous holder's tree is still leased, \`pnpm wt:steal <name>\`." >&2
      echo "  Then rebase or close that PR — a stale claim with a live PR in front of it is still stuck." >&2
    else
      echo "✗ --takeover refused: #$ONLY_ISSUE is not stalled." >&2
      echo "  Stalled means the lease older than ALETHIA_LEASE_TTL, AND either a PR holding the unit" >&2
      echo "  CONFLICTING or idle past ALETHIA_PR_IDLE_TTL, or no PR at all and the lease's holder" >&2
      echo "  process provably gone (needs a lease carrying holder_pid/holder_start/host on this host)." >&2
      echo "  An unreadable lease or an unreachable PR list answers 'not stalled' on purpose — this" >&2
      echo "  flag overrides the guard that prevents" >&2
      echo "  the #1247 double-claim, so it may not act on a maybe." >&2
      echo "  See what the board thinks:  scripts/coordinate.sh --report" >&2
      exit 1
    fi
  fi
  if [ "$(echo "$meta" | jq -r '[.labels[].name]|index("claimed")//empty')" != "" ] && [ -z "$STALLED" ]; then
    echo "✗ #$ONLY_ISSUE is already claimed. See who holds it:  gh issue view $ONLY_ISSUE --comments" >&2
    echo "  If the report calls it ⚠ stalled, take it over with:  scripts/claim-work.sh --issue $ONLY_ISSUE --takeover" >&2
    exit 1
  fi
  if has_closing_pr "$ONLY_ISSUE" && [ -z "$STALLED" ]; then
    echo "✗ #$ONLY_ISSUE already has an open/merged PR closing it — someone is on it." >&2
    echo "  If the report calls it ⚠ stalled, take it over with:  scripts/claim-work.sh --issue $ONLY_ISSUE --takeover" >&2
    exit 1
  fi
  # An open "Part of #n" PR WARNS here rather than blocking: a human naming a unit may deliberately
  # be taking over an abandoned draft, and that override is the whole point of --issue. The
  # autonomous loop treats the same signal as a hard skip (Guard 1b).
  if has_active_pr "$ONLY_ISSUE"; then
    echo "⚠ #$ONLY_ISSUE has an open PR $(active_pr_ref "$ONLY_ISSUE") already building it — claiming anyway (--issue is an explicit override)." >&2
    echo "  If that PR is alive, you are about to duplicate it. Check first:  gh pr view $(active_pr_ref "$ONLY_ISSUE" | tr -d '#' | cut -d' ' -f1)" >&2
  fi
  ready="$(echo "$meta" | jq -c '[{number, title, labels}]')"
fi

# Pick + claim + verify, folded into ONE loop so a unit skipped by a guard (mutex / existing PR) or
# CEDED by the cross-box verify falls through to the next ready unit instead of exiting.
pick=""; title=""; slug=""; branch=""
count="$(echo "$ready" | jq 'length')"; i=0
while [ "$i" -lt "$count" ]; do
  cand="$(echo "$ready" | jq -r ".[$i].number")"
  has_mig="$(echo "$ready" | jq -r ".[$i].labels|map(.name)|if index(\"mutex:migration\") then 1 else 0 end")"
  i=$((i+1))   # advance BEFORE any `continue` so we always move on to the next candidate

  if [ "$has_mig" = "1" ] && [ "$mig_held" != "0" ]; then continue; fi

  # Guard 1 — skip a unit that already has an open/merged PR closing it.
  if has_closing_pr "$cand" && closing_pr_blocks_candidate "$ONLY_ISSUE" "$STALLED"; then
    echo "↷ skip #$cand — a PR already closes it (in flight or merged-but-stale-open)." >&2
    continue
  fi

  # Guard 1b — skip a unit an OPEN PR is BUILDING without claiming to close it. A PR that delivers
  # one tier of a multi-tier unit says "Part of #n" (correctly — it does not close it), which
  # Guard 1 cannot see. On 2026-07-27 that handed #1389 to a second instance while #1408 was
  # actively building its last tier.
  # `-z "$ONLY_ISSUE"`: this guard is for the AUTONOMOUS pick only. --issue already warned above and
  # is an explicit human override, so re-blocking it here would make that override a no-op (it did,
  # until this line existed). A CLOSING PR still hard-blocks both paths — that one exits before the
  # loop.
  if [ -z "$ONLY_ISSUE" ] && has_active_pr "$cand"; then
    echo "↷ skip #$cand — open PR $(active_pr_ref "$cand") is already building this (\"Part of #$cand\")." >&2
    continue
  fi

  title="$(gh issue view "$cand" --json title --jq .title)"
  slug="$(printf '%s' "$title" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//' | cut -c1-40)"
  branch="feat/$slug"

  start_epoch="$(date +%s)"
  gh issue edit "$cand" --add-assignee @me --add-label claimed >/dev/null
  gh issue comment "$cand" --body "$(lease_body "$branch")" >/dev/null

  # Guard 2 — cross-box claim-and-verify: after a brief settle, the EARLIEST lease wins. If someone
  # claimed before me, CEDE. Note: the `claimed` label + assignee are SHARED (all instances are the
  # same GitHub user), so a ceder must NOT remove them — that would un-claim the winner. Just record
  # the cede and re-pick; the leftover lease is harmless (never the earliest, so never wins a round).
  if [ "${VERIFY_DELAY}" -gt 0 ]; then
    sleep "$VERIFY_DELAY"
    winner="$(gh issue view "$cand" --json comments | claim_winner "$((start_epoch - WINDOW))")"
    if [ -n "$winner" ] && [ "$winner" != "$INSTANCE" ]; then
      gh issue comment "$cand" --body "ceded: $INSTANCE yields #$cand to $winner (concurrent cross-box claim; earliest lease wins). Left the shared claimed label/assignee in place — the winner holds them." >/dev/null 2>&1 || true
      echo "⚠ #$cand was concurrently claimed by $winner — ceding, re-picking…" >&2
      continue
    fi
  fi

  pick="$cand"; break
done

if [ -z "$pick" ]; then
  echo "No ready $CLASS unit to claim (all done / claimed / blocked / already-PR'd, or migration mutex held)." >&2
  exit 3
fi

echo "✓ Claimed #$pick — $title"
echo "  instance: $INSTANCE   branch: $branch"

# ── does this unit's own body assert a protection it does not carry? ─────────────────────────────
#
# THE MOMENT THIS EXISTS FOR. The ready filter above reads LABELS and not one word of the body, so
# #4112 — whose first sentence is "NOT AGENT-BUILDABLE … `needs:human` keeps this out of
# claim-work.sh's autonomous picking", over labels that did not include `needs:human` — sat at the
# TOP of `--class backend`'s queue. The protection its author believed in was never installed.
#
# IT WARNS, IT DOES NOT SKIP, and that is deliberate. Only a human can say which side of a
# prose-vs-label disagreement is right; auto-skipping would let one stray backticked mention make a
# real unit permanently unpickable, turning a fail-OPEN into a silent fail-CLOSED. The claim stands
# and the builder is told to settle it before building.
#
# The predicate is board_asserted_protection in scripts/lib/board-pr.sh — the same function
# coordinate.sh reports the whole board with, so the two cannot drift into different answers.
# Best-effort: a unit whose body we could not fetch or parse warns about that and nothing else.
if pick_json="$(gh issue view "$pick" --json number,title,labels,body 2>/dev/null)"; then
  pick_rows="$(printf '[%s]' "$pick_json" | board_asserted_protection)" || pick_rows="__UNCHECKED__"
  if [ "$pick_rows" = "__UNCHECKED__" ]; then
    echo "  ⚠ could not check whether this unit's body asserts a protection it lacks (jq missing or unparseable body)." >&2
  elif [ -n "$pick_rows" ]; then
    echo >&2
    echo "  ⚠⚠ THIS UNIT'S BODY ASSERTS A PROTECTION IT DOES NOT CARRY." >&2
    while IFS=$'\t' read -r _n _asserted _claimed _labels; do
      [ -n "$_n" ] || continue
      echo "     #$_n says \"$_asserted\", which claims the \`$_claimed\` label. Its labels: [$_labels]." >&2
    done <<<"$pick_rows"
    echo "     The filter that picked it reads labels, never prose, so the sentence protecting it did" >&2
    echo "     NOTHING. Its author may have meant this to be off-limits to an autonomous builder (#4112)." >&2
    echo "     SETTLE THIS BEFORE BUILDING — ask the maintainer. If the body is right, installing the" >&2
    echo "     label is what makes the assertion true; then give the claim back:" >&2
    echo "       gh issue edit $pick --add-label needs:human" >&2
    echo "       scripts/claim-work.sh --release $pick --reason \"its body asserts needs:human\"" >&2
    echo >&2
  fi
fi
echo
echo "Next:"
echo "  pnpm wt $slug && cd ../wt-$slug"
echo "  # build ONLY within the issue's scope: globs; never git add -A"
echo "  # open a PR into dev with 'Closes #$pick'"
echo "  # backend → open a NON-DRAFT PR into dev (Closes #$pick); Mergify auto-queues + squash-merges on green — do NOT run gh pr merge | ui → data-model-grounded design spec, human gates"
echo "  scripts/claim-work.sh --heartbeat $pick   # periodically, to keep your lease alive"
echo "  scripts/complete-work.sh $pick            # when merged"
