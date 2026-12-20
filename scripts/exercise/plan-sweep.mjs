#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE DESIGN-AND-PLAN SWEEP (product exercise PX-L7, #9385; wave spec §3.2.1, §4.6, §5.2).
//
//   node scripts/exercise/plan-sweep.mjs --url <origin> --accounts aws=<id>,azure=<id>,… [options]
//   node scripts/exercise/plan-sweep.mjs --list         the 210 shapes and how each is built; no network
//   node scripts/exercise/plan-sweep.mjs --self-test    the driver against a fake control plane
//
// WHAT IT MEASURES. Every project shape the inventory names (`catalog.cells` of
// docs/exercise/inventory.json: 5 clouds × 7 starting points × 3 placements × 2 management modes =
// 210), on one organization — the production test organization — CREATED and PLANNED, never
// applied. A plan reads the cloud and creates nothing, so the sweep spends no cloud money. For each
// shape it asserts what §4.6 asks: the plan succeeds, or something on the way is refused with a
// reason a person can act on; a successful plan carries its priced estimate and the verify gate's
// report. Every shape ends with exactly one outcome, written to the report:
//
//   planned       the plan job succeeded. Passes only when the estimate AND the verify report are
//                 present (`checks_failed` names whichever is missing).
//   refused       a step was refused with a sentence a person can act on. Passes: §4.6 counts an
//                 actionable refusal as an answer. A refusal with no sentence is `failed`.
//   failed        the plan job failed, a step timed out, or the control plane answered without a
//                 reason. A finding.
//   driver_error  the CLI refused THIS SCRIPT's invocation (usage, missing input). A defect in the
//                 sweep, not the product: it stays in the report and is never filed as a finding.
//   blocked       the run was not given what this shape needs (a cloud account for its cloud, an MCP
//                 token for `ai`, a fixture repository for BYO or git). Named, never guessed.
//   not_run       the sweep stopped before this shape: a runner-capacity refusal (§9: stop on the
//                 first one), or an earlier fatal answer (authentication).
//
// HOW EACH SHAPE IS BUILT (the shape rules, §3.2.1). Through the surfaces a script can drive — the
// real `alethia` binary under a service token, and the public MCP endpoint for the agent:
//
//   standard      `project create` (the cluster preset)                                  CLI
//   custom        `project create`, then `project component add` (a storage bucket)       CLI
//   blank         `project create`, then the preset's cluster and network removed         CLI
//   ai            `validate_design` + `create_project` over MCP, as an outside agent      MCP
//   byo-helm      `project create`, then `chart attach` + `chart scan --wait`             CLI
//   byo-iac       `project create`, then `iac attach` + `iac scan --wait`                 CLI
//   import        BLOCKED, always: no scriptable surface creates a project from a scan.
//                 The wizard's import is a browser server action; the CLI has no import, and MCP's
//                 `scan_repo` makes a scan but attaches it to no project. Recorded per cell, so the
//                 gap is counted instead of hidden behind a stand-in.
//
//   R1  namespace / vcluster: the project's default environment is the `dedicated` host; the sweep
//       adds `px-<placement>` with `project env add --placement-mode <placement>` onto the host's
//       Fabric and plans THAT environment. A dedicated cell plans the default environment.
//   R2  blank / byo-helm / byo-iac ask no cloud at creation in the wizard; `project create` requires
//       one, so the cloud is bound at creation here — still before the plan, which is what R2 needs.
//   R3  import needs a repository and no account: blocked, see above.
//   R4  git: `project update --manage-in git --repo <fixture> --path px-sweep/<shape>/alethia.yaml`.
//       The switch flips only when its first PR merges, which a script does not do; the switch's
//       answer is recorded in `git` and the environment is planned as it stands.
//
// IT NEVER APPLIES. Every CLI invocation passes `planOnly()`, which refuses deploy, destroy, apply,
// approve and a destroy plan before anything is spawned; the self-test proves it refuses them. No MCP
// tool it calls can apply (validate_design, create_project, nothing else).
//
// LOAD (§9). At most `--parallel` shapes in flight (default 4, never more than 4); the first
// runner-capacity refusal stops new plans and the rest read `not_run`.
//
// SECRETS. The service token is read from the environment variable `--token-env` names (default
// ALETHIA_TOKEN) and handed to the child only; the MCP token likewise (`--mcp-token-env`, default
// ALETHIA_MCP_TOKEN), or `--login` signs in through the browser. Neither is printed or written, and
// any captured CLI text is scrubbed of both before it is kept.
//
// OUTPUT. `--report <file.json>` (schema `plan-sweep-report/v1`: one record per shape),
// `--summary <file.md>` (the table for a step summary), `--ledger <file.jsonl>` (one finding per
// failure class, docs/exercise/findings.schema.json, charter `layer-f`, surface `shape`).
// Exit 0: all 210 measured and passed. 1: findings or driver errors. 2: blind — nothing measured, or
// a fatal answer (authentication, CLI too old) before the sweep could measure. 3: incomplete — every
// measured shape passed, but some were blocked or not run.
//
// Options:
//   --url <origin>          Console origin (https, or http on loopback). Required.
//   --accounts <list>       cloud=<cloud account id>[,…]; a cloud with none is `blocked`.
//   --regions <list>        cloud=<region>[,…] over the defaults below.
//   --binary <path>         The alethia binary (default: `alethia` on PATH).
//   --token-env <NAME>      The service token's variable (default ALETHIA_TOKEN).
//   --mcp-token-env <NAME>  An MCP access token for the ai shapes (default ALETHIA_MCP_TOKEN).
//   --login                 Sign in through the browser for the ai shapes instead.
//   --chart-repo <url> --chart-path <path>   The BYO Helm fixture (git: both; OCI: the URL only).
//   --iac-repo <url> --iac-path <path>       The BYO OpenTofu fixture.
//   --git-repo <owner/name>                  The repository git-managed shapes switch to (R4).
//   --only <k=v,…>          Narrow to shapes matching cloud=, source=, placement=, management=.
//   --parallel <n>          Shapes in flight, 1–4 (default 4).
//   --plan-timeout <s>      How long to wait for one plan or scan (default 1800).
//   --cleanup               Delete each project this run created once its shape is recorded.
//   --run-tag <tag>         Prefix for project names (default: from GITHUB_RUN_ID, else the clock).

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnection, goldenDesign, mcpEndpoint } from "../e2e/agent/b3-agent-path.mjs";
import { fingerprint } from "./file-findings.mjs";
import { validate } from "./lib/json-schema.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INVENTORY = "docs/exercise/inventory.json";
const FINDINGS_SCHEMA = "docs/exercise/findings.schema.json";
const MAX_PARALLEL = 4;
const REPORT_SCHEMA = "plan-sweep-report/v1";

