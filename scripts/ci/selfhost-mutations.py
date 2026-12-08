#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""Prove that every `tofu test` assertion under one infra/selfhost directory can FAIL.

Usage: scripts/ci/selfhost-mutations.py <dir> [--coverage-only] [--only <id>]...
       (<dir> is a stack or module, e.g. infra/selfhost/aws; run `tofu init -backend=false` there first)

WHY. A test nobody has watched fail is not a test: a condition that is always true passes on the
broken stack too. Spec EDN-H11 section 3.4 item 2 asks for a mutated counterpart for EVERY assertion,
and the H11a/H11b authors spot-checked 48 mutations by hand without recording them. This makes the
record the gate.

THE MANIFEST is <dir>/tests/mutations.json:
  {"mutations": [{"id": "...", "why": "...", "file": "main.tf", "find": "...", "replace": "...",
                  "kills": ["<an assertion's error_message, verbatim>", "run:<run name>"]}]}
`file` is relative to <dir> and may climb (`../modules/bootstrap/main.tf`). `"delete": true` in place
of find/replace removes the file for the run (a source-scan assertion that a file must exist).
`"edits": [{"file", "find", "replace"}, ...]` in place of the three applies several edits as ONE
mutation; see "SHADOWED BY A CHECK" below. A kill is either an assertion, named by its error_message, or `run:<name>` for a run whose expect_failures must stop
being met (a validation or check removed).

