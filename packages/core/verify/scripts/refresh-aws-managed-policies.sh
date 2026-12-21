#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Re-vendor packages/core/verify/aws_managed_policies.json: the DEFAULT version of every AWS-managed
# policy already in it, read with iam:GetPolicy + iam:GetPolicyVersion (free, read-only, any account).
# To add a policy, add its key ("<path/>Name") to the file with an empty object first.
#
#   AWS_PROFILE=<an Alethia profile> packages/core/verify/scripts/refresh-aws-managed-policies.sh
#
# Then bump CatalogVersion in packages/core/verify/types.go if any document changed: a different
# document can change a LEASTPRIV-001 verdict, and a receipt is only meaningful against the catalog
# that produced it.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
file="$here/aws_managed_policies.json"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
cp "$file" "$tmp"
for key in $(jq -r '.policies | keys[]' "$file"); do
	arn="arn:aws:iam::aws:policy/$key"
	ver="$(aws iam get-policy --policy-arn "$arn" --query Policy.DefaultVersionId --output text)"
	doc="$(aws iam get-policy-version --policy-arn "$arn" --version-id "$ver" --query PolicyVersion.Document --output json)"
	jq --arg k "$key" --arg v "$ver" --argjson d "$doc" '.policies[$k] = {version_id: $v, document: $d}' "$tmp" >"$tmp.next"
	mv "$tmp.next" "$tmp"
	echo "$key $ver"
done
jq --arg s "$(date -u +%Y-%m-%d)" '.snapshot = $s' "$tmp" >"$file"