/** Per-cloud defaults: a region the e2e accounts accept, and a small machine for the agent's design. */
export const CLOUD_DEFAULTS = {
	aws: { region: "eu-west-1", instanceType: "t3.medium" },
	gcp: { region: "europe-west1", instanceType: "e2-standard-2" },
	azure: { region: "swedencentral", instanceType: "Standard_D2s_v5" },
	hetzner: { region: "nbg1", instanceType: "cpx22" },
	alibaba: { region: "eu-central-1", instanceType: "ecs.g7.large" },
};

/** The surface each starting point is driven through, as the report names it. */
export const SURFACE = {
	standard: "cli: project create",
	custom: "cli: project create + project component add",
	blank: "cli: project create + project component remove",
	ai: "mcp: validate_design + create_project",
	"byo-helm": "cli: project create + chart attach + chart scan",
	"byo-iac": "cli: project create + iac attach + iac scan",
	import: "none (no scriptable import surface)",
};

const SHORT = {
	source: { import: "imp", standard: "std", ai: "ai", blank: "blk", custom: "cus", "byo-helm": "helm", "byo-iac": "iac" },
	placement: { namespace: "ns", vcluster: "vc", dedicated: "ded" },
};

/** The reason every import shape is blocked. Stated once so the report and the docs agree. */
export const IMPORT_BLOCKED =
	"no scriptable import surface: the wizard's import is a browser server action, the CLI has no import, and MCP scan_repo attaches its scan to no project";

/** The CLI exit codes (apps/cli/pkg/clierr/registry.go) the classifier reads. */
const EXIT = { ok: 0, auth: 4, forbidden: 5, notFound: 6, conflict: 7, usage: 8, inputRequired: 9, limited: 10, unavailable: 11, waitTimeout: 12, operationFailed: 13, tooOld: 14 };

/** Thrown to end one shape with an outcome. */
class Stop extends Error {
	/** @param {string} outcome @param {string} reason */
	constructor(outcome, reason) {
		super(reason);
		this.outcome = outcome;
		this.reason = reason;
	}
}

/** Thrown for a bad invocation; printed without a stack. */
class UsageError extends Error {}

// ── the shapes ──────────────────────────────────────────────────────────────────────────────────

/**
 * The shapes to sweep, read from the inventory and held to its own denominator: the cell list must
 * be exactly the product of the four axes, with no duplicate, or the sweep refuses to start.
 * @param {any} inventory
 */
export function shapesOf(inventory) {
	const catalog = inventory?.catalog;
	const cells = Array.isArray(catalog?.cells) ? catalog.cells : [];
	const axes = ["clouds", "create_sources", "placement_modes", "management_modes"].map((k) => (Array.isArray(catalog?.[k]) ? catalog[k] : []));
	const expected = axes.reduce((n, a) => n * a.length, 1);
	const keys = new Set(cells.map(shapeRef));
	const problems = [];
	if (cells.length === 0) problems.push("the inventory names no project shape");
	if (cells.length !== expected) problems.push(`${cells.length} shapes, but the axes multiply to ${expected}`);
	if (keys.size !== cells.length) problems.push(`${cells.length - keys.size} duplicate shapes`);
	if (inventory?.counts?.catalog_cells !== undefined && inventory.counts.catalog_cells !== cells.length) {
		problems.push(`counts.catalog_cells says ${inventory.counts.catalog_cells}, the list holds ${cells.length}`);
	}
	if (problems.length > 0) throw new UsageError(`${INVENTORY}: ${problems.join("; ")}`);
	return cells.map((c) => ({ cloud: c.cloud, source: c.source, placement: c.placement, management: c.management, rules: [...(c.rules ?? [])] }));
}

/** The inventory ref of a shape: cloud/source/placement/management. */
export function shapeRef(c) {
	return `${c.cloud}/${c.source}/${c.placement}/${c.management}`;
}

/** The project name a run gives a shape: short, unique within the run, and marked as the sweep's. */
export function projectName(runTag, c) {
	return `pxs-${runTag}-${c.cloud}-${SHORT.source[c.source] ?? c.source}-${SHORT.placement[c.placement] ?? c.placement}-${c.management}`;
}

/** What a shape needs from the run that the run may not have given; null when nothing is missing. */
export function missingPrerequisite(c, cfg) {
	if (c.source === "import") return IMPORT_BLOCKED;
	if (!cfg.accounts[c.cloud]) return `no cloud account for ${c.cloud} (--accounts ${c.cloud}=<id>)`;
	if (c.source === "ai" && !cfg.mcp) return "the ai shape is driven over MCP and the run has no MCP token (--mcp-token-env or --login)";
	if (c.source === "byo-helm" && !cfg.chartRepo) return "no BYO Helm fixture (--chart-repo, and --chart-path for a git chart)";
	if (c.source === "byo-iac" && !(cfg.iacRepo && cfg.iacPath)) return "no BYO OpenTofu fixture (--iac-repo and --iac-path)";
	if (c.management === "git" && !cfg.gitRepo) return "no repository for git-managed shapes (--git-repo owner/name, charter C10's test organization)";
	return null;
}

// ── the CLI ─────────────────────────────────────────────────────────────────────────────────────

/** The root's persistent flags that take a value (inventory `cli.global_flags`), so their value is skipped. */
const GLOBAL_VALUE_FLAGS = new Set(["--org", "--output", "-o", "--token"]);

/** Subcommand paths the sweep must never run: each one can change a cloud. */
const FORBIDDEN = [["project", "deploy"], ["project", "destroy"], ["apply"], ["approve"], ["project", "env", "release"], ["ops"]];

