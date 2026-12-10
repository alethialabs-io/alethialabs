#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// imager-attribution — decide which hcloud-talos/imager upload helpers an e2e run left behind.
//
// WHY THIS EXISTS (#9248). The imager provider builds a Talos snapshot by booting a rescue server
// and registering an ssh key, both named `hcloud-upload-image-<hex>` and neither carrying a label.
// When the build fails mid-resource, the helpers are in no state file and no label selector reaches
// them, so scripts/e2e/hcloud-cleanup.sh can only REPORT them as UNATTRIBUTABLE (#2463). They then
// stood for months: run 48420111566 (2026-12-09) still listed two keys from 2026-08-27 and
// 2026-10-01, and every reaper run since read "1 unattributable" on hetzner, which keeps beta
// predicate B9 false for that cloud.
//
// A label cannot attribute them, but TIME can. Each of those two keys was created inside exactly one
// `Provision … (hetzner)` job of an e2e-nightly.yml run, a few minutes after that job started
// and long before it finished. The GitHub API keeps a job's start and completion instants, so the
// question "which e2e run was building an image when this helper appeared?" has a checkable answer.
//
// THE RULE, and the one way it may be wrong. A helper is ATTRIBUTED when its `created` instant lies
// inside the window [started_at, completed_at] of at least one e2e hetzner provision job, and every
// job whose window contains it has COMPLETED. The account is shared, so another writer could in
// principle have started an imager upload in the same minutes. Only the project template's
// image.tf uses the imager, and that template is applied only by e2e runs in this account. A helper
// created outside every e2e window stays UNATTRIBUTABLE and is never touched.
//
//   ATTRIBUTED      inside ≥1 completed e2e window and inside no running one. Safe to reap.
//   IN_FLIGHT       inside a window whose job has not completed. A live build may own it. Never touched.
//   UNATTRIBUTABLE  inside no e2e window, or its timestamp or name cannot be read. Reported, never touched.
//
// PURE: no network, no hcloud, no gh. scripts/e2e/hcloud-imager-reap.sh gathers the inputs and acts
// on the answer, so the judgement is testable offline:
//
//   node scripts/e2e/imager-attribution.mjs classify --helpers <file> --windows <file>
//   node scripts/e2e/imager-attribution.mjs --self-test

import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** The imager provider's fixed name prefix for its upload server and ssh key. */
export const IMAGER_PREFIX = "hcloud-upload-image-";

/** The display-name shape of the nightly's hetzner provision job, e.g. "Provision + verify + teardown (real cloud) (hetzner)". */
export const HETZNER_PROVISION_JOB = /^Provision .*\(hetzner\)$/;

/**
 * Parse an RFC 3339 instant to epoch milliseconds, or null when it is absent or unreadable.
 * @param {unknown} value
 * @returns {number | null}
 */
