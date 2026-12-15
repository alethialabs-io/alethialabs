#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""Compares re-captured elench corpus fixtures with the committed ones (#9058).

    compare-plan-fixtures.py <committed-corpus-dir> <capture-dir>

For each capture, the committed fixture of the same name is read, and both are normalised: the
`_comment`, the `timestamp` and each provider's `version_constraint` are dropped (the sources pin
providers exactly, where the original captures used ranges).

- SAME engine as the committed fixture (`terraform_version` equal): the two must be identical. A
  difference means the source under packages/core/verify/capture does not reproduce the fixture,
  and the exit status is 1.
- A DIFFERENT engine: every difference is listed as an engine change, and the exit is 0. A value
  that was set in the committed fixture and is null or absent in the capture is called out first:
  OpenTofu 1.11+ leaves write-only and ephemeral values out of plans, and a control reading such
  an attribute would silently see nothing. Each one is a finding for the issue, not a fixture
  difference to accept.

A markdown report goes to stdout and, in Actions, to the job summary.
"""
import json
import os
import sys


def normalise(plan):
    plan = dict(plan)
    for key in ("_comment", "timestamp"):
        plan.pop(key, None)
    cfg = plan.get("configuration")
    if isinstance(cfg, dict) and isinstance(cfg.get("provider_config"), dict):
        cfg = dict(cfg)
        cfg["provider_config"] = {
            k: {kk: vv for kk, vv in v.items() if kk != "version_constraint"}
            for k, v in cfg["provider_config"].items()
        }
        plan["configuration"] = cfg
    return plan


def walk(old, new, path, out):
    """Appends (path, old, new) for every leaf that differs."""
    if isinstance(old, dict) and isinstance(new, dict):
        for k in sorted(set(old) | set(new)):
            walk(old.get(k, _ABSENT), new.get(k, _ABSENT), f"{path}.{k}", out)
    elif isinstance(old, list) and isinstance(new, list) and len(old) == len(new):
        for i, (a, b) in enumerate(zip(old, new)):
            walk(a, b, f"{path}[{i}]", out)
    elif old != new:
        out.append((path, old, new))


class _Absent:
    def __repr__(self):
        return "<absent>"


_ABSENT = _Absent()


def lost(old, new):
    """A value the committed fixture had that the capture no longer has."""
    return old not in (None, _ABSENT, [], {}, False) and new in (None, _ABSENT)


def short(v):
    s = json.dumps(v) if not isinstance(v, _Absent) else "<absent>"
    return s if len(s) <= 80 else s[:77] + "..."


def main():
    committed_dir, capture_dir = sys.argv[1], sys.argv[2]
    names = sorted(n for n in os.listdir(capture_dir) if n.endswith(".json"))
    if not names:
        print(f"no captures in {capture_dir}", file=sys.stderr)
        return 1
    lines, failed = [], 0
    for name in names:
        new = json.load(open(os.path.join(capture_dir, name)))
        old = json.load(open(os.path.join(committed_dir, name)))
        ov, nv = old.get("terraform_version"), new.get("terraform_version")
        diffs = []
        walk(normalise(old), normalise(new), "", diffs)
        diffs = [d for d in diffs if d[0] != ".terraform_version"]
        if not diffs:
            lines.append(f"- `{name}`: identical ({ov} → {nv})")
            continue
        if ov == nv:
            failed += 1
            lines.append(f"- ❌ `{name}`: the source does NOT reproduce the fixture on {nv} — {len(diffs)} difference(s)")
        else:
            nulls = [d for d in diffs if lost(d[1], d[2])]
            flag = f" — ⚠️ {len(nulls)} value(s) LOST" if nulls else ""
            lines.append(f"- `{name}`: {len(diffs)} engine difference(s), {ov} → {nv}{flag}")
            diffs = nulls + [d for d in diffs if d not in nulls]
        for path, a, b in diffs[:25]:
            lines.append(f"  - `{path}`: {short(a)} → {short(b)}")
        if len(diffs) > 25:
            lines.append(f"  - … {len(diffs) - 25} more")
    report = "\n".join([f"### Corpus re-capture: {len(names)} fixture(s), {failed} not reproduced", "", *lines, ""])
    print(report)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(report + "\n")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