/**
 * Refuses any invocation that could apply, destroy or approve, before it is spawned. Flags are
 * skipped when reading the path, so `--org x project deploy` is read as `project deploy`.
 * @param {string[]} args
 */
export function planOnly(args) {
	const words = [];
	for (let i = 0; i < args.length; i++) {
		if (!args[i].startsWith("-")) words.push(args[i]);
		else if (GLOBAL_VALUE_FLAGS.has(args[i])) i++; // its value is not a word of the path
	}
	for (const path of FORBIDDEN) {
		if (path.every((w, i) => words[i] === w)) throw new Error(`refused: the plan sweep never runs \`alethia ${path.join(" ")}\``);
	}
	if (args.includes("--destroy")) throw new Error("refused: the plan sweep never plans a teardown");
}

/**
 * Runs the real binary once and returns its exit code and output. The tokens go into the child's
 * environment only; HOME is a fresh directory so no stored login or config of this machine applies.
 */
export function realCli({ binary, origin, token, home, timeoutMs }) {
	return (args, { stdin } = {}) =>
		new Promise((resolve) => {
			planOnly(args);
			const child = spawn(binary, [...args, "-o", "json", "--no-input"], {
				env: {
					PATH: process.env.PATH ?? "",
					HOME: home,
					XDG_CONFIG_HOME: path.join(home, ".config"),
					XDG_CACHE_HOME: path.join(home, ".cache"),
					TERM: "dumb",
					NO_COLOR: "1",
					ALETHIA_WEB_ORIGIN: origin,
					ALETHIA_TOKEN: token,
					ALETHIA_NO_UPDATE_CHECK: "1",
					ALETHIA_AGENT: "no",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => (stdout += d));
			child.stderr.on("data", (d) => (stderr += d));
			const timer = setTimeout(() => child.kill("SIGINT"), timeoutMs);
			child.on("error", (err) => {
				clearTimeout(timer);
				resolve({ code: 127, stdout, stderr: `${stderr}${err.message}` });
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				resolve({ code: code ?? 130, stdout, stderr });
			});
			child.stdin.end(stdin ?? "");
		});
}

/** The last JSON object in `text`, or null. The CLI writes its result or its error envelope as one. */
export function lastJson(text) {
	const trimmed = String(text ?? "").trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed);
	} catch {
		const start = trimmed.lastIndexOf("\n{");
		if (start < 0) return null;
		try {
			return JSON.parse(trimmed.slice(start + 1));
		} catch {
			return null;
		}
	}
}

/**
 * The sentence an error envelope carries (`error.message`, plus its hint). With no envelope, the
 * tail of the raw output; WITH one, only what it says, so an envelope with an empty message reads
 * as empty and never as its own JSON text.
 */
function envelopeMessage(out) {
	const env = lastJson(out.stderr) ?? lastJson(out.stdout);
	const e = env && typeof env === "object" ? env.error : null;
	if (e && typeof e === "object") return [e.message, e.hint].filter((s) => typeof s === "string" && s.trim()).join(" — ");
	return out.code === 0 ? "" : String(out.stderr || out.stdout || "").trim().slice(-400);
}

/** A refusal a person can act on is a sentence, not a status code or an empty string. */
export function actionable(message) {
	return typeof message === "string" && message.trim().length >= 12 && /[a-z]{3}/i.test(message);
}

// ── one shape ───────────────────────────────────────────────────────────────────────────────────

/**
 * Builds and plans one shape. Never throws for a product answer: every answer becomes the shape's
 * outcome. `ctx` carries the run: `cli(args, {stdin})`, `mcp` (an McpConnection or a fake with the
 * same `call`), the config, and the run-wide stop flags.
 */
