#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Re-captures the elench corpus's REAL plan fixtures with whichever `tofu` is on PATH (#9058).
#
#   scripts/ci/capture-plan-fixtures.sh <out-dir>
#
# For each packages/core/verify/capture/<name>/main.tf it runs `tofu init`, `tofu plan -out` and
# `tofu show -json`, and writes <out-dir>/<name>.json in the corpus's own format: the committed
# fixture's `_comment` first (its "OpenTofu vX" naming the engine that made THIS capture), then
# tofu's output unchanged, two-space indented.
#
# No cloud is called: every source plans create-only resources with dummy credentials, and the
# plan runs with -refresh=false. Provider downloads happen on the CI runner, never on a laptop.
# compare-plan-fixtures.py decides what the captures mean.
set -euo pipefail

out="${1:?usage: capture-plan-fixtures.sh <out-dir>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
src="$root/packages/core/verify/capture"
corpus="$root/packages/core/verify/testdata/corpus"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

version="$(tofu version -json | python3 -c 'import json,sys;print(json.load(sys.stdin)["terraform_version"])')"
echo "capturing with OpenTofu $version"

# hcloud refuses a token that is not 64 characters long before it will plan.
export HCLOUD_TOKEN="$(printf 'x%.0s' $(seq 64))"
export TF_IN_AUTOMATION=1
export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-$HOME/.cache/tofu-plugins}"
mkdir -p "$TF_PLUGIN_CACHE_DIR"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

n=0
for dir in "$src"/*/; do
	name="$(basename "$dir")"
	[ -f "$dir/main.tf" ] || continue
	[ -f "$corpus/$name.json" ] || { echo "::error::$name has a source but no testdata/corpus/$name.json"; exit 1; }
	w="$work/$name"
	cp -R "$dir" "$w"
	(
		cd "$w"
		tofu init -input=false -no-color >init.log 2>&1 || { cat init.log; exit 1; }
		tofu plan -refresh=false -input=false -no-color -out=plan.bin >plan.log 2>&1 || { cat plan.log; exit 1; }
		tofu show -json plan.bin >raw.json
	)
	python3 - "$corpus/$name.json" "$w/raw.json" "$out/$name.json" "$version" <<'PY'
import json, re, sys
committed, raw, dest, version = sys.argv[1:5]
comment = json.load(open(committed)).get("_comment", "")
comment = re.sub(r"OpenTofu v[0-9]+\.[0-9]+\.[0-9]+", f"OpenTofu v{version}", comment)
plan = json.load(open(raw))
with open(dest, "w") as f:
    json.dump({"_comment": comment, **plan}, f, indent=2)
    f.write("\n")
PY
	n=$((n + 1))
	echo "  $name"
done
[ "$n" -gt 0 ] || { echo "::error::no capture sources under $src"; exit 1; }
echo "captured $n fixture(s) into $out"
