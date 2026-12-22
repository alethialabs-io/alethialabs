#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Migration plans: prove that a template change which drops a resource from an EXISTING environment
# does exactly what it claims on that environment's next apply — no more.
#
# Each fixture is a directory infra/templates/project/<cloud>/testdata/migrations/<name>/ holding:
#   main.tf      provider requirements only;
#   state.json   a state written by the template BEFORE the change (copied in as terraform.tfstate);
#   expect.json  { "removed_from": "<file in the template>", "changes": { "<address>": [actions] } }.
#
# The script copies the fixture to a scratch directory, appends every `removed { … }` block of the
# template file named in removed_from (so the block under test is the SHIPPED one, never a copy that
# could drift from it), runs `tofu plan -refresh=false` against the fixture state, and asserts that
# the plan's resource changes are EXACTLY expect.json's — an extra change, a missing one, or a
# different action (a `delete` where a `forget` was promised) fails.
#
# -refresh=false is the point, not a shortcut: nothing here may call a cloud, and a `removed` block
# with `destroy = false` is decided from state and config alone.
#
# Usage: scripts/ci/migration-plans.sh [<cloud> ...]   (default: every cloud with fixtures)
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
clouds=("$@")
if [ "${#clouds[@]}" -eq 0 ]; then
	clouds=(aws azure gcp hetzner alibaba)
fi

# extract_removed_blocks <file> — every top-level `removed { … }` block, verbatim.
extract_removed_blocks() {
	awk '
		/^removed[[:space:]]*\{/ { inblk = 1; depth = 0 }
		inblk {
			print
			n = gsub(/\{/, "{"); m = gsub(/\}/, "}")
			depth += n - m
			if (depth == 0) { inblk = 0; print "" }
		}
	' "$1"
}

ran=0
fail=0
for cloud in "${clouds[@]}"; do
	root="$repo/infra/templates/project/$cloud/testdata/migrations"
	[ -d "$root" ] || continue
	for fx in "$root"/*/; do
		fx="${fx%/}"
		name="$cloud/$(basename "$fx")"
		ran=$((ran + 1))
		expect="$fx/expect.json"
		src_file="$(jq -r '.removed_from' "$expect")"
		src="$repo/infra/templates/project/$cloud/$src_file"
		work="$(mktemp -d)"
		cp "$fx/main.tf" "$work/main.tf"
		cp "$fx/state.json" "$work/terraform.tfstate"
		blocks="$(extract_removed_blocks "$src")"
		if [ -z "$blocks" ]; then
			echo "::error title=Migration plan ($name)::$src_file has no removed block to test"
			fail=$((fail + 1))
			continue
		fi
		printf '\n%s\n' "$blocks" >>"$work/main.tf"
		if ! (cd "$work" && tofu init -backend=false -input=false >/dev/null &&
			tofu plan -refresh=false -input=false -lock=false -out=plan.out >plan.log 2>&1 &&
			tofu show -json plan.out >plan.json); then
			echo "::error title=Migration plan ($name)::the plan did not run"
			cat "$work/plan.log" 2>/dev/null || true
			fail=$((fail + 1))
			continue
		fi
		got="$(jq -cS '[.resource_changes[]? | select(.change.actions != ["no-op"]) | {key: .address, value: .change.actions}] | from_entries' "$work/plan.json")"
		want="$(jq -cS '.changes' "$expect")"
		if [ "$got" = "$want" ]; then
			echo "ok   migration plan $name: $got"
		else
			echo "::error title=Migration plan ($name)::plan changes differ from expect.json"
			echo "  want: $want"
			echo "  got:  $got"
			fail=$((fail + 1))
		fi
		rm -rf "$work"
	done
done

if [ "$ran" -eq 0 ]; then
	echo "migration-plans: no fixtures for: ${clouds[*]}"
fi
[ "$fail" -eq 0 ]