export async function runShape(c, ctx) {
	const { cfg } = ctx;
	const rec = {
		ref: shapeRef(c),
		...c,
		surface: SURFACE[c.source] ?? "unknown",
		outcome: null,
		reason: null,
		passed: false,
		checks_failed: [],
		project_id: null,
		environment: null,
		plan_job_id: null,
		plan_status: null,
		estimate_present: false,
		monthly_cost: null,
		verify_present: false,
		verify_verdict: null,
		git: null,
		cleanup: null,
		steps: [],
	};
	const missing = missingPrerequisite(c, cfg);
	if (missing) return finish(rec, "blocked", missing);
	if (ctx.fatal) return finish(rec, "not_run", ctx.fatal);
	if (ctx.stopped) return finish(rec, "not_run", ctx.stopped);

	const scrub = (s) => ctx.secrets.reduce((acc, secret) => (secret ? acc.split(secret).join("[redacted]") : acc), String(s ?? ""));

	/** One CLI step: records it, returns the parsed result, or stops the shape with its outcome. */
	const cli = async (name, args, opts = {}) => {
		const t0 = Date.now();
		const out = await ctx.cli(args, opts);
		const message = scrub(envelopeMessage(out));
		rec.steps.push({ step: name, exit: out.code, ms: Date.now() - t0, ...(message ? { message } : {}) });
		if (out.code === EXIT.ok) return lastJson(out.stdout) ?? {};
		if (out.code === EXIT.auth) {
			ctx.fatal = `authentication refused at ${name}: ${message || "no message"}`;
			throw new Stop("not_run", ctx.fatal);
		}
		if (out.code === EXIT.tooOld) {
			ctx.fatal = `the control plane refuses this CLI as too old: ${message}`;
			throw new Stop("not_run", ctx.fatal);
		}
		if (out.code === EXIT.usage || out.code === EXIT.inputRequired || out.code === 127) throw new Stop("driver_error", `${name}: ${message || `exit ${out.code}`}`);
		if ((out.code === EXIT.limited || out.code === EXIT.unavailable) && opts.plan && /runner|capacity/i.test(message)) {
			ctx.stopped ??= `stopped on the first runner-capacity refusal (${rec.ref}): ${message}`;
			throw new Stop("not_run", ctx.stopped);
		}
		if (out.code === EXIT.waitTimeout) throw new Stop("failed", `${name}: no answer within ${cfg.planTimeoutS}s`);
		if ([EXIT.forbidden, EXIT.notFound, EXIT.conflict, EXIT.limited, EXIT.unavailable].includes(out.code)) {
			if (actionable(message)) throw new Stop("refused", `${name}: ${message}`);
			throw new Stop("failed", `${name}: refused (exit ${out.code}) without a reason a person can act on`);
		}
		if (out.code === EXIT.operationFailed && opts.onOperationFailed) await opts.onOperationFailed(lastJson(out.stdout));
		throw new Stop("failed", `${name}: ${message || `exit ${out.code}`}`);
	};

	/** One MCP step, with the same outcome rules as a CLI step. */
	const mcp = async (name, args) => {
		const t0 = Date.now();
		const out = await ctx.mcp.call(name, args);
		const message = out.ok ? "" : scrub(`${out.error}: ${out.message ?? ""}`);
		rec.steps.push({ step: `mcp ${name}`, ok: out.ok, ms: Date.now() - t0, ...(message ? { message } : {}) });
		if (out.ok) return out.result ?? {};
		if (/token expired|unauthori[sz]ed|invalid_token/i.test(message)) {
			ctx.mcpDead = `the MCP token stopped working at ${name}: ${message}`;
			throw new Stop("blocked", ctx.mcpDead);
		}
		if (actionable(out.message)) throw new Stop("refused", `${name}: ${message}`);
		throw new Stop("failed", `${name}: ${message || "refused without a reason"}`);
	};

	const name = projectName(cfg.runTag, c);
	const account = cfg.accounts[c.cloud];
	const region = cfg.regions[c.cloud] ?? CLOUD_DEFAULTS[c.cloud]?.region;
	const host = "production";
	try {
		// ── create, by the shape's surface ──
		if (c.source === "ai") {
			if (ctx.mcpDead) throw new Stop("blocked", ctx.mcpDead);
			const design = goldenDesign({ name, region, cloudIdentity: account, instanceType: CLOUD_DEFAULTS[c.cloud]?.instanceType ?? "" });
			design.project.environment_stage = host;
			const valid = await mcp("validate_design", { design });
			if (Array.isArray(valid.errors) && valid.errors.length > 0) {
				throw new Stop("refused", `validate_design: ${JSON.stringify(valid.errors).slice(0, 400)}`);
			}
			const created = await mcp("create_project", { name, design, idempotency_key: `pxs-${name}` });
			if (created.status !== "created" || !created.project_id) {
				const why = JSON.stringify(created.errors ?? []).slice(0, 400);
				throw new Stop(actionable(why) ? "refused" : "failed", `create_project answered ${created.status}: ${why}`);
			}
			rec.project_id = created.project_id;
		} else {
			const created = await cli("project create", ["project", "create", name, "--region", region, "--cloud-account", account, "--placement-mode", "dedicated", "--stage", host, "--no-manifest"]);
			rec.project_id = typeof created.id === "string" && created.id ? created.id : (created.object?.id ?? null);
			if (!rec.project_id) throw new Stop("failed", "project create succeeded but named no project id");
		}
		const project = rec.project_id;
		ctx.created.push({ ref: rec.ref, project_id: project });

		// ── the starting point's own shaping ──
		if (c.source === "custom") {
			await cli("component add", ["project", "component", "add", "--project", project, "--env", host, "--kind", "storage_buckets", "--name", "px-assets"]);
		} else if (c.source === "blank") {
			for (const kind of ["cluster", "network"]) {
				await cli(`component remove ${kind}`, ["project", "component", "remove", "--project", project, "--env", host, "--kind", kind, "--yes"]);
			}
		} else if (c.source === "byo-helm") {
			const attach = ["chart", "attach", "px-chart", "--project", project, "--env", host, "--repo", cfg.chartRepo];
			if (cfg.chartPath) attach.push("--chart-path", cfg.chartPath);
			await cli("chart attach", attach);
			await cli("chart scan", ["chart", "scan", "px-chart", "--project", project, "--env", host, "--wait", "--timeout", `${cfg.planTimeoutS}s`]);
		} else if (c.source === "byo-iac") {
			await cli("iac attach", ["iac", "attach", "--project", project, "--env", host, "--repo", cfg.iacRepo, "--path", cfg.iacPath]);
			await cli("iac scan", ["iac", "scan", "--project", project, "--env", host, "--wait", "--timeout", `${cfg.planTimeoutS}s`]);
		}

		// ── R1: a namespace or vcluster shape is an environment placed on the dedicated host ──
		let target = host;
		if (c.placement !== "dedicated") {
			target = `px-${SHORT.placement[c.placement]}`;
			await cli("env add", ["project", "env", "add", target, "--project", project, "--placement-mode", c.placement, "--stage", "development"]);
		}
		rec.environment = target;

		// ── R4: the switch to git is requested; it flips only when its first PR merges ──
		if (c.management === "git") {
			const sw = await cli("manage-in git", ["project", "update", project, "--manage-in", "git", "--repo", cfg.gitRepo, "--path", `px-sweep/${name}/alethia.yaml`, "--yes"]);
			rec.git = { requested: true, answer: scrub(JSON.stringify(sw.object ?? sw).slice(0, 300)) };
		}

		// ── the plan ──
		if (ctx.fatal) throw new Stop("not_run", ctx.fatal);
		if (ctx.stopped) throw new Stop("not_run", ctx.stopped);
		const readJob = async (jobId) => {
			if (!jobId) return null;
			rec.plan_job_id = jobId;
			const job = await cli("jobs get", ["jobs", "get", jobId]);
			const meta = job.execution_metadata && typeof job.execution_metadata === "object" ? job.execution_metadata : {};
			rec.plan_status = job.status ?? null;
			const cost = meta.cost_breakdown;
			rec.estimate_present = cost !== undefined && cost !== null;
			rec.monthly_cost = cost?.summary?.total_monthly ?? (cost?.totalMonthlyCost !== undefined ? Number(cost.totalMonthlyCost) : null);
			const verify = meta.verify_result;
			rec.verify_present = verify !== undefined && verify !== null;
			rec.verify_verdict = verify?.verdict ?? verify?.status ?? null;
			return job;
		};
		const queued = await cli("plan", ["project", "preview", "--project-id", project, "--env", target, "--wait", "--timeout", `${cfg.planTimeoutS}s`], {
			plan: true,
			onOperationFailed: async (result) => {
				const job = await readJob(result?.job?.id).catch(() => null);
				if (job?.error_message) throw new Stop("failed", `the plan job ended ${job.status}: ${scrub(job.error_message).slice(0, 400)}`);
			},
		});
		const job = await readJob(queued.job?.id ?? null);
		if (!job) throw new Stop("failed", "the plan was accepted but named no job");
		if (!/^(SUCCESS|SUCCEEDED|COMPLETED)$/i.test(String(job.status))) throw new Stop("failed", `the plan job ended ${job.status}${job.error_message ? `: ${scrub(job.error_message).slice(0, 300)}` : ""}`);
		if (!rec.estimate_present) rec.checks_failed.push("the plan carries no priced estimate");
		if (!rec.verify_present) rec.checks_failed.push("the plan carries no verify report");
		finish(rec, "planned", rec.checks_failed.join("; ") || null);
	} catch (err) {
		if (!(err instanceof Stop)) throw err;
		finish(rec, err.outcome, err.reason);
	}

	if (cfg.cleanup && rec.project_id) {
		const out = await ctx.cli(["project", "delete", "--project", rec.project_id, "--yes", "--no-wait", "--reason", "plan sweep cleanup"]);
		rec.cleanup = out.code === 0 ? "deleted" : `not deleted (exit ${out.code}): ${scrub(envelopeMessage(out)).slice(0, 200)}`;
	}
	return rec;
}

