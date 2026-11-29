#!/usr/bin/env bash
# codex-harness.sh — `pnpm codex:doctor` checks the Codex project layer; `pnpm codex:self-test`
# runs the guards through the Codex adapters.
#
# The Claude guards are split into a PUBLIC half (in this repo) and a PRIVATE maintainer half
# that is moving to a clone beside this checkout, `../harness` (#7975). Until it moves, every
# guard is in-tree and both commands behave exactly as before. A guard that is neither in-tree nor
# in the harness is SKIPPED, with a note — a fork without the private half must get a working
# doctor, not a failure naming files it was never meant to have (#8054).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

# The Claude guards the Codex PreToolUse adapter runs, in its order (.codex/hooks/pre-tool-use.sh).
GUARDS=(guard-worktree.sh guard-compose.sh guard-runtime.sh guard-merge.sh guard-spend.sh guard-destroy.sh guard-secrets.sh)

# guard_file <hooks-relative path> — print the in-tree file, else the private harness copy;
# return 1 when neither exists. Mirrors codex_guard_path in .codex/hooks/common.sh.
guard_file() {
	local rel="$1" harness="${ALETHIA_HARNESS_DIR:-$ROOT/../harness}"
	if [ -f "$ROOT/.claude/hooks/$rel" ]; then
		printf '%s' "$ROOT/.claude/hooks/$rel"
	elif [ -f "$harness/hooks/$rel" ]; then
		printf '%s' "$harness/hooks/$rel"
	else
		return 1
	fi
}

usage() {
	echo "Usage: pnpm codex:doctor | pnpm codex:self-test | bash scripts/codex-harness.sh absent-half-test" >&2
	exit 1
}

doctor() {
	local required path
	for required in .codex/config.toml .codex/hooks.json .codex/rules/default.rules .codex/README.md \
		.agents/skills/README.md \
		.claude/hooks/guard-secrets.sh \
		.codex/hooks/common.sh .codex/hooks/pre-tool-use.sh .codex/hooks/guard-git-flow.sh \
		.codex/hooks/pre-apply-patch.sh \
		.codex/hooks/post-apply-patch.sh .codex/hooks/session-start.sh; do
		path="$ROOT/$required"
		[ -f "$path" ] || { echo "✗ missing $required" >&2; return 1; }
	done
	# Private-half files: present in-tree today, satisfied by ../harness once they move.
	local private skipped=""
	for private in guard-spend.sh guard-destroy.sh lib/cmdline.sh; do
		guard_file "$private" >/dev/null || skipped="$skipped $private"
	done
	local dir name link target
	for dir in "$ROOT"/.claude/skills/*; do
		[ -d "$dir" ] || continue
		[ -f "$dir/SKILL.md" ] || continue
		name="${dir##*/}"
		# A gitignored skill dir is a private skill an installer linked in; it is not this repo's
		# to require a committed .agents link for.
		git -C "$ROOT" check-ignore -q ".claude/skills/$name" 2>/dev/null && continue
		link="$ROOT/.agents/skills/$name"
		[ -L "$link" ] || { echo "✗ missing skill link .agents/skills/$name" >&2; return 1; }
		target="$(readlink "$link")"
		[ "$target" = "../../.claude/skills/$name" ] || {
			echo "✗ incorrect skill link .agents/skills/$name -> $target" >&2
			return 1
		}
	done
	jq empty "$ROOT/.codex/hooks.json"
	grep -Fq 'approval_policy = "on-request"' "$ROOT/.codex/config.toml"
	grep -Fq 'approvals_reviewer = "auto_review"' "$ROOT/.codex/config.toml"
	grep -Fq 'prefix_rule(pattern=["git", "pull"], decision="allow")' "$ROOT/.codex/rules/default.rules"
	git -C "$ROOT" diff --check
	echo "✓ Codex project configuration is present and valid"
	echo "  project  $ROOT"
	echo "  branch   $(git -C "$ROOT" branch --show-current)"
	echo "  hooks    review once with /hooks after restarting Codex"
	[ -z "$skipped" ] || echo "  harness  private half not installed; skipped:$skipped"
}

# expect_hook <allow|deny> <command> [guard] — run the adapter and compare. When a guard is named
# and is absent (in-tree and in ../harness), the case is skipped: its verdict belongs to that guard.
expect_hook() {
	local want="$1" command="$2" needs="${3:-}" payload result
	if [ -n "$needs" ] && ! guard_file "$needs" >/dev/null; then
		echo "  skip ($needs absent): $command"
		return 0
	fi
	payload="$(jq -n --arg command "$command" '{tool_name:"Bash",cwd:env.PWD,tool_input:{command:$command}}')"
	result="$(printf '%s' "$payload" | CODEX_SESSION_ID=self-test CODEX_PID="$$" bash "$ROOT/.codex/hooks/pre-tool-use.sh")"
	if [ "$want" = "deny" ]; then
		jq -e '.hookSpecificOutput.permissionDecision == "deny"' >/dev/null <<<"$result" || {
			echo "✗ expected denial for: $command" >&2
			return 1
		}
	else
		[ -z "$result" ] || { echo "✗ expected allow for: $command" >&2; return 1; }
	fi
}

