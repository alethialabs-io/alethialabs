#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# harness.sh — the public entry point for the maintainer-only half of the agent harness.
#
# The harness is being split (#7975): company operations (the sandbox box, the credential broker,
# the spend ledger, the backups list) move to a private repo cloned BESIDE this one, at
# `../harness`. A contributor with a fork has no such clone. This shim lets the command names
# stay the same for everyone (decision D9 in the #7975 design) while the files move:
#
#   bash scripts/harness.sh <command> [args…]
#
#   env:<sub>     → scripts/env.sh <sub> …        (pnpm env:up, env:push, env:status, …)
#   creds         → python3 scripts/creds.py …    (pnpm creds)
#   spend:status  → guard-spend.sh --status       (pnpm spend:status)
#   backups:ls    → scripts/backups-ls.sh …       (pnpm backups:ls)
#
# Resolution, in this order:
#   1. the IN-TREE file, when this checkout still carries it. That is exactly what the pnpm entry
#      runs today, so nothing changes until a later PR deletes the file.
#   2. the same file in the private harness: $ALETHIA_HARNESS_DIR, default `<this checkout>/../harness`.
#      Worktrees (`../wt-<name>`) sit beside the main checkout, so both resolve to the same clone.
#   3. neither: print "maintainer-only: needs ../harness" and exit 69 (EX_UNAVAILABLE). Not a
#      crash and not a silent success — a fork contributor is told what the command is and why
#      it is not theirs.
#
# The child is exec'd, so the caller's working directory, stdin/tty and exit status all pass
# through unchanged (env.sh reads the branch from the cwd; `creds --set` prompts on the tty).
#
# Usage:  bash scripts/harness.sh <command> [args…]
#         bash scripts/harness.sh --self-test
set -euo pipefail

_self="${BASH_SOURCE[0]}"
ROOT="$(cd "$(dirname "$_self")/.." && pwd -P)"

EX_USAGE=64
EX_UNAVAILABLE=69

# usage — print the command table and exit with the usage status.
usage() {
	sed -n '/^#   env:/,/^#   backups:ls/p' "$_self" | sed 's/^# \{0,1\}//' >&2
	echo "usage: bash scripts/harness.sh <command> [args…] | --self-test" >&2
	exit "$EX_USAGE"
}

# harness_dir — print where the private harness is expected (it need not exist).
harness_dir() {
	printf '%s' "${ALETHIA_HARNESS_DIR:-$ROOT/../harness}"
}

# resolve <command> — set RUNNER, INTREE, PRIVATE and LEAD (the args placed before the caller's)
# for a known command; return 1 for an unknown one.
resolve() {
	local cmd="$1"
	LEAD=()
	case "$cmd" in
		env:?*)
			RUNNER=bash INTREE=scripts/env.sh PRIVATE=scripts/env.sh
			LEAD=("${cmd#env:}")
			;;
		creds)
			RUNNER=python3 INTREE=scripts/creds.py PRIVATE=scripts/creds.py
			;;
		spend:status)
			RUNNER=bash INTREE=.claude/hooks/guard-spend.sh PRIVATE=hooks/guard-spend.sh
			LEAD=(--status)
			;;
		backups:ls)
			RUNNER=bash INTREE=scripts/backups-ls.sh PRIVATE=scripts/backups-ls.sh
			;;
		*) return 1 ;;
	esac
}

# run <command> [args…] — exec the resolved file, or explain that it is maintainer-only.
run() {
	local cmd="$1" target hdir
	shift
	resolve "$cmd" || {
		echo "harness.sh: unknown command '$cmd'" >&2
		usage
	}
	hdir="$(harness_dir)"
	if [ -f "$ROOT/$INTREE" ]; then
		target="$ROOT/$INTREE"
	elif [ -f "$hdir/$PRIVATE" ]; then
		target="$hdir/$PRIVATE"
	else
		{
			echo "maintainer-only: needs ../harness — \`$cmd\` is part of the private maintainer harness."
			echo "  Looked for $INTREE in this checkout and $PRIVATE in $hdir; neither exists."
			echo "  Contributors do not need it: build, type-check, lint and unit tests run locally."
			echo "  (Set ALETHIA_HARNESS_DIR if your harness clone lives somewhere else.)"
		} >&2
		exit "$EX_UNAVAILABLE"
	fi
	# ${LEAD[@]+…} keeps bash 3.2 (macOS) from tripping `set -u` on an empty array.
	exec "$RUNNER" "$target" ${LEAD[@]+"${LEAD[@]}"} "$@"
}