/** Sets a shape's outcome and whether it passes §4.6's assertion. */
function finish(rec, outcome, reason) {
	rec.outcome = outcome;
	rec.reason = reason;
	rec.passed = (outcome === "planned" && rec.checks_failed.length === 0) || (outcome === "refused" && actionable(reason ?? ""));
	return rec;
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Sweeps `shapes` with at most `cfg.parallel` in flight. Returns the records in inventory order.
 * @param {Array<any>} shapes @param {{ cli: Function, mcp: any, cfg: any, secrets?: string[], log?: Function }} deps
 */
export async function sweep(shapes, { cli, mcp, cfg, secrets = [], log = () => {} }) {
	const ctx = { cli: guarded(cli), mcp, cfg, secrets, fatal: null, stopped: null, mcpDead: null, created: [] };
	const records = new Array(shapes.length);
	let next = 0;
	const worker = async () => {
		while (next < shapes.length) {
			const i = next++;
			records[i] = await runShape(shapes[i], ctx);
			log(`${String(i + 1).padStart(3)}/${shapes.length} ${records[i].passed ? "pass" : "    "} ${records[i].outcome.padEnd(12)} ${records[i].ref}${records[i].reason ? ` — ${records[i].reason.slice(0, 160)}` : ""}`);
		}
	};
	await Promise.all(Array.from({ length: Math.min(cfg.parallel, MAX_PARALLEL, shapes.length) }, worker));
	return { records, fatal: ctx.fatal, stopped: ctx.stopped, created: ctx.created };
}

/** Wraps a CLI runner so planOnly() holds whatever runner is injected. */
function guarded(cli) {
	return (args, opts) => {
		planOnly(args);
		return cli(args, opts);
	};
}

/** Counts per outcome, and the run's exit code (see the header). */
export function verdict(records, fatal) {
	const by = {};
	for (const r of records) by[r.outcome] = (by[r.outcome] ?? 0) + 1;
	const measured = records.filter((r) => ["planned", "refused", "failed"].includes(r.outcome)).length;
	const passed = records.filter((r) => r.passed).length;
	const failing = records.filter((r) => ["planned", "refused", "failed", "driver_error"].includes(r.outcome) && !r.passed).length;
	let exit = 0;
	if (fatal || measured === 0) exit = 2;
	else if (failing > 0) exit = 1;
	else if (passed < records.length) exit = 3;
	return { by_outcome: by, shapes: records.length, measured, passed, failing, exit };
}

/** One findings-ledger line per failure class, naming every shape that showed it. */
export function findingsOf(records, runId, origin) {
	/** @type {Map<string, {title: string, severity: string, refs: string[], evidence: Set<string>}>} */
	const classes = new Map();
	const add = (title, severity, r, evidence) => {
		const entry = classes.get(title) ?? { title, severity, refs: [], evidence: new Set() };
		entry.refs.push(r.ref);
		if (evidence && entry.evidence.size < 5) entry.evidence.add(evidence.slice(0, 300));
		classes.set(title, entry);
	};
	for (const r of records) {
		if (r.outcome === "planned") for (const check of r.checks_failed) add(`Plan sweep: ${check}`, "sev:3", r, `${r.ref}: plan job ${r.plan_job_id}`);
		else if (r.outcome === "refused" && !r.passed) add("Plan sweep: a refusal names no reason a person can act on", "sev:2", r, `${r.ref}: ${r.reason}`);
		else if (r.outcome === "failed") {
			const what = /no answer within/.test(r.reason ?? "") ? "a step got no answer before the timeout" : /plan job ended/.test(r.reason ?? "") ? "the plan job failed" : "a step failed without a refusal";
			add(`Plan sweep: ${what}`, "sev:2", r, `${r.ref}: ${r.reason}`);
		}
	}
	return [...classes.values()].map((entry, i) => ({
		schema: "product-exercise-finding/v1",
		id: `px-l7-${runId}-${i + 1}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80),
		run_id: runId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80),
		charter: "layer-f",
		surface: "shape",
		ref: entry.refs[0],
		...(entry.refs.length > 1 ? { also_refs: entry.refs.slice(1) } : {}),
		title: entry.title,
		severity: entry.severity,
		repro: [`node scripts/exercise/plan-sweep.mjs --url ${origin} --only cloud=${entry.refs[0].split("/")[0]},source=${entry.refs[0].split("/")[1]}`, `${entry.refs.length} shape(s) showed it; the report holds each one's steps`],
		evidence: [...entry.evidence].filter(Boolean),
		fingerprint: fingerprint("shape", entry.title),
		status: "open",
		security: false,
		wave: "wave:beta-exercise",
	}));
}

/** The Markdown table for a step summary: outcome counts per cloud × starting point. */
export function summaryMarkdown(report) {
	const lines = [
		`## Plan sweep — ${report.verdict.passed}/${report.verdict.shapes} shapes pass`,
		"",
		`Target \`${report.origin}\` · run \`${report.run_id}\` · exit ${report.verdict.exit} (0 pass · 1 findings · 2 blind · 3 incomplete)`,
		"",
		`Outcomes: ${Object.entries(report.verdict.by_outcome).map(([k, v]) => `${k} ${v}`).join(" · ")}`,
		...(report.fatal ? ["", `**Fatal:** ${report.fatal}`] : []),
		...(report.stopped ? ["", `**Stopped:** ${report.stopped}`] : []),
		"",
		"| cloud | " + Object.keys(SURFACE).join(" | ") + " |",
		"|---|" + Object.keys(SURFACE).map(() => "---").join("|") + "|",
	];
	for (const cloud of Object.keys(CLOUD_DEFAULTS)) {
		const cells = Object.keys(SURFACE).map((source) => {
			const rs = report.shapes.filter((r) => r.cloud === cloud && r.source === source);
			if (rs.length === 0) return "—";
			return `${rs.filter((r) => r.passed).length}/${rs.length}`;
		});
		lines.push(`| ${cloud} | ${cells.join(" | ")} |`);
	}
	const reasons = new Map();
	for (const r of report.shapes) if (!r.passed && r.reason) reasons.set(`${r.outcome}: ${r.reason.slice(0, 140)}`, (reasons.get(`${r.outcome}: ${r.reason.slice(0, 140)}`) ?? 0) + 1);
	if (reasons.size > 0) {
		lines.push("", "Why shapes did not pass (count · outcome: reason):", "");
		for (const [why, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) lines.push(`- ${n} · ${why}`);
	}
	return `${lines.join("\n")}\n`;
}

// ── arguments ───────────────────────────────────────────────────────────────────────────────────

/** Parses `k=v,k=v` into an object; throws on a malformed pair. */
function pairs(flag, value) {
	const out = {};
	for (const part of String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
		const eq = part.indexOf("=");
		if (eq <= 0 || eq === part.length - 1) throw new UsageError(`${flag}: "${part}" is not key=value`);
		out[part.slice(0, eq)] = part.slice(eq + 1);
	}
	return out;
}

/** Parses argv; throws UsageError on a bad flag. */
export function parseArgs(argv) {
	const o = {
		url: null, accounts: {}, regions: {}, binary: "alethia", tokenEnv: "ALETHIA_TOKEN", mcpTokenEnv: "ALETHIA_MCP_TOKEN", login: false,
		chartRepo: null, chartPath: null, iacRepo: null, iacPath: null, gitRepo: null, only: {}, parallel: MAX_PARALLEL,
		planTimeoutS: 1800, cleanup: false, runTag: null, report: null, summary: null, ledger: null, list: false, selfTest: false,
	};
	const takes = (i) => {
		const v = argv[i + 1];
		if (v === undefined || v.startsWith("--")) throw new UsageError(`${argv[i]} needs a value`);
		return v;
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const value = () => takes(i++);
		switch (a) {
			case "--url": o.url = value(); break;
			case "--accounts": o.accounts = pairs(a, value()); break;
			case "--regions": o.regions = pairs(a, value()); break;
			case "--binary": o.binary = value(); break;
			case "--token-env": o.tokenEnv = value(); break;
			case "--mcp-token-env": o.mcpTokenEnv = value(); break;
			case "--login": o.login = true; break;
			case "--chart-repo": o.chartRepo = value(); break;
			case "--chart-path": o.chartPath = value(); break;
			case "--iac-repo": o.iacRepo = value(); break;
			case "--iac-path": o.iacPath = value(); break;
			case "--git-repo": o.gitRepo = value(); break;
			case "--only": o.only = pairs(a, value()); break;
			case "--parallel": o.parallel = Number(value()); break;
			case "--plan-timeout": o.planTimeoutS = Number(value()); break;
			case "--cleanup": o.cleanup = true; break;
			case "--run-tag": o.runTag = value(); break;
			case "--report": o.report = value(); break;
			case "--summary": o.summary = value(); break;
			case "--ledger": o.ledger = value(); break;
			case "--list": o.list = true; break;
			case "--self-test": o.selfTest = true; break;
			default: throw new UsageError(`unknown option ${a}`);
		}
	}
	if (o.selfTest || o.list) return o;
	if (!o.url) throw new UsageError("--url is required");
	if (!Number.isInteger(o.parallel) || o.parallel < 1 || o.parallel > MAX_PARALLEL) throw new UsageError(`--parallel must be 1–${MAX_PARALLEL} (spec §9)`);
	if (!Number.isInteger(o.planTimeoutS) || o.planTimeoutS < 60) throw new UsageError("--plan-timeout must be a whole number of seconds, at least 60");
	for (const cloud of [...Object.keys(o.accounts), ...Object.keys(o.regions)]) {
		if (!(cloud in CLOUD_DEFAULTS)) throw new UsageError(`unknown cloud "${cloud}" (one of ${Object.keys(CLOUD_DEFAULTS).join(", ")})`);
	}
	if (o.gitRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.gitRepo)) throw new UsageError("--git-repo takes owner/name");
	if (o.runTag && !/^[a-z0-9]{1,10}$/.test(o.runTag)) throw new UsageError("--run-tag: 1–10 lowercase letters and digits");
	return o;
}

/** The shapes `only` keeps. */
export function narrow(shapes, only) {
	return shapes.filter((s) => Object.entries(only).every(([k, v]) => String(s[k]) === v));
}

// ── self-test ───────────────────────────────────────────────────────────────────────────────────

/**
 * A fake control plane behind a fake CLI: correct unless `defect` plants one. Records every argv.
 * @param {string | null} defect
 */
function fakeCli(defect, seen) {
	let n = 0;
	const ok = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
	const refuse = (code, message) => ({ code, stdout: "", stderr: JSON.stringify({ error: { code: "x", exit_code: code, message, hint: null } }) });
	return async (args) => {
		seen.push(args);
		const [a, b] = args;
		if (defect === "auth") return refuse(4, "the token is not valid for this organization");
		if (a === "project" && b === "create") return ok({ id: `p-${++n}`, kind: "project", action: "created", object: { id: `p-${n}` } });
		if (a === "project" && b === "preview") {
			if (defect === "capacity" && n >= 3) return refuse(10, "no managed runner capacity is free; try again later");
			return ok({ id: args[3], kind: "project", action: "queued", job: { id: `j-${args[3]}`, type: "PLAN" }, object: { jobs: [{ id: `j-${args[3]}`, status: "SUCCESS" }] } });
		}
		if (a === "jobs" && b === "get") {
			const meta = {};
			if (defect !== "no-estimate") meta.cost_breakdown = { currency: "USD", summary: { total_monthly: 42.5 } };
			if (defect !== "no-verify") meta.verify_result = { verdict: "pass" };
			if (defect === "plan-failed") return ok({ id: args[2], status: "FAILED", error_message: "provider rejected the region", execution_metadata: meta });
			return ok({ id: args[2], status: "SUCCESS", execution_metadata: meta });
		}
		if (a === "project" && b === "env" && defect === "silent-refusal") return refuse(7, "");
		if (a === "project" && b === "env" && defect === "env-refused") return refuse(7, "The host environment has no Fabric yet: deploy it first.");
		return ok({ id: "x", kind: "thing", action: "updated", object: {} });
	};
}

/** A fake MCP connection with McpConnection's `call` contract. */
function fakeMcp() {
	let n = 0;
	return {
		calls: [],
		async call(name, args) {
			this.calls.push(name);
			if (name === "validate_design") return { ok: true, result: { errors: [] } };
			if (name === "create_project") return { ok: true, result: { status: "created", project_id: `m-${++n}`, revision: 1, errors: [], name: args.name } };
			return { ok: false, error: "unknown_tool", message: `no tool ${name}` };
		},
	};
}

/** Proves the driver passes a correct control plane and catches each planted defect. Exit code is the test. */
async function selfTest() {
	const inventory = JSON.parse(readFileSync(path.join(ROOT, INVENTORY), "utf8"));
	const shapes = shapesOf(inventory);
	const schema = JSON.parse(readFileSync(path.join(ROOT, FINDINGS_SCHEMA), "utf8"));
	let failed = 0;
	const check = (label, ok) => {
		console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
		if (!ok) failed++;
	};
	const full = {
		accounts: Object.fromEntries(Object.keys(CLOUD_DEFAULTS).map((c) => [c, `acct-${c}`])),
		regions: {},
		mcp: true,
		chartRepo: "https://github.com/px/charts",
		chartPath: "charts/web",
		iacRepo: "https://github.com/px/iac",
		iacPath: "stack",
		gitRepo: "px/designs",
		parallel: 4,
		planTimeoutS: 600,
		cleanup: true,
		runTag: "selftest",
	};
	const run = async (defect, cfg = full, only = {}) => {
		const seen = [];
		const mcp = fakeMcp();
		const out = await sweep(narrow(shapes, only), { cli: fakeCli(defect, seen), mcp: cfg.mcp ? mcp : null, cfg: { ...cfg, mcp: cfg.mcp ? mcp : null }, secrets: ["s3cret"] });
		return { ...out, seen, mcp, v: verdict(out.records, out.fatal) };
	};

	check(`the inventory holds ${shapes.length} shapes, the product of its axes`, shapes.length === 210);
	check("shapesOf refuses a short inventory", (() => {
		try {
			shapesOf({ ...inventory, catalog: { ...inventory.catalog, cells: inventory.catalog.cells.slice(1) } });
			return false;
		} catch {
			return true;
		}
	})());
	check("every project name is unique within a run", new Set(shapes.map((s) => projectName("abc123", s))).size === shapes.length);

	const good = await run(null);
	const imports = shapes.filter((s) => s.source === "import").length;
	check(`a correct control plane: every non-import shape passes (${good.v.passed}/${shapes.length - imports})`, good.v.passed === shapes.length - imports);
	check("every import shape is blocked, with the stated reason", good.records.filter((r) => r.source === "import").every((r) => r.outcome === "blocked" && r.reason === IMPORT_BLOCKED));
	check("a run with blocked shapes and no failure exits 3 (incomplete), not 0", good.v.exit === 3);
	check("every record has exactly one outcome", good.records.every((r) => typeof r.outcome === "string"));
	check("nothing the sweep ran could apply, destroy or approve", good.seen.every((args) => {
		try {
			planOnly(args);
			return true;
		} catch {
			return false;
		}
	}));
	check("R1: each namespace/vcluster shape added a placed environment and planned it", good.records.filter((r) => r.placement !== "dedicated" && r.outcome === "planned").every((r) => r.environment === `px-${SHORT.placement[r.placement]}`)
		&& good.seen.some((a) => a[0] === "project" && a[1] === "env" && a.includes("vcluster")));
	check("R1: a dedicated shape plans the default environment", good.records.filter((r) => r.placement === "dedicated" && r.outcome === "planned").every((r) => r.environment === "production"));
	check("R4: every git shape requested the switch to git", good.records.filter((r) => r.management === "git" && r.outcome === "planned").every((r) => r.git?.requested === true));
	check("the ai shapes went through MCP validate_design then create_project", good.mcp.calls.filter((c) => c === "create_project").length === shapes.filter((s) => s.source === "ai").length && good.mcp.calls[0] === "validate_design");
	check("BYO shapes attached and scanned their fixture", good.seen.some((a) => a[0] === "chart" && a[1] === "scan") && good.seen.some((a) => a[0] === "iac" && a[1] === "attach"));
	check("--cleanup deletes each project the run created", good.records.filter((r) => r.project_id).every((r) => r.cleanup === "deleted"));
	check("at most 4 in flight is enforced by the parser", (() => {
		try {
			parseArgs(["--url", "https://x.example", "--parallel", "5"]);
			return false;
		} catch {
			return true;
		}
	})());

	for (const defect of ["no-estimate", "no-verify", "plan-failed", "silent-refusal"]) {
		const r = await run(defect, full, { cloud: "hetzner" });
		check(`planted defect "${defect}" is caught (exit 1)`, r.v.exit === 1 && r.v.failing > 0);
		const lines = findingsOf(r.records, "selftest", "https://x.example");
		check(`  …and becomes ledger lines the findings schema accepts (${lines.length})`, lines.length > 0 && lines.every((l) => validate(schema, l).length === 0));
	}
	const refused = await run("env-refused", full, { cloud: "aws", placement: "namespace" });
	check("an actionable refusal is an answer: it passes", refused.records.filter((r) => r.source !== "import").every((r) => r.outcome === "refused" && r.passed));

	const capacity = await run("capacity", { ...full, parallel: 1 }, { cloud: "gcp" });
	check("the first runner-capacity refusal stops new plans; the rest read not_run", !!capacity.stopped && capacity.records.some((r) => r.outcome === "not_run") && capacity.records.filter((r) => r.outcome === "planned").length <= 3);

	const auth = await run("auth", full, { cloud: "azure" });
	check("an authentication refusal is fatal: the run is blind (exit 2)", auth.v.exit === 2 && !!auth.fatal);

	const bare = await run(null, { ...full, accounts: {}, mcp: false, chartRepo: null, iacRepo: null, iacPath: null, gitRepo: null });
	check("a run given nothing measures nothing and says so (exit 2, every shape blocked)", bare.v.exit === 2 && bare.records.every((r) => r.outcome === "blocked"));

	check("planOnly refuses a deploy, a destroy plan and an approve", ["project deploy --latest-plan", "project preview --destroy", "approve x", "--org o project destroy"].every((s) => {
		try {
			planOnly(s.split(" "));
			return false;
		} catch {
			return true;
		}
	}));
	check("lastJson reads an envelope after other stderr lines", lastJson('warning: x\n{"error":{"message":"m"}}')?.error?.message === "m");
	const md = summaryMarkdown({ origin: "https://x.example", run_id: "t", verdict: good.v, shapes: good.records, fatal: null, stopped: null });
	check("the summary has a row per cloud", Object.keys(CLOUD_DEFAULTS).every((c) => md.includes(`| ${c} |`)));
	process.exit(failed === 0 ? 0 : 1);
}

// ── main ────────────────────────────────────────────────────────────────────────────────────────

/** The run: parses, builds the clients, sweeps, writes the report, exits with the verdict. */
async function main(argv) {
	const o = parseArgs(argv);
	if (o.selfTest) return selfTest();
	const inventory = JSON.parse(readFileSync(path.join(ROOT, INVENTORY), "utf8"));
	const shapes = narrow(shapesOf(inventory), o.only);
	if (o.list) {
		for (const s of shapes) console.log(`${shapeRef(s).padEnd(40)} ${(s.rules ?? []).join(",").padEnd(10)} ${SURFACE[s.source]}`);
		console.log(`${shapes.length} shapes`);
		return;
	}
	if (shapes.length === 0) throw new UsageError("--only matches no shape");
	const endpoint = mcpEndpoint(o.url); // refuses http off loopback
	const origin = new URL(endpoint).origin;
	const token = process.env[o.tokenEnv];
	if (!token) throw new UsageError(`no service token: set ${o.tokenEnv}`);

	let mcp = null;
	const secrets = [token];
	if (shapes.some((s) => s.source === "ai")) {
		if (o.login) {
			const { login, AGENT_PATH_CLIENT_PATH } = await import("../mcp-matrix/oauth.mjs");
			const session = await login({ resource: endpoint, log: (l) => console.error(l), client: { path: AGENT_PATH_CLIENT_PATH, scopes: ["read", "design"], name: "Alethia plan sweep", refresh: true } });
			mcp = new McpConnection(endpoint, session.accessToken);
			mcp.renew = session.refresh;
			secrets.push(session.accessToken);
		} else if (process.env[o.mcpTokenEnv]) {
			mcp = new McpConnection(endpoint, process.env[o.mcpTokenEnv]);
			secrets.push(process.env[o.mcpTokenEnv]);
		}
	}
	const runId = process.env.GITHUB_RUN_ID ? `gh-${process.env.GITHUB_RUN_ID}` : `local-${Date.now()}`;
	const runTag = o.runTag ?? (process.env.GITHUB_RUN_ID ? Number(process.env.GITHUB_RUN_ID).toString(36).slice(-8) : Date.now().toString(36).slice(-6));
	const home = mkdtempSync(path.join(tmpdir(), "px-sweep-"));
	const cfg = { ...o, runTag, mcp };
	const startedAt = new Date().toISOString();
	console.log(`plan sweep · ${origin} · ${shapes.length} shapes · ${o.parallel} in flight · run ${runId} (names pxs-${runTag}-…)`);
	let result;
	try {
		result = await sweep(shapes, {
			cli: realCli({ binary: o.binary, origin, token, home, timeoutMs: (o.planTimeoutS + 120) * 1000 }),
			mcp,
			cfg,
			secrets,
			log: (l) => console.log(l),
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
	const v = verdict(result.records, result.fatal);
	const report = {
		schema: REPORT_SCHEMA,
		run_id: runId,
		run_tag: runTag,
		origin,
		started_at: startedAt,
		finished_at: new Date().toISOString(),
		denominator: inventory.catalog.cells.length,
		narrowed_by: o.only,
		configured: {
			clouds_with_account: Object.keys(o.accounts).sort(),
			mcp: mcp !== null,
			chart_fixture: !!o.chartRepo,
			iac_fixture: !!(o.iacRepo && o.iacPath),
			git_repo: !!o.gitRepo,
			cleanup: o.cleanup,
		},
		verdict: v,
		fatal: result.fatal,
		stopped: result.stopped,
		shapes: result.records,
	};
	if (o.report) writeFileSync(o.report, `${JSON.stringify(report, null, 2)}\n`);
	if (o.summary) writeFileSync(o.summary, summaryMarkdown(report));
	if (o.ledger) {
		const lines = findingsOf(result.records, runId, origin);
		writeFileSync(o.ledger, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
	}
	console.log(`\n${v.passed}/${v.shapes} pass · ${Object.entries(v.by_outcome).map(([k, n]) => `${k} ${n}`).join(" · ")} · exit ${v.exit}`);
	if (result.fatal) console.log(`fatal: ${result.fatal}`);
	if (result.stopped) console.log(`stopped: ${result.stopped}`);
	process.exitCode = v.exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((err) => {
		if (err instanceof UsageError) {
			console.error(`plan-sweep: ${err.message}`);
			process.exit(2);
		}
		console.error(err instanceof Error ? err.stack : String(err));
		process.exit(2);
	});
}