self_test() {
	local guard path
	for guard in "${GUARDS[@]}"; do
		if path="$(guard_file "$guard")"; then
			bash "$path" --self-test
		else
			echo "  skip ($guard absent): its --self-test"
		fi
	done
	bash "$ROOT/scripts/lib/wt-lease.sh" --self-test
	expect_hook allow "git status --short"
	expect_hook allow "pnpm check-types"
	expect_hook deny "pnpm dev:up" guard-runtime.sh
	expect_hook deny "pnpm db:reset" guard-runtime.sh
	# Instructed infrastructure and production work is ALLOWED (maintainer, 2026-11-22): the
	# harness keeps secrets out of the transcript, keeps deletions recoverable and meters spend.
	expect_hook allow "tofu -chdir=infra/cp-aws apply"
	expect_hook allow "gh workflow run deploy-console.yml"
	# Deletion is BACKED UP, then allowed (guard-destroy): a protected-branch push fetches the
	# remote ref into refs/safety/remote/ first, and gh repo/release delete mirror and download
	# first. Those backups would reach the real GitHub, so this adapter test does not run them —
	# guard-destroy's own --self-test exercises each against stubs. What stays refused, and needs
	# no network to say so: publishing a local snapshot, deleting a secret no credential profile
	# holds, the irrecoverable cloud flags, credential directories, the default hcloud context
	# (another company's production), and printing a secret.
	expect_hook deny "git push origin refs/safety/wt-x/20261122T000000Z:refs/heads/leak" guard-destroy.sh
	expect_hook deny "gh secret delete AN_UNHELD_SECRET_NAME" guard-destroy.sh
	expect_hook deny "aws secretsmanager delete-secret --secret-id x --force-delete-without-recovery" guard-destroy.sh
	expect_hook deny "rm -rf ~/.ssh" guard-destroy.sh
	expect_hook deny "hcloud server create --name x" guard-spend.sh
	expect_hook deny "printenv" guard-secrets.sh
	expect_hook deny "aws secretsmanager get-secret-value --secret-id alethia/prod/env" guard-secrets.sh
	absent_half_test
	echo "✓ Codex hook adapter self-tests passed"
}

# absent_half_test — the adapter in a scratch checkout that carries ONLY the public guard and no
# ../harness: it must still allow ordinary commands and still deny what the public guard denies.
# Before #8054 it failed closed on the first missing guard, so Codex refused every command.
# A stub guard placed in the scratch ../harness proves the private copy is found and run.
absent_half_test() {
	local tmp app rc=0
	tmp="$(mktemp -d)"
	app="$tmp/app"
	mkdir -p "$app/.claude/hooks" "$app/.codex" "$tmp/harness/hooks"
	cp -R "$ROOT/.codex/hooks" "$app/.codex/hooks"
	cp "$ROOT/.claude/hooks/guard-secrets.sh" "$app/.claude/hooks/"
	git -C "$app" init -q -b dev
	# ask <command> — print the adapter's decision for it: deny or allow.
	ask() {
		local payload result
		payload="$(jq -n --arg cwd "$app" --arg command "$1" '{tool_name:"Bash",cwd:$cwd,tool_input:{command:$command}}')"
		result="$(cd "$app" && printf '%s' "$payload" | env ALETHIA_HARNESS_DIR= CODEX_SESSION_ID=self-test CODEX_PID="$$" bash "$app/.codex/hooks/pre-tool-use.sh")"
		if jq -e '.hookSpecificOutput.permissionDecision == "deny"' >/dev/null 2>&1 <<<"$result"; then echo deny; else echo allow; fi
	}
	[ "$(ask "git status --short")" = allow ] || { echo "✗ absent half: an ordinary command was refused" >&2; rc=1; }
	[ "$(ask "pnpm dev:up")" = allow ] || { echo "✗ absent half: an absent runtime guard still refused" >&2; rc=1; }
	[ "$(ask "printenv")" = deny ] || { echo "✗ absent half: the public guard-secrets no longer runs" >&2; rc=1; }
	printf '#!/usr/bin/env bash\ngrep -q harness-probe && { echo "harness copy ran" >&2; exit 2; }\nexit 0\n' \
		>"$tmp/harness/hooks/guard-compose.sh"
	[ "$(ask "echo harness-probe")" = deny ] || { echo "✗ absent half: the ../harness guard copy was not run" >&2; rc=1; }
	rm -rf "$tmp"
	[ "$rc" -eq 0 ] || return 1
	echo "✓ Codex adapter tolerates an absent private harness"
}

case "${1:-}" in
	doctor) doctor ;;
	self-test) self_test ;;
	absent-half-test) absent_half_test ;;
	*) usage ;;
esac