# self_test — exercise every resolution branch against a scratch checkout; the exit code is the test.
self_test() {
	local fails=0 out rc
	# Global, not local: the EXIT trap runs after this function has returned.
	HT_TMP="$(mktemp -d)"
	trap 'rm -rf "$HT_TMP"' EXIT
	local tmp="$HT_TMP"
	mkdir -p "$tmp/app/scripts" "$tmp/app/.claude/hooks" "$tmp/harness/scripts" "$tmp/harness/hooks" "$tmp/elsewhere/scripts" "$tmp/cwd"
	cp "$_self" "$tmp/app/scripts/harness.sh"

	# fake <file> <label> <exit> — a bash stand-in that reports who ran, with what, from where.
	fake() {
		printf '#!/usr/bin/env bash\necho "%s pwd=$PWD args=$*"\nexit %s\n' "$2" "$3" >"$1"
	}
	# check <name> <want-rc> <want-substring> <cmd…> — run the shim from $tmp/cwd and compare.
	check() {
		local name="$1" want_rc="$2" want="$3"
		shift 3
		set +e
		out="$(cd "$tmp/cwd" && "$@" 2>&1)"
		rc=$?
		set -e
		if [ "$rc" != "$want_rc" ] || [[ "$out" != *"$want"* ]]; then
			echo "✗ $name: rc=$rc (want $want_rc), output: $out" >&2
			fails=$((fails + 1))
		else
			echo "✓ $name"
		fi
	}
	local shim=(env ALETHIA_HARNESS_DIR= bash "$tmp/app/scripts/harness.sh")

	# Absent: nothing in-tree, no ../harness files.
	check "absent env:up says maintainer-only" 69 "maintainer-only: needs ../harness" "${shim[@]}" env:up
	check "absent creds says maintainer-only" 69 "maintainer-only" "${shim[@]}" creds --list
	check "absent spend:status says maintainer-only" 69 "hooks/guard-spend.sh" "${shim[@]}" spend:status
	check "unknown command is a usage error" 64 "unknown command 'nope'" "${shim[@]}" nope
	check "bare env: is a usage error" 64 "unknown command" "${shim[@]}" env:

	# Private half present, in-tree absent: the harness copy runs, from the caller's cwd.
	fake "$tmp/harness/scripts/env.sh" private-env 0
	fake "$tmp/harness/hooks/guard-spend.sh" private-spend 0
	check "harness env:up runs ../harness" 0 "private-env pwd=$tmp/cwd args=up --watch" "${shim[@]}" env:up --watch
	check "harness spend:status passes --status" 0 "private-spend pwd=$tmp/cwd args=--status" "${shim[@]}" spend:status

	# ALETHIA_HARNESS_DIR points somewhere else.
	fake "$tmp/elsewhere/scripts/backups-ls.sh" elsewhere-backups 0
	check "ALETHIA_HARNESS_DIR is honoured" 0 "elsewhere-backups" \
		env ALETHIA_HARNESS_DIR="$tmp/elsewhere" bash "$tmp/app/scripts/harness.sh" backups:ls
	check "default harness dir has no backups-ls" 69 "maintainer-only" "${shim[@]}" backups:ls

	# In-tree present: it wins over the harness copy (today's behaviour), and its exit status
	# passes through unchanged.
	fake "$tmp/app/scripts/env.sh" intree-env 7
	check "in-tree env.sh wins and keeps its exit code" 7 "intree-env pwd=$tmp/cwd args=status --json" "${shim[@]}" env:status --json
	if command -v python3 >/dev/null 2>&1; then
		printf 'import sys\nprint("intree-creds", " ".join(sys.argv[1:]))\n' >"$tmp/app/scripts/creds.py"
		check "in-tree creds.py runs under python3 with its args" 0 "intree-creds prod-env -- node x.mjs" \
			"${shim[@]}" creds prod-env -- node x.mjs
	fi

	if [ "$fails" -ne 0 ]; then
		echo "✗ harness.sh self-test: $fails failure(s)" >&2
		exit 1
	fi
	echo "✓ harness.sh self-test passed"
}

case "${1:-}" in
	--self-test) self_test ;;
	"" | -h | --help) usage ;;
	*) run "$@" ;;
esac