WHAT IT FAILS ON, each a separate defect class:
  1. coverage: an assertion or an expect_failures run in <dir>/tests/*.tftest.hcl that no mutation
     claims to kill;
  2. a stale manifest: a kill naming no assertion or run that exists, or a `find` that does not occur
     EXACTLY once in its file (zero means the code moved under the manifest; two means the edit is
     ambiguous);
  3. a survivor: a mutation after which `tofu test` passes, or fails WITHOUT every claimed kill being
     observed. "Fails for some other reason" is not a kill: a mutation that breaks the syntax would
     red every run, and claiming that as a kill would prove nothing about the assertion.

ONE MUTATION, ONE TARGET. `tofu test` stops a test FILE at the first run that ERRORS (an expected
failure that did not happen, an evaluation error) and skips the runs after it; a failed assertion
does not stop it. So a mutation that kills an early expect_failures run cannot also be credited
with a later one, which is why the manifests carry narrow mutations rather than one per resource.

SHADOWED BY A CHECK. A `check` block that fails under `tofu test` is an ERROR, not a warning, so where
a stack's checks.tf asserts the same invariant as a test (spec D5 keeps both), breaking the code
trips the check first and the test's own assertion is never seen failing. Such a mutation carries
two edits: the code change, and `|| true` on the duplicate check's condition. That proves the TEST
assertion can fail on its own, which is the question asked; the check is proved by the edit that
neutralises it having been necessary.

Kills are read from `tofu test -json`: a "Test assertion failed" diagnostic's detail is the
assertion's error_message, and a test_run with status "fail" is a run kill. Each file is restored
in a `finally`, so a local run leaves the tree as it found it.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

RUN_RE = re.compile(r'^run\s+"([^"]+)"\s*\{')
MSG_RE = re.compile(r'^\s*error_message\s*=\s*"((?:[^"\\]|\\.)*)"\s*$')
EXPECT_RE = re.compile(r"^\s*expect_failures\s*=")


def hcl_unescape(s: str) -> str:
    """Undo the HCL string escapes an error_message can carry (\\" and \\\\)."""
    return re.sub(r"\\(.)", r"\1", s)


def enumerate_targets(test_dir: Path) -> tuple[set[str], set[str]]:
    """Return (assertion messages, expect_failures run keys) declared in test_dir/*.tftest.hcl.

    Line-based on purpose: runs are top-level blocks at column 0, and every error_message and
    expect_failures in a test file sits inside one. A multi-line error_message would be missed, so
    one is an error rather than a silent gap.
    """
    messages: set[str] = set()
    runs: set[str] = set()
    seen_runs: set[str] = set()
    for path in sorted(test_dir.glob("*.tftest.hcl")):
        run = None
        for n, line in enumerate(path.read_text().splitlines(), 1):
            m = RUN_RE.match(line)
            if m:
                run = m.group(1)
                if run in seen_runs:
                    sys.exit(f"{path}:{n}: run name {run!r} repeats in this directory; kills could not tell them apart")
                seen_runs.add(run)
                continue
            if "error_message" in line:
                mm = MSG_RE.match(line)
                if not mm:
                    sys.exit(f"{path}:{n}: error_message is not a one-line string literal; this script cannot read it")
                msg = hcl_unescape(mm.group(1))
                if msg in messages:
                    sys.exit(f"{path}:{n}: error_message repeats in this directory; kills could not tell them apart")
                messages.add(msg)
            if EXPECT_RE.match(line):
                if run is None:
                    sys.exit(f"{path}:{n}: expect_failures outside a run block")
                runs.add(f"run:{run}")
    return messages, runs


def observed_kills(stdout: str) -> set[str]:
    """Read the assertion messages and failed run names out of `tofu test -json` output."""
    kills: set[str] = set()
    for line in stdout.splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if ev.get("type") == "diagnostic":
            d = ev.get("diagnostic", {})
            if d.get("summary") == "Test assertion failed" and d.get("detail"):
                kills.add(d["detail"])
        elif ev.get("type") == "test_run":
            tr = ev.get("test_run", {})
            if tr.get("status") in ("fail", "error"):
                kills.add(f"run:{tr.get('run')}")
    return kills


def edits_of(m: dict) -> list[dict]:
    """The file edits one mutation makes: its `edits` list, or its single file/find/replace/delete."""
    if "edits" in m:
        return m["edits"]
    return [{k: m[k] for k in ("file", "find", "replace", "delete") if k in m}]


def main(argv: list[str]) -> int:
    """Check coverage, then apply each mutation and require every claimed kill."""
    args = [a for a in argv if not a.startswith("--")]
    coverage_only = "--coverage-only" in argv
    only = [argv[i + 1] for i, a in enumerate(argv) if a == "--only" and i + 1 < len(argv)]
    args = [a for a in args if a not in only]
    if len(args) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    root = Path(args[0]).resolve()
    manifest_path = root / "tests" / "mutations.json"
    if not manifest_path.is_file():
        print(f"::error::{manifest_path} is missing: every infra/selfhost directory with tests carries one")
        return 1
    mutations = json.loads(manifest_path.read_text())["mutations"]
    messages, runs = enumerate_targets(root / "tests")
    targets = messages | runs

    failures: list[str] = []
    ids = [m["id"] for m in mutations]
    for dup in sorted({i for i in ids if ids.count(i) > 1}):
        failures.append(f"mutation id {dup!r} repeats")

    claimed: set[str] = set()
    for m in mutations:
        for k in m["kills"]:
            if k not in targets:
                failures.append(f"{m['id']}: claims to kill {k!r}, which no test in {root.name}/tests declares (stale manifest)")
            claimed.add(k)
        for e in edits_of(m):
            f = (root / e["file"]).resolve()
            if e.get("delete"):
                if not f.is_file():
                    failures.append(f"{m['id']}: {e['file']} does not exist, so deleting it proves nothing")
                continue
            count = f.read_text().count(e["find"]) if f.is_file() else 0
            if count != 1:
                failures.append(f"{m['id']}: `find` occurs {count} times in {e['file']} (must be exactly once)")
    for t in sorted(targets - claimed):
        failures.append(f"no mutation kills {t!r}")

    print(f"{root}: {len(messages)} assertions, {len(runs)} expect_failures runs, {len(mutations)} mutations")
    if failures:
        for f in failures:
            print(f"::error::{f}")
        return 1
    if coverage_only:
        print("coverage OK")
        return 0

    survivors = 0
    for m in mutations:
        if only and m["id"] not in only:
            continue
        originals: dict[Path, str] = {}
        try:
            for e in edits_of(m):
                f = (root / e["file"]).resolve()
                originals.setdefault(f, f.read_text())
                if e.get("delete"):
                    f.unlink()
                else:
                    current = f.read_text()
                    f.write_text(current.replace(e["find"], e["replace"], 1))
            proc = subprocess.run(
                ["tofu", "test", "-json", "-no-color"],
                cwd=root, capture_output=True, text=True, env={**os.environ, "TF_IN_AUTOMATION": "1"},
            )
        finally:
            for f, text in originals.items():
                f.write_text(text)
        seen = observed_kills(proc.stdout)
        missing = [k for k in m["kills"] if k not in seen]
        if proc.returncode == 0 or missing:
            survivors += 1
            print(f"::error::SURVIVED {m['id']} (exit {proc.returncode}); not killed: {missing or 'tofu test passed'}")
            if not seen:
                print(proc.stdout[-4000:] + proc.stderr[-2000:])
        else:
            print(f"killed   {m['id']} ({len(m['kills'])} claimed, {len(seen)} observed)")
    if survivors:
        print(f"::error::{survivors} mutation(s) survived")
        return 1
    print("every mutation killed every assertion it claims")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