function instant(value) {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Classify each imager helper against the e2e hetzner job windows.
 *
 * @param {Array<{kind: string, id: string | number, name: string, created: string}>} helpers
 * @param {Array<{run_id: string | number, job_name: string, status: string, started_at: string | null, completed_at: string | null}>} windows
 * @returns {Array<{kind: string, id: string, name: string, created: string, class: "ATTRIBUTED" | "IN_FLIGHT" | "UNATTRIBUTABLE", runs: string[], reason: string}>}
 */
export function classifyHelpers(helpers, windows) {
  const jobs = (Array.isArray(windows) ? windows : []).filter(
    (w) => w && typeof w.job_name === "string" && HETZNER_PROVISION_JOB.test(w.job_name),
  );
  return (Array.isArray(helpers) ? helpers : []).map((h) => {
    const base = { kind: String(h?.kind ?? ""), id: String(h?.id ?? ""), name: String(h?.name ?? ""), created: String(h?.created ?? "") };
    if (!base.name.startsWith(IMAGER_PREFIX)) {
      return { ...base, class: "UNATTRIBUTABLE", runs: [], reason: `name does not carry the imager prefix ${IMAGER_PREFIX}` };
    }
    const at = instant(h?.created);
    if (at === null) {
      return { ...base, class: "UNATTRIBUTABLE", runs: [], reason: "creation time is absent or unreadable" };
    }
    const containing = [];
    const running = [];
    for (const w of jobs) {
      const start = instant(w.started_at);
      if (start === null || at < start) continue;
      const done = w.status === "completed" ? instant(w.completed_at) : null;
      if (done === null) {
        // Not completed, or completed with no readable end: the window is open, so a live build may own it.
        running.push(String(w.run_id));
        continue;
      }
      if (at <= done) containing.push(String(w.run_id));
    }
    if (running.length > 0) {
      return { ...base, class: "IN_FLIGHT", runs: [...new Set(running)], reason: "created inside an e2e hetzner job that has not completed" };
    }
    if (containing.length > 0) {
      const runs = [...new Set(containing)];
      return { ...base, class: "ATTRIBUTED", runs, reason: `created inside the completed hetzner job of e2e-nightly run(s) ${runs.join(", ")}` };
    }
    return { ...base, class: "UNATTRIBUTABLE", runs: [], reason: "created inside no e2e hetzner job window" };
  });
}

/**
 * Read a flag's value from argv.
 * @param {string[]} args
 * @param {string} name
 * @returns {string | undefined}
 */
function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Read and parse a JSON file, or throw a message that names it.
 * @param {string | undefined} file
 * @param {string} what
 * @returns {unknown}
 */
function readJson(file, what) {
  if (!file) throw new Error(`--${what} <file> is required`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Run the offline fixtures; exit 1 on any failure. */
function runSelfTest() {
  let failures = 0;
  const ok = (name, condition) => {
    if (condition) console.log(`ok   - ${name}`);
    else {
      console.error(`FAIL - ${name}`);
      failures += 1;
    }
  };
  const job = (run_id, started_at, completed_at, status = "completed") => ({
    run_id,
    job_name: "Provision + verify + teardown (real cloud) (hetzner)",
    status,
    started_at,
    completed_at,
  });
  // The two keys run 48420111566 reported, against the windows the API records for their runs.
  const windows = [
    job(33080748841, "2026-08-27T14:39:11Z", "2026-08-27T15:00:30Z"),
    job(36846963978, "2026-10-01T10:06:43Z", "2026-10-01T10:36:31Z"),
    { run_id: 36846963978, job_name: "Provision + verify + teardown (real cloud) (aws)", status: "completed", started_at: "2026-10-01T09:00:00Z", completed_at: "2026-10-01T12:00:00Z" },
  ];
  const real = classifyHelpers(
    [
      { kind: "ssh-key", id: 117990174, name: "hcloud-upload-image-aa57a411", created: "2026-08-27T14:43:14Z" },
      { kind: "ssh-key", id: 130746479, name: "hcloud-upload-image-d4034d08", created: "2026-10-01T10:09:30Z" },
    ],
    windows,
  );
  ok("the 2026-08-27 key is attributed to nightly 33080748841", real[0].class === "ATTRIBUTED" && real[0].runs.join() === "33080748841");
  ok("the 2026-10-01 key is attributed to nightly 36846963978", real[1].class === "ATTRIBUTED" && real[1].runs.join() === "36846963978");

  const outside = classifyHelpers([{ kind: "server", id: 1, name: "hcloud-upload-image-ffff", created: "2026-10-01T12:30:00Z" }], windows)[0];
  ok("a helper created outside every hetzner window stays UNATTRIBUTABLE", outside.class === "UNATTRIBUTABLE");
  ok("…even though an aws job of the same run was running then", outside.runs.length === 0);

  const before = classifyHelpers([{ kind: "server", id: 2, name: "hcloud-upload-image-eeee", created: "2026-10-01T10:06:42Z" }], windows)[0];
  ok("a helper created one second before the job started is not attributed", before.class === "UNATTRIBUTABLE");

  const live = classifyHelpers(
    [{ kind: "server", id: 3, name: "hcloud-upload-image-dddd", created: "2026-12-10T08:00:00Z" }],
    [...windows, job(99, "2026-12-10T07:55:00Z", null, "in_progress")],
  )[0];
  ok("a helper inside a job that has not completed is IN_FLIGHT, never attributed", live.class === "IN_FLIGHT" && live.runs.join() === "99");

  const both = classifyHelpers(
    [{ kind: "ssh-key", id: 4, name: "hcloud-upload-image-cccc", created: "2026-12-10T08:00:00Z" }],
    [job(98, "2026-12-10T07:50:00Z", "2026-12-10T08:30:00Z"), job(99, "2026-12-10T07:55:00Z", null, "in_progress")],
  )[0];
  ok("one running window outranks a completed one that also contains it", both.class === "IN_FLIGHT");

  const noEnd = classifyHelpers(
    [{ kind: "ssh-key", id: 5, name: "hcloud-upload-image-bbbb", created: "2026-12-10T08:00:00Z" }],
    [job(97, "2026-12-10T07:50:00Z", null)],
  )[0];
  ok("a completed job with no readable completion time is treated as open", noEnd.class === "IN_FLIGHT");

  const foreign = classifyHelpers([{ kind: "ssh-key", id: 6, name: "deploy-key", created: "2026-10-01T10:09:30Z" }], windows)[0];
  ok("a name without the imager prefix is never attributed, whatever its time", foreign.class === "UNATTRIBUTABLE");

  const unreadable = classifyHelpers([{ kind: "ssh-key", id: 7, name: "hcloud-upload-image-aaaa", created: "yesterday" }], windows)[0];
  ok("an unreadable creation time is UNATTRIBUTABLE", unreadable.class === "UNATTRIBUTABLE");

  ok("no windows at all attributes nothing", classifyHelpers(real, []).every((r) => r.class === "UNATTRIBUTABLE"));
  ok("a non-array windows input attributes nothing", classifyHelpers(real, null).every((r) => r.class === "UNATTRIBUTABLE"));

  if (failures > 0) {
    console.error(`✗ imager-attribution self-test: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("✓ imager-attribution self-test passed");
}

/**
 * CLI entry point.
 * @param {string[]} args
 */
function main(args = process.argv.slice(2)) {
  if (args.includes("--self-test")) return runSelfTest();
  if (args[0] === "classify") {
    const helpers = readJson(flagValue(args, "--helpers"), "helpers");
    const windows = readJson(flagValue(args, "--windows"), "windows");
    process.stdout.write(`${JSON.stringify(classifyHelpers(helpers, windows))}\n`);
    return;
  }
  console.error("usage: imager-attribution.mjs classify --helpers <file> --windows <file> | --self-test");
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
