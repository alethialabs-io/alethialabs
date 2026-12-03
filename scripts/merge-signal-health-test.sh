#!/usr/bin/env bash
# shellcheck shell=bash
#
# Offline test for scripts/merge-signal-health.sh (#2759). The EXIT CODE is the test; the text is a
# report.
#
# A fake `gh` on PATH serves fixture JSON for the three calls the script makes: the REST run listing
# of ci.yml pull_request runs (paged), each run's job list, and `gh run list` for the release gate
# (always empty here — that section is not under test). No network, no token. A `<key>.seq` file
# scripts transient and terminal failures for the retry scenarios (#8543); a fake `sleep` records
# the backoff instead of waiting it.
#
# It then MUTATES the script nine times — each mutation undoes one property the scenarios claim to
# pin — and requires the suite to FAIL on every mutant. A mutation whose anchor no longer matches is
# itself a failure: a mutant identical to the original would "survive" for the wrong reason.
#
#   bash scripts/merge-signal-health-test.sh

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SUBJECT="$ROOT/scripts/merge-signal-health.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ── the fake gh ──────────────────────────────────────────────────────────────────────────────────
mkdir -p "$TMP/bin"
cat >"$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG"
# Answers one `gh api --include` call: an HTTP status line, headers, a blank line, the body. A non-2xx
# exits 1 the way gh does. $1 status, $2 body, $3 optional Retry-After.
respond() {
  printf 'HTTP/2.0 %s X\n' "$1"
  printf 'Content-Type: application/json\r\n'
  [ -n "${3:-}" ] && printf 'Retry-After: %s\r\n' "$3"
  printf '\r\n%s\n' "$2"
  case "$1" in 2*) exit 0 ;; *) echo "gh: X (HTTP $1)" >&2; exit 1 ;; esac
}
# A scripted failure sequence: $FIXTURE/<key>.seq holds one line per call (`502`, `403 <retry-after>`,
# `ECONNRESET`, `404`); call N reads line N, and a call past the end (or a `200` line) is answered from
# the fixture as normal. The per-key call count lives next to it.
scripted() {
  local key="$1" n line
  [ -f "$FIXTURE/$key.seq" ] || return 0
  n=$(( $(cat "$FIXTURE/$key.count" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FIXTURE/$key.count"
  line="$(sed -n "${n}p" "$FIXTURE/$key.seq")"
  case "$line" in
    ""|200) return 0 ;;
    ECONNRESET) echo 'Get "https://api.github.com/x": read tcp 10.0.0.1:1->140.82.1.1:443: read: connection reset by peer' >&2; exit 1 ;;
    *) set -- $line; respond "$1" '{"message":"scripted"}' "${2:-}" ;;
  esac
}
case "$1" in
  run) echo '[]' ;;
  issue) exit 0 ;;
  api)
    [ "$2" = "--include" ] || { echo "fake gh: api read without --include: $*" >&2; exit 2; }
    url="$3"
    case "$url" in
      *actions/workflows/ci.yml/runs*)
        page="${url##*page=}"
        scripted "page-$page"
        if [ -f "$FIXTURE/listing-error" ]; then respond 200 "$(cat "$FIXTURE/listing-error")"; fi
        if [ -f "$FIXTURE/page-$page.json" ]; then respond 200 "$(cat "$FIXTURE/page-$page.json")"; else respond 200 '{"total_count":0,"workflow_runs":[]}'; fi ;;
      *actions/runs/*/jobs*)
        id="${url#*actions/runs/}"; id="${id%%/*}"
        scripted "jobs-$id"
        if [ -f "$FIXTURE/jobs-$id.json" ]; then respond 200 "$(cat "$FIXTURE/jobs-$id.json")"; else respond 404 '{"message":"Not Found"}'; fi ;;
      *) echo "fake gh: unexpected api $url" >&2; exit 2 ;;
    esac ;;
  *) echo "fake gh: unexpected $*" >&2; exit 2 ;;
esac
FAKE
chmod +x "$TMP/bin/gh"
# The backoff must not actually wait in a test: a fake `sleep` records the delay it was asked for.
cat >"$TMP/bin/sleep" <<'FAKE'
#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >>"$FAKE_LOG"
FAKE
chmod +x "$TMP/bin/sleep"

T1="Provisioning E2E (T1 · real runner → kind)"
HERO="E2E (browser · Playwright hero path)"
ELENCH="E2E (browser · Elench AI journeys · scripted model)"

# ISO-8601 UTC timestamp `$1` hours ago (BSD and GNU date).
ago_h() { date -u -v-"$1"H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "$1 hours ago" +%Y-%m-%dT%H:%M:%SZ; }

REPO="alethialabs-io/alethialabs"

# Appends one run to the fixture's run table: id, hours-ago, head branch, status, and optionally the
# head repository (default: this repo; `null` = a deleted fork, which the API reports as null).
add_run() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$(ago_h "$2")" "$3" "$4" "${5:-$REPO}" >>"$FIXTURE/runs.tsv"; }

# Writes a run's job list. Each of T1/HERO/ELENCH gets a conclusion, or `absent` to omit the job.
add_jobs() {
  local id="$1" t1="$2" hero="$3" elench="$4"
  jq -n --arg t1n "$T1" --arg t1 "$t1" --arg hn "$HERO" --arg h "$hero" --arg en "$ELENCH" --arg e "$elench" '
    {total_count: 0, jobs: ([{name: "Detect PR surface changes", conclusion: "success"}]
      + ([[$t1n, $t1], [$hn, $h], [$en, $e]] | map(select(.[1] != "absent") | {name: .[0], conclusion: .[1]})))}' \
    >"$FIXTURE/jobs-$id.json"
}

# Splits runs.tsv (newest first) into REST pages of $PER_PAGE, the shape the script pages through.
paginate() {
  local per="$1"
  jq -R -s --argjson per "$per" --arg repo "$REPO" '
    split("\n") | map(select(length > 0) | split("\t")
      | {id: (.[0] | tonumber), created_at: .[1], head_branch: .[2], status: .[3], event: "pull_request",
         head_repository: (if .[4] == "null" then null else {full_name: .[4]} end),
         repository: {full_name: $repo}})
    | sort_by(.created_at) | reverse
    | [range(0; length; $per) as $i | .[$i:$i + $per]]' "$FIXTURE/runs.tsv" |
    jq -c '.[]' | {
      p=1
      while IFS= read -r chunk; do
        printf '{"total_count":0,"workflow_runs":%s}' "$chunk" >"$FIXTURE/page-$p.json"
        p=$((p + 1))
      done
    }
}

# Runs the subject copy at $1 against the current fixture. Sets OUT and CODE.
invoke() {
  local subject="$1"; shift
  : >"$FAKE_LOG"
  OUT="$(env "$@" PATH="$TMP/bin:$PATH" FIXTURE="$FIXTURE" FAKE_LOG="$FAKE_LOG" bash "$subject" 2>&1)"
  CODE=$?
}

# Starts an empty fixture directory for one scenario.
fresh() { FIXTURE="$TMP/fx-$1"; rm -rf "$FIXTURE"; mkdir -p "$FIXTURE"; : >"$FIXTURE/runs.tsv"; FAKE_LOG="$FIXTURE/gh.log"; }

# Runs every scenario against the script at $1. Prints ok/FAIL lines; returns the failure count.
suite() {
  local subject="$1" fails=0 i
  ok() { [ -n "${QUIET:-}" ] || echo "ok   - $1"; }
  bad() { [ -n "${QUIET:-}" ] || echo "FAIL - $1" >&2; fails=$((fails + 1)); }
  has() { printf '%s' "$OUT" | grep -qF -- "$1"; }

  # A — healthy queue source, paged over 4 pages of 10, with feature-PR runs and in-progress queue
  # builds mixed in that would each pull T1 below the bar if they were counted.
  fresh healthy
  for i in $(seq 1 25); do
    add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed
    if [ "$i" -le 20 ]; then add_jobs "$((1000 + i))" success success skipped; else add_jobs "$((1000 + i))" success skipped skipped; fi
  done
  for i in $(seq 1 10); do add_run "$((2000 + i))" "$i" "feat/thing-$i" completed; add_jobs "$((2000 + i))" failure failure failure; done
  for i in 1 2; do add_run "$((3000 + i))" 0 "mergify/merge-queue/live$i" in_progress; add_jobs "$((3000 + i))" failure failure skipped; done
  paginate 10
  invoke "$subject" PER_PAGE=10
  [ "$CODE" -eq 0 ] && ok "A: healthy source exits 0" || bad "A: healthy source exited $CODE"
  has "$T1" && has "100%  (25/25 graded, 0 skipped)  → PROMOTE" && ok "A: T1 graded over exactly the 25 completed queue builds" \
    || bad "A: T1 was not graded 25/25 — feature-PR or in-progress runs leaked into the sample"
  has "100%  (20/20 graded, 5 skipped)  → PROMOTE" && ok "A: path-gated hero graded only where it ran" || bad "A: hero tally wrong"
  has "no graded runs — path-gated" && ok "A: a never-run path-gated signal is OBSERVE, not an error" || bad "A: path-gated elench not reported as path-gated"
  if has "var.required_status_checks" && has "merge_conditions" && has "merge_protections" && has "ALWAYS-REPORT RULE"; then
    ok "A: promotion advice names all three places and the always-report rule"
  else bad "A: promotion advice is missing a place or the always-report rule"; fi
  grep -q 'actions/runs/20' "$FAKE_LOG" && bad "A: fetched jobs of a feature-PR run" || ok "A: never fetched a feature-PR run's jobs"
  [ "$(grep -c 'workflows/ci.yml/runs' "$FAKE_LOG")" -eq 4 ] && ok "A: paged the listing (4 pages)" || bad "A: did not page through all 4 listing pages"

  # B — T1 is scheduled on none of the queue builds: UNREACHABLE, exit 1.
  fresh t1-dead
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" skipped success skipped; done
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && ok "B: a queue-class signal skipped everywhere exits 1" || bad "B: exited $CODE, want 1"
  has "skipped on all 25 queue builds" && has "UNREACHABLE" && ok "B: the T1 line says UNREACHABLE" || bad "B: no UNREACHABLE verdict for T1"

  # C — a signal that appears in no build's job list (renamed/removed): UNREACHABLE, exit 1.
  fresh absent
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success absent; done
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && ok "C: a signal absent from every job list exits 1" || bad "C: exited $CODE, want 1"
  has "in none of 25 queue builds' job lists" && ok "C: the absent signal is named UNREACHABLE" || bad "C: absent signal not reported"

  # D — the queue builds exist but are all older than MAX_AGE_DAYS: refuse, exit 1.
  fresh stale
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$((480 + i))" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  paginate 100
  invoke "$subject" MAX_AGE_DAYS=14
  [ "$CODE" -eq 1 ] && ok "D: a stale source exits 1" || bad "D: stale source exited $CODE"
  has "No COMPLETED queue build is newer than 14 days" && ok "D: the refusal names staleness" || bad "D: stale refusal text missing"
  has "PROMOTE:" && bad "D: printed a PROMOTE from stale builds" || ok "D: no PROMOTE from stale builds"

  # E — no queue builds at all, only feature-PR runs: refuse, exit 1.
  fresh empty
  for i in $(seq 1 25); do add_run "$((2000 + i))" "$i" "feat/x$i" completed; add_jobs "$((2000 + i))" success success success; done
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && ok "E: an empty queue source exits 1" || bad "E: empty source exited $CODE"
  has "No ci.yml pull_request runs on mergify/merge-queue/*" && ok "E: the refusal names the missing source" || bad "E: empty refusal text missing"

  # F — a real pass-rate below the bar: OBSERVE, and nothing to promote.
  fresh below-bar
  for i in $(seq 1 20); do
    add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed
    if [ "$i" -le 2 ]; then add_jobs "$((1000 + i))" failure skipped skipped; else add_jobs "$((1000 + i))" success skipped skipped; fi
  done
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 0 ] && ok "F: below the bar exits 0" || bad "F: exited $CODE"
  has "90%  (18/20 graded, 0 skipped)  → OBSERVE" && ok "F: 18/20 grades OBSERVE" || bad "F: 18/20 not graded OBSERVE"
  has "No signal has met the bar yet" && ok "F: says nothing met the bar" || bad "F: printed a promotion"

  # G — the listing returns an error body, not a run listing: refuse rather than read it as zero.
  fresh unreadable
  echo '{"message":"Bad credentials"}' >"$FIXTURE/listing-error"
  invoke "$subject"
  [ "$CODE" -eq 1 ] && has "did not return a workflow_runs array" && ok "G: an error body is a refusal" || bad "G: error body not refused (exit $CODE)"

  # H — one sampled build's job list cannot be read: refuse a partial sample.
  fresh partial
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  rm "$FIXTURE/jobs-1007.json"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && has "refusing to grade a partial sample" && ok "H: an unreadable job list is a refusal" || bad "H: partial sample not refused (exit $CODE)"

  # I — fork PRs named like queue branches (#5029 review): a fork chooses its branch name and its own
  # ci.yml, so its all-green T1 must not be counted. 20 real queue builds grade 18/20; the 10 fork
  # runs (and one whose fork was deleted, head_repository null) would lift that to a PROMOTE.
  fresh fork
  for i in $(seq 1 20); do
    add_run "$((1000 + i))" "$((i + 2))" "mergify/merge-queue/q$i" completed
    if [ "$i" -le 2 ]; then add_jobs "$((1000 + i))" failure skipped skipped; else add_jobs "$((1000 + i))" success skipped skipped; fi
  done
  for i in $(seq 1 10); do add_run "$((4000 + i))" 1 "mergify/merge-queue/f$i" completed "mallory/alethialabs"; add_jobs "$((4000 + i))" success skipped skipped; done
  add_run 4099 1 "mergify/merge-queue/gone" completed null; add_jobs 4099 success skipped skipped
  paginate 100
  invoke "$subject"
  has "90%  (18/20 graded, 0 skipped)  → OBSERVE" && ok "I: fork runs on a queue-named branch are not graded" \
    || bad "I: T1 not graded 18/20 — a fork run was counted as a queue build"
  grep -q 'actions/runs/40' "$FAKE_LOG" && bad "I: fetched a fork run's jobs" || ok "I: never fetched a fork run's jobs"

  # J — one transient 502 on a job list, then success (#8543: the 11-23 and 11-30 failures): retried
  # after the first backoff step, and the report grades the full sample.
  fresh retry-once
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf '502\n' >"$FIXTURE/jobs-1007.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 0 ] && ok "J: a 502 then 200 on a job list exits 0" || bad "J: 502-then-200 exited $CODE, want 0"
  [ "$(grep -c 'actions/runs/1007/' "$FAKE_LOG")" -eq 2 ] && ok "J: the job list was read twice" || bad "J: job list not retried exactly once"
  grep -qx 'sleep 2' "$FAKE_LOG" && ok "J: backed off 2s before the retry" || bad "J: no 2s backoff before the retry"
  has "100%  (25/25 graded, 0 skipped)" && ok "J: graded the full sample after the retry" || bad "J: sample not fully graded after the retry"

  # K — a job list that stays 502: three attempts, then the partial-sample refusal, naming the URL.
  fresh retry-exhausted
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf '502\n502\n502\n502\n' >"$FIXTURE/jobs-1007.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && has "refusing to grade a partial sample" && ok "K: a persistent 502 still refuses" || bad "K: persistent 502 not refused (exit $CODE)"
  [ "$(grep -c 'actions/runs/1007/' "$FAKE_LOG")" -eq 3 ] && ok "K: exactly 3 attempts" || bad "K: not exactly 3 attempts on a persistent 502"
  has "actions/runs/1007/jobs" && has "HTTP 502 after 3 attempt(s)" && ok "K: the failure names the URL and the status" || bad "K: failure does not name URL + status"
  grep -qx 'sleep 5' "$FAKE_LOG" && ok "K: second backoff step was 5s" || bad "K: no 5s second backoff"

  # L — a 404 is terminal: one attempt, no backoff, refusal.
  fresh terminal-404
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf '404\n200\n' >"$FIXTURE/jobs-1007.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && has "refusing to grade a partial sample" && ok "L: a 404 refuses" || bad "L: 404 not refused (exit $CODE)"
  [ "$(grep -c 'actions/runs/1007/' "$FAKE_LOG")" -eq 1 ] && ok "L: a 404 is not retried" || bad "L: a 404 was retried"
  grep -q '^sleep' "$FAKE_LOG" && bad "L: slept on a terminal status" || ok "L: no backoff on a terminal status"

  # M — the secondary rate limit: a 403 with Retry-After is retried after exactly the wait it asked for.
  fresh secondary-limit
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf '403 7\n' >"$FIXTURE/jobs-1007.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 0 ] && ok "M: a secondary-rate-limit 403 then 200 exits 0" || bad "M: secondary limit exited $CODE, want 0"
  grep -qx 'sleep 7' "$FAKE_LOG" && ok "M: honoured Retry-After: 7" || bad "M: did not wait the Retry-After"

  # N — a network reset (no HTTP response) then success; and the paged run LISTING retries too.
  fresh network
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf 'ECONNRESET\n' >"$FIXTURE/jobs-1007.seq"
  printf '503\n' >"$FIXTURE/page-1.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 0 ] && ok "N: a connection reset and a listing 503 are both ridden out" || bad "N: network/listing retry exited $CODE, want 0"
  [ "$(grep -c 'workflows/ci.yml/runs' "$FAKE_LOG")" -eq 2 ] && ok "N: the listing page was retried" || bad "N: listing page not retried"

  # O — a plain 403 (no Retry-After, not the secondary limit) is terminal, like any other 4xx.
  fresh plain-403
  for i in $(seq 1 25); do add_run "$((1000 + i))" "$i" "mergify/merge-queue/q$i" completed; add_jobs "$((1000 + i))" success success success; done
  printf '403\n200\n' >"$FIXTURE/jobs-1007.seq"
  paginate 100
  invoke "$subject"
  [ "$CODE" -eq 1 ] && [ "$(grep -c 'actions/runs/1007/' "$FAKE_LOG")" -eq 1 ] && ok "O: a plain 403 refuses without a retry" \
    || bad "O: plain 403 was retried or not refused (exit $CODE)"

  return "$fails"
}

# Copies the subject into a scratch repo layout (it cd's to its parent and reads release-gate.yml).
stage() {
  local dir="$TMP/stage-$1"
  mkdir -p "$dir/scripts" "$dir/.github/workflows"
  cp "$SUBJECT" "$dir/scripts/merge-signal-health.sh"
  cp "$ROOT/.github/workflows/release-gate.yml" "$dir/.github/workflows/release-gate.yml"
  printf '%s' "$dir/scripts/merge-signal-health.sh"
}

total_fails=0
echo "── the real script"
real="$(stage real)"
suite "$real"
total_fails=$?

# ── mutations: each must make the suite fail ──────────────────────────────────────────────────────
MUTANTS=(
  'drops the queue-branch filter|startswith($p)|true'
  'drops the age bound on the sample|select(.created_at >= $c and .status == "completed")] | sort_by|select(.status == "completed")] | sort_by'
  'counts in-progress builds|select(.created_at >= $c and .status == "completed")] | sort_by|select(.created_at >= $c)] | sort_by'
  'drops the queue-class UNREACHABLE|elif [ "$total" -eq 0 ] && [ "$class" = "queue" ]; then|elif false; then'
  'makes UNREACHABLE exit 0|if [ "$unreachable" -ne 0 ]; then|if false; then'
  'drops the head-repository check|and (.head_repository.full_name // "") == (.repository.full_name // "-")|and true'
  'never retries|GH_READ_BACKOFF=(2 5) |GH_READ_BACKOFF=() '
  'retries every status, 4xx included|if [ -z "$reason" ] || [ "$attempt" -ge "$max" ]; then|if [ "$attempt" -ge "$max" ]; then'
  'ignores Retry-After|[ -n "$delay" ] || delay=|delay='
)
echo "── mutations (each must be KILLED)"
n=0
for m in "${MUTANTS[@]}"; do
  n=$((n + 1))
  label="${m%%|*}"; rest="${m#*|}"; from="${rest%%|*}"; to="${rest#*|}"
  mutant="$(stage "m$n")"
  FROM="$from" TO="$to" python3 - "$mutant" <<'PY'
import os, sys
p = sys.argv[1]
s = open(p).read()
f, t = os.environ["FROM"], os.environ["TO"]
if f not in s:
    sys.exit(3)
open(p, "w").write(s.replace(f, t))
PY
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL - mutant $n ($label): anchor not found in the script — the mutation did not apply" >&2
    total_fails=$((total_fails + 1)); continue
  fi
  if ! QUIET=1 suite "$mutant"; then echo "ok   - mutant $n killed: $label"; else
    echo "FAIL - mutant $n SURVIVED: $label" >&2; total_fails=$((total_fails + 1)); fi
done

if [ "$total_fails" -ne 0 ]; then
  echo "merge-signal-health-test: $total_fails failure(s)" >&2
  exit 1
fi
echo "merge-signal-health-test: all scenarios pass, all ${#MUTANTS[@]} mutants killed"
