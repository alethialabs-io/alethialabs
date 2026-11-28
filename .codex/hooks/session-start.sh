#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
codex_hook_init
input="$(cat)"
if guard_path="$(codex_guard_path session-runtime.sh)"; then
	message="$(printf '%s' "$input" | bash "$guard_path" 2>&1)"
else
	message="Alethia: the private maintainer harness (../harness) is not installed; only the public guards run."
fi
python3 -c 'import json, sys; print(json.dumps({"systemMessage": sys.argv[1]}))' "$message"
