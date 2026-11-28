#!/usr/bin/env bash
set -euo pipefail

# Resolve the main checkout and expose the Codex session as the existing lease identity.
codex_hook_init() {
	CODEX_HOOK_ROOT="$(git rev-parse --show-toplevel)"
	CODEX_MAIN_CHECKOUT="$(git worktree list --porcelain |
		awk '/^worktree / { path=$2 } /^branch refs\/heads\/dev$/ { print path; exit }')"
	[ -n "$CODEX_MAIN_CHECKOUT" ] || CODEX_MAIN_CHECKOUT="$CODEX_HOOK_ROOT"
	export CLAUDE_PROJECT_DIR="$CODEX_MAIN_CHECKOUT"
	export CLAUDE_PID="${CODEX_PID:-$PPID}"
	export CLAUDE_CODE_SESSION_ID="${CODEX_SESSION_ID:-${CODEX_THREAD_ID:-}}"
}

# Print the path of a Claude guard: this checkout's .claude/hooks/<name> while the file is still
# in-tree, else the private harness copy at $ALETHIA_HARNESS_DIR/hooks/<name> (default: beside the
# main checkout, ../harness). Returns 1 when neither exists — the private half is not installed,
# and the caller SKIPS that guard rather than failing closed on every command (#8054). A guard
# that exists and then errors still fails closed in the callers.
codex_guard_path() {
	local name="$1" harness
	if [ -f "$CODEX_HOOK_ROOT/.claude/hooks/$name" ]; then
		printf '%s' "$CODEX_HOOK_ROOT/.claude/hooks/$name"
		return 0
	fi
	harness="${ALETHIA_HARNESS_DIR:-$CODEX_MAIN_CHECKOUT/../harness}"
	if [ -f "$harness/hooks/$name" ]; then
		printf '%s' "$harness/hooks/$name"
		return 0
	fi
	return 1
}

# Emit a Codex-native PreToolUse denial while preserving the detailed guard reason.
codex_deny() {
	local reason="$1"
	python3 -c 'import json, sys; print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": sys.argv[1]}}))' "$reason"
}

# Return all paths named by an apply_patch command.
codex_patch_paths() {
	local command="$1"
	printf '%s\n' "$command" | sed -nE 's/^\*\*\* (Add|Update|Delete) File: (.+)$/\2/p'
}
