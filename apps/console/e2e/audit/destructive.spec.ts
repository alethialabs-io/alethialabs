// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// THE DESTRUCTIVE-ACTION SPEC — the live half of #4266.
//
// `apps/console/destructive-actions.yaml` records, for every control that destroys something, what
// stands between the click and the mutation. `scripts/check-destructive-actions.mjs` proves the
// ledger and the tree name the same set of call sites. This proves the CONFIRMATIONS are real:
// it opens each control, asserts the confirmation the entry declares, presses **Cancel**, and then
// proves nothing was destroyed — twice over, by two independent observations.
//
// ── IT NEVER PRESSES A CONFIRM ──────────────────────────────────────────────────────────────────
//
// The only button this file ever clicks inside a dialog is Cancel. `confirm_action` is read so the
// destructive button can be FOUND and asserted; it is never activated. That is not a convention to
// remember — `assertNeverPressed()` below fails the test if the located confirm button is ever the
// click target, so the rule is enforced rather than trusted. A `confirm: staged` control has a save
// bar where a dialog would be, and the same rule holds there: its Save is asserted and never
// pressed, and Discard is the one button clicked (`observeStaged`).
//
// ── "NOTHING MUTATED", TWO WAYS ─────────────────────────────────────────────────────────────────
//
// Two observations, and NEITHER is complete. The first version of this comment claimed they were
// two independent proofs; run 34368830312 refuted that, and the corrected bounds are stated here
// because an assertion that is true about the wrong thing is worse than a missing one:
//
//   1. A REQUEST deny-list, ASSERTED ONLY WHERE ATTRIBUTABLE. A Next server action POSTs to the
//      current URL carrying an opaque id in `Next-Action` — the action's name is nowhere in the
//      request — so "a POST happened" does not mean "this control's mutation fired". `project.delete`
//      produced six unrelated such POSTs from the page's own work. It is therefore asserted only
//      for the bare-fetch shape (`<path> <VERB>`), where the path IS the identifier, and merely
//      RECORDED otherwise.
//   2. A DATABASE fingerprint, row counts across every public table before and after. This carries
//      the assertion in every other case. It sees an insert or a delete and CANNOT see an update in
//      place, so a mutation that flips a column — `setMemberSuspended` — would pass it.
//
// What this suite proves, stated at its real strength: the declared confirmation appears, Cancel
// closes it, and **no row was created or destroyed**. Not "nothing happened at all".
//
// ── A WITHHELD VERDICT IS NOT A PASS ────────────────────────────────────────────────────────────
//
// A control the run could not reach — its fixture is not seedable in this environment, its route
// does not materialise, the trigger is not rendered for the persona — is recorded as
// `not-measured` WITH ITS REASON, never as a silent pass. That distinction is this repo's most
// expensive recurring defect, so it is made twice: `test-results/destructive.json` carries the
// reason per control, and the LAST test in the file fails when the run did not drive the controls
// the registry says it OWES. A suite whose fixtures all quietly stopped seeding would otherwise
// report 47 green tests having asserted nothing.
//
// ⚠ THE FLOOR IS DERIVED FROM THE REGISTRY. IT WAS A CONSTANT, AND A CONSTANT COULD NOT SEE THIS.
//
// It was `MIN_MEASURED = 1` — one measured control satisfied the floor for all 47 entries, so 46
// of them could withhold and the suite still reported green. Each withheld control test passes on
// its own too, because `withhold()` records and RETURNS before any `expect` runs. So the registry
// could record `status: confirmed` for a control no instrument has ever opened, and every gate went
// green on it (#4646, from #4610/#4598/#4588 — three entries in one wave claiming a confirmation
// nothing opens).
//
// What replaces it is not a bigger number. `owedFindings()` below asks, per entry: does the
// registry claim a confirmation here, and can this spec seed what that claim needs? If both, the
// run OWES a measurement and a withheld verdict is a FAILURE NAMED BY ID. A withheld verdict on an
// entry recorded `missing` or `inert` stays green — that is honest, not a claim.
//
// ── THE FIXTURES ARE SEEDED HERE, AND THAT IS WHAT MOVES THE FLOOR ──────────────────────────────
//
// The floor above asks two questions, and #4458 answers the SECOND one. "Can this spec seed what
// that claim needs?" was `SEEDABLE_FIXTURES`, a hand-written set holding `none` and `project` —
// because those were the only two fixtures anything wrote. 33 of the registry's 35 declared
// fixtures had no seeder, so 42 of 47 controls were excluded from the floor by construction: not
// owed, not measured, and green.
//
// Every registry entry declares a `fixture:` — "what the spec must seed for the control to render"
// — and until #4458 NOTHING read that column. `e2e/audit/fixtures-destructive.ts` is the reader. It
// maps a fixture name to the rows that make it true, declares the ones that genuinely cannot be
// written (with what blocks each), and fails when a declared fixture has NEITHER.
// `SEEDABLE_FIXTURES` is now DERIVED from that map rather than retyped beside it, so the floor
// rises as seeders land and cannot drift from what the seeding pass actually does.
//
// The two changes are complements. #4646 decides WHEN a withheld verdict is owed; this makes the
// rows exist so the measurement can happen — and, where it still cannot, `withholdWithFixture`
// appends the fixture's own answer to the observation, so "the trigger is not rendered … for this
// persona" stops being the only thing the reader is told.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test, type Browser, type JSHandle, type Locator, type Page, type Request } from "@playwright/test";

import { db, closeDb } from "../helpers/db";
import { untilPageHydrated } from "../helpers/hydration";
import { englishAriaLabelBefore } from "./source-label";
import { restoreContext, materialize, resolveOrgSlug, resolveOwner, saveContext, seedRouteFixtures, type AuditContext } from "./context";
import {
	controlsByCoverage,
	declaredFixtures,
	fixtureCoverage,
	fixtureSeedFailureReason,
	FIXTURE_SEEDERS,
	seedDestructiveFixtures,
	UNSEEDABLE,
	type FixtureSeeder,
	type FixtureSeedReport,
} from "./fixtures-destructive";
import { consoleRoutes } from "./manifest";

// ── the ledger, through the census's reader ─────────────────────────────────────────────────────

interface ControlEntry {
	id: string;
	route: string;
	surface: string;
	mutation: string;
	mutation_surface?: string;
	reach?: { menu?: string; section?: string; select?: string; open?: string; tab?: string }[];
	control?: { role?: string; name?: string };
	confirm?: string;
	/** `destroy` for the spec's destroy class; the census requires `confirm: typed` on it (#6830). */
	class?: string;
	/** The board unit that makes a destroy-class entry typed, while it is not yet. */
	typed_by?: string;
	confirm_action?: string;
	/** The dialog's way out when it is not named Cancel/No/Keep — pressed exactly as Cancel is. */
	cancel_action?: string;
	dialog_title?: string;
	/**
	 * For `confirm: undo`: the key chord that takes the action back (`Meta+Z`), and — for an action
	 * that changes its subject's state rather than removing it — `shows`, the fragments (in order) of
	 * the accessible name of a button that exists only while the action holds (a rule turned off is named
	 * "<rule>: …. Off" on the routing map). See {@link observeUndo}.
	 */
	undo?: { shortcut?: string; shows?: string[] };
	/**
	 * For `confirm: staged`: the save bar's two buttons — the one that decides, and the way out —
	 * and `table`, the table the save REWRITES IN PLACE. The row-count fingerprint cannot see an
	 * update, so the spec hashes this table's rows for the org before the click and after Discard.
	 */
	staged?: { save?: string; discard?: string | string[]; table?: string; /** A flow scalar reads as the string "true". */ closes?: boolean | string };
	fixture?: string;
	persona?: string;
	status?: string;
	issue?: string;
	"prod-qa"?: string;
	reason?: string;
}

/**
 * The registry, read by the census script in a subprocess.
 *
 * A subprocess rather than an import, following `manifest.ts`'s reading of `console-routes.mjs`: a
 * Playwright spec and a repo `.mjs` do not share a module system, and a second hand-rolled reader
 * of one list is precisely the disagreement the registry exists to prevent.
 *
 * It RAISES rather than returning `[]`. A suite that runs zero controls and a suite whose ledger
 * failed to load are the same colour otherwise.
 */
function registry(): ControlEntry[] {
	const repoRoot = path.resolve(__dirname, "..", "..", "..", "..");
	const seam = path.join(repoRoot, "scripts", "check-destructive-actions.mjs");
	let raw: string;
	try {
		raw = execFileSync(process.execPath, [seam, "--registry-json"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
	} catch (err) {
		throw new Error(`the destructive-action registry could not be read — this spec has no denominator and MUST NOT run over an assumed one.\n  seam: ${seam}\n  ${String(err)}`);
	}
	const parsed = JSON.parse(raw) as { controls?: ControlEntry[] };
	if (!Array.isArray(parsed.controls) || parsed.controls.length === 0) {
		throw new Error(`${seam} --registry-json produced no controls`);
	}
	return parsed.controls;
}

const CONTROLS = registry();

/**
 * The fixtures this spec ACTUALLY seeds — DERIVED from the seeder map, never retyped beside it.
 *
 * This is the spec's half of the floor below: `owedFindings` asks, per entry, "can this spec seed
 * what that claim needs?", and this set is the answer. It held two literals — `none` and `project`
 * — because those were the only two fixtures anything wrote, which excluded 42 of 47 controls from
 * the floor by construction: not owed, not measured, and green (#4458).
 *
 * ⚠ IT IS DERIVED BECAUSE A HAND-WRITTEN COPY IS A SECOND LIST THAT CANNOT BE KEPT TRUE. The
 * literal version had to be edited by whoever added a seeder, and forgetting was silent in the
 * direction that matters: a fixture seeded but unlisted keeps its controls out of the floor, so the
 * work of writing the seeder buys nothing. Reading `FIXTURE_SEEDERS.keys()` makes the floor rise
 * with the seeders themselves. Direction 3 of `owedFindings` still guards the other way round — a
 * control the run REACHED whose fixture this set does not name is a named failure — and with the
 * set derived, that finding now reads "write the seeder", which is the true remedy.
 *
 * `active-job` used to be DELIBERATELY ABSENT here, and the note said so: `seedRouteFixtures` calls
 * `seedJob` with no status, `seedJob` defaults to a FINISHED deploy, and the row it wrote was not
 * the fixture `jobs.cancel` declares. That is fixed rather than excused — the `active-job` seeder
 * flips the audit's own job to QUEUED, which is one of the three statuses that render Cancel.
 */
const SEEDABLE_FIXTURES: ReadonlySet<string> = new Set(FIXTURE_SEEDERS.keys());

/**
 * Entries the registry records `confirmed`, whose fixture IS seedable, and which the run still
 * cannot reach — each with the reason and the thing that has to change.
 *
 * THIS LEDGER FAILS IN BOTH DIRECTIONS, and the second direction is the one that matters. An
 * undeclared withheld verdict on an owed control is loud. A ledger entry that OUTLIVES its subject
 * is silent, and would suppress a real measurement forever — so an entry here that the run DID
 * measure is also a failure, telling the reader to delete the line.
 *
 * ⚠ IT GREW FROM TWO TO FIFTEEN IN #4458, AND THE EARLIER NOTE THAT IT "CAN ONLY SHRINK" WAS
 * WRONG — not about the rule, about the arithmetic. Membership is a function of what the run OWES,
 * and #4458 took the owed set from 2 entries to 41 by writing the seeders. The thirteen added below
 * are not new defects and this PR did not cause one of them: each is a registry entry that has
 * always named a control the DOM does not have, invisible for exactly as long as its fixture went
 * unseeded, because an entry whose fixture nothing writes is excluded from the floor before its
 * `reach` or `control` is ever read. Making the rows exist is what made them answerable.
 *
 * So the honest rule is: it shrinks as the REGISTRY is fixed, and it grows when the owed set grows.
 * What must never happen is a line added to quieten a control whose entry is correct — hence every
 * line below cites the code that contradicts the entry, and the both-directions check means a line
 * that is wrong fails on the first run that reaches its control.
 *
 * It is not a place to park work. Every line names a defect in the REGISTRY ENTRY or in the
 * product, not "no fixture yet" — an entry whose fixture is unseedable never reaches this list at
 * all, because `SEEDABLE_FIXTURES` already excludes it.
 *
 * ⚠ NONE OF THESE LINES WAS #4458's TO FIX. `destructive-actions.yaml` is a shared registry and
 * these were other units' entries, so they were cited here and reported on the PR rather than
 * edited. A unit that fixes an entry deletes its line in the same PR (#5640, #5659 did).
 */
const UNREACHED: ReadonlyMap<string, string> = new Map([
	[
		"canvas.discard-staged",
		'its reach step is {open: "add a node so the pending-changes bar renders"} — a sentence of ' +
			"prose where a control name belongs, so it can never match. The bar renders only once the " +
			"canvas holds a staged change, which is a STATE the `project` fixture does not create.",
	],

	// ── the six connector entries: none left ─────────────────────────────────────────────────────
	//
	// All six reached for {menu: "connector actions"} and a `menuitem` named "Disconnect", which
	// `components/connectors/` never rendered. #6830 pointed them at the real path — the connector's
	// "Manage <connector>" button, then the sheet's `Disconnect <account>` / `Disconnect <connector>`
	// button — and deleted their lines. The git one now declares `connected-git-link`, which is
	// UNSEEDABLE (fixtures-destructive.ts) rather than borrowing the cloud fixture.

	// ── the agent entries: none left ─────────────────────────────────────────────────────────────
	//
	// There were five, all one click short: "Ask AI" opens the docked PANEL, and the rail, the
	// gallery, the knowledge panel and the widget grid exist only in `elench-modal.tsx`. #5640 gave
	// `agent.thread.delete` the panel's {open: "Expand to full screen"} step; #5659 gave it to the
	// other four, each followed by whatever opens its view (the rail's "Artifacts" / "Knowledge",
	// or the audit thread then "Open widget grid"), and deleted their lines. Direction 1 of
	// `owedFindings` is now what fails a chain that stops short again.

	[
		"roles.delete",
		'the entry declares {role: button, name: "Delete role"}; the trigger\'s accessible name is just ' +
			'"Delete" (`roles-manager.tsx:364-372`), and "Delete role" is the AlertDialogAction inside the dialog ' +
			"(`:312`). `triggerCandidates` matches the name as a substring of the accessible name, and " +
			'"Delete role" is not a substring of "Delete", so the custom role is seeded and the trigger still ' +
			"resolves to nothing.",
	],
]);

// ── the record ──────────────────────────────────────────────────────────────────────────────────

type Observed = "confirmed" | "missing" | "inert" | "undo" | "not-measured" | "errored";

interface Verdict {
	id: string;
	route: string;
	expected: string;
	observed: Observed;
	verdict: "match" | "mismatch" | "withheld" | "errored";
	reason?: string;
}

const verdicts: Verdict[] = [];

/**
 * Every verdict this RUN recorded, one JSON line each — the copy that survives a worker restart.
 *
 * `verdicts` above is module state, and a test that FAILS makes Playwright discard its worker and
 * run the rest of the file in a fresh one, where the array starts empty. The floor test runs last,
 * so after one timed-out control it saw only the controls driven since: measured on the promotion
 * PR's gate, "4 measured, 11 withheld = 15 of 47", and twenty controls that HAD been measured
 * reported as "recorded no verdict at all". That is a false finding per control, and it buries the
 * one real failure that caused the restart.
 *
 * Two things keep another run's lines out. The file lives in Playwright's `outputDir`, which the
 * runner empties at the start of every run; and each line carries `run`, the RUNNER's pid (every
 * worker's parent), so a file that survived anyway — a different `--output`, a crashed cleanup — is
 * read as someone else's and ignored. A stale "match" would be a measurement no run made, which is
 * the direction this whole file exists to refuse.
 */
const VERDICT_LOG = path.resolve(__dirname, "..", "..", "test-results", "destructive-verdicts.jsonl");
const RUN_ID = process.ppid;

function record(v: Verdict): void {
	verdicts.push(v);
	try {
		mkdirSync(path.dirname(VERDICT_LOG), { recursive: true });
		appendFileSync(VERDICT_LOG, `${JSON.stringify({ run: RUN_ID, verdict: v })}\n`);
	} catch {
		// The in-memory copy still holds this worker's verdicts; losing the file costs only what the
		// file was added for — verdicts from before a restart — and the floor then names them.
	}
}

const OBSERVED: readonly Observed[] = ["confirmed", "missing", "inert", "undo", "not-measured", "errored"];
const VERDICT_KINDS: readonly Verdict["verdict"][] = ["match", "mismatch", "withheld", "errored"];

/** Narrow one parsed log line to a {@link Verdict} recorded by THIS run, or null. */
function thisRunsVerdict(line: unknown): Verdict | null {
	if (typeof line !== "object" || line === null || !("run" in line) || line.run !== RUN_ID) return null;
	if (!("verdict" in line)) return null;
	const v: unknown = line.verdict;
	if (typeof v !== "object" || v === null) return null;
	if (!("id" in v) || typeof v.id !== "string" || !("route" in v) || typeof v.route !== "string") return null;
	if (!("expected" in v) || typeof v.expected !== "string") return null;
	if (!("observed" in v) || !("verdict" in v)) return null;
	const observed = OBSERVED.find((o) => o === v.observed);
	const verdict = VERDICT_KINDS.find((k) => k === v.verdict);
	if (!observed || !verdict) return null;
	const reason = "reason" in v && typeof v.reason === "string" ? v.reason : undefined;
	return { id: v.id, route: v.route, expected: v.expected, observed, verdict, reason };
}

/**
 * The run's verdicts across every worker it used: the log, then this worker's memory, one per id
 * (the later write wins). Falls back to memory alone when the log cannot be read.
 */
function runVerdicts(): Verdict[] {
	const byId = new Map<string, Verdict>();
	try {
		for (const line of readFileSync(VERDICT_LOG, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const v = thisRunsVerdict(JSON.parse(line));
			if (v) byId.set(v.id, v);
		}
	} catch {
		// No log (nothing recorded yet, or unwritable) — memory is what there is.
	}
	for (const v of verdicts) byId.set(v.id, v);
	return [...byId.values()];
}

/** A reason is REQUIRED — "not measured" with no cause is the shape that reads as a pass. */
function withhold(entry: ControlEntry, reason: string): void {
	record({ id: entry.id, route: entry.route, expected: String(entry.status), observed: "not-measured", verdict: "withheld", reason });
}

// ── never press a confirm ───────────────────────────────────────────────────────────────────────

/**
 * Wrap a locator so that clicking it fails loudly. The destructive button is located so it can be
 * ASSERTED — its presence and its label are the evidence — and this makes "never pressed" a
 * property of the code rather than a promise in a comment.
 */
function assertNeverPressed(confirmButton: Locator, id: string): Locator {
	return new Proxy(confirmButton, {
		get(target, prop, receiver) {
			if (prop === "click" || prop === "dblclick" || prop === "press") {
				return () => {
					throw new Error(`${id}: this spec must NEVER activate a destructive confirmation. Only Cancel is ever pressed.`);
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
}

// ── observation 1: the request deny-list ────────────────────────────────────────────────────────

interface RequestWatch {
	stop: () => Request[];
}

/**
 * Record every non-GET request the page issues from now on. A Next server action posts to the
 * CURRENT url carrying a `Next-Action` header, so the mutation has no distinctive path of its own —
 * the method and the header are what identify it.
 */
function watchMutations(page: Page): RequestWatch {
	const seen: Request[] = [];
	const onRequest = (req: Request) => {
		const method = req.method();
		if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
		// Next's RSC and telemetry chatter is not a mutation.
		const url = req.url();
		if (/\/_next\/(static|image)\//.test(url)) return;
		seen.push(req);
	};
	page.on("request", onRequest);
	return {
		stop: () => {
			page.off("request", onRequest);
			return seen;
		},
	};
}

function describeRequests(reqs: Request[]): string {
	return reqs.map((r) => `${r.method()} ${new URL(r.url()).pathname}${r.headers()["next-action"] ? " [Next-Action]" : ""}`).join(", ");
}

// ── observation 2: the database fingerprint ─────────────────────────────────────────────────────

/**
 * Row counts across every public table.
 *
 * Table-agnostic on purpose: the registry does not record which table a control writes, and adding
 * that field would be a second list to keep in step by hand. Counting everything asks a broader
 * question — "did this click destroy ANY row" — which is the question the spec actually wants, and
 * it cannot go stale when a control starts writing somewhere new.
 */
async function fingerprint(): Promise<Map<string, number>> {
	const sql = db();
	const tables = await sql<{ table_name: string }[]>`
		SELECT table_name FROM information_schema.tables
		WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
		ORDER BY table_name`;
	const counts = new Map<string, number>();
	for (const { table_name } of tables) {
		// `sql.unsafe` is generic, so the row shape is DECLARED rather than cast. CLAUDE.md §6 bans
		// `as`, and the ban earns its keep here: the cast this replaced claimed `{ n: number }` of a
		// value the driver types as `Row & Iterable<Row>`, which is exactly the assertion a reader
		// cannot check and the compiler had already refused.
		const rows = await sql.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM public."${table_name}"`);
		counts.set(table_name, rows[0].n);
	}
	return counts;
}

/**
 * A content hash of one table's rows for one org — the "nothing was persisted" check for a
 * `confirm: staged` control.
 *
 * A staged control's save is an UPDATE in place (`updateChannel` rewrites a channel's `config`),
 * so {@link fingerprint}'s row counts are identical whether or not the change was saved, and its
 * mutation is a server action the request deny-list cannot attribute. Hashing every column of the
 * org's rows sees the update. Scoped to `org_id` so another org's writes cannot move it; the table
 * name comes from the registry and is checked against the catalogue before it is interpolated.
 * Returns `null` when the table has no such name or no `org_id` column — the caller treats that as
 * a finding, never as "unchanged". `rows` is returned so the caller can refuse an EMPTY scope: two
 * hashes of zero rows are equal whatever happened, which would make this check unable to fail.
 */
async function stagedContent(table: string, orgId: string): Promise<{ rows: number; hash: string } | null> {
	const sql = db();
	const cols = await sql<{ column_name: string }[]>`
		SELECT column_name FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = ${table} AND column_name = 'org_id'`;
	if (cols.length === 0) return null;
	const rows = await sql.unsafe<{ n: number; h: string }[]>(
		`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, E'\n' ORDER BY t::text), '')) AS h FROM public."${table}" t WHERE t.org_id = $1`,
		[orgId],
	);
	return { rows: rows[0].n, hash: rows[0].h };
}

/**
 * Tables the console's own BACKGROUND WORK grows while a dialog is open, with who grows them.
 *
 * The fingerprint is table-agnostic, so it also counts writes nobody clicked for. Measured on this
 * PR's gate runs: once the controls were actually reached, `jobs.cancel` and then
 * `runners.pool.delete` each failed with "Cancel was pressed and rows still moved: fleet_actions
 * 3→4, runner_bootstrap_tokens 3→4" — two different controls, the same two tables, the same +1. The
 * server log prints "hetzner: would create a runner" once a minute through the whole run: the fleet
 * scaler, which the seeded `fleet-pool` warm pool and the QUEUED `active-job` both give something to
 * answer, and whose pass writes a decision row and mints a bootstrap token (`lib/fleet/controller.ts`
 * → `mintBootstrapToken`; nothing else in the console inserts into either table but the runner
 * bootstrap API). A pass that lands inside a dialog's window is not the control mutating anything.
 *
 * Only GROWTH is excused, and only here. A destructive mutation removes rows, so a count that FALLS
 * in one of these tables still fails the control; what this cannot see is a control whose mutation
 * would INSERT into one of them — none in the registry does today, and the bound is stated rather
 * than implied.
 *
 * `fleet_leader` is the same scaler's LEASE row, and it moves once per console boot, not once per
 * pass (#5067). `lib/fleet/scaler.ts` starts its loop on a 60 s `setInterval` (a `wakeFleetScaler`
 * can bring the first pass forward), and that first pass's `tryBecomeFleetLeader`
 * (`lib/fleet/queue.ts`, the table's only writer; service role, no org) inserts the singleton; every
 * later tick renews it with an UPDATE, which a row count cannot see. Measured on
 * run 36055847035: `addons.remove` opened its dialog ~55–60 s after boot and failed with "Cancel was
 * pressed and rows still moved: fleet_leader 0→1". The CHECK on `singleton` pins the table to at most
 * one row, so the only growth this entry can ever excuse is that single 0→1 — and a fall to 0 still
 * fails. Waiting for the first tick before snapshotting was the alternative, and it is the weaker
 * one: it spends up to a minute of wall clock on every run to make a platform timer's schedule part
 * of the assertion, and it silently goes back to racing the day `TICK_INTERVAL_MS` changes.
 *
 * `rate_limit_buckets` is not background work but a READ's bookkeeping, and it is excused for the
 * same reason: a row there is a counter, never anything a control destroys or creates. Every Elench
 * drafts action — reads included — passes `runDraftGate` (lib/elench/draft-gate.ts), which counts a
 * hit with `checkRateLimit` in FIXED 1 s windows (`DRAFT_RATE_WINDOW_MS`), and a hit in a window with
 * no row yet INSERTS one (lib/rate-limit.ts). So any drafts read inside a dialog's window grows the
 * table by one. Measured on #5847's gate run 37917216923: `agent.thread.delete` failed with "Cancel
 * was pressed and rows still moved: rate_limit_buckets 34→35" — its confirm now asks
 * `countDraftsOfConversation` how many unsent messages the delete would discard (ADR 0001 §6.3), a
 * read the click starts by design — and `runners.remove` with "29→30" in the same run. That second
 * writer is INFERRED, not read off a row: the drafts root runs on every shell page and its store
 * calls `listDrafts` at load, on window focus and on `visibilitychange` (lib/stores/elench-drafts/
 * store.ts), and nothing else on the runners page reaches a 1 s limiter. Only
 * growth is excused; the reconcile loop's `rate-limit-sweep` DELETES expired buckets, so a fall can
 * still fail a run that lands on a sweep, exactly as before this entry.
 */
const AMBIENT_GROWTH: ReadonlyMap<string, string> = new Map([
	["fleet_actions", "the fleet scaler records each pass's decision (lib/fleet)"],
	["runner_bootstrap_tokens", "the fleet scaler mints a token for each runner it would create (lib/fleet)"],
	["fleet_leader", "the fleet scaler's first tick inserts its singleton leader lease, ~60 s after boot (lib/fleet)"],
	["rate_limit_buckets", "a rate-limited read (every Elench drafts action, 1 s windows) inserts a bucket row per new window (lib/rate-limit.ts)"],
]);

/**
 * Tables a BACKGROUND WORKER empties by design, with the worker — the mirror of {@link AMBIENT_GROWTH}.
 *
 * Only a FALL is excused here, and only for a table that no request a person can make deletes from.
 * Growth still fails the control, and for `authz_tuple_repair` growth is the strongest signal the
 * fingerprint has: its rows are written by triggers IN THE SAME TRANSACTION as a grant removal, a
 * role permission removal, a role delete, a new deny, a team membership change or a hierarchy edge
 * change (lib/db/programmables.sql, "Durable tuple repair"). A Cancel that let any of those through
 * grows this table, and that stays a failure.
 *
 * `authz_tuple_repair` — measured on release-gate run 53007656324 (attempt 1):
 * `audit-stream.destination.delete` failed with "Cancel was pressed and rows still moved:
 * authz_tuple_repair 3→0", on a PR that touched neither authz nor audit streams; the rerun passed.
 * The three rows are the fixture pass's own grant writes, which the triggers queue with
 * `next_attempt_at = now() + 1 minute`. The reconcile loop runs `drainTupleRepairs` every minute
 * (lib/reconcile/loop.ts → lib/authz/tuple-repair.ts), and with no ee/ OpenFGA store each row
 * succeeds on its first pass and is deleted — so the drain lands wherever that minute falls, here
 * inside a dialog's window. What makes a fall NEVER the control's doing, and what enforces it:
 *  · the worker's `delete from authz_tuple_repair where id = …` is the only delete of this table in
 *    the console's source, and the table has no foreign key, so no cascade reaches it
 *    (lib/db/schema/authz.ts);
 *  · the app role keeps NO privilege on it (`REVOKE ALL … FROM alethia_app`, programmables.sql) —
 *    the self-test "every AMBIENT_DRAIN table refuses the app role's DELETE" reads that off the
 *    live catalogue, so a grant that later gives the app role a way to delete these rows fails the
 *    gate instead of silently widening this exception.
 *
 * Excluding the table from the fingerprint was the alternative, and the weaker one: it would also
 * blind the run to the trigger-written growth above. Pausing the reconcile loop in the audit stack
 * was the other, and it changes what is under test — the alerts, sweeps and fleet passes the same
 * loop runs are part of the console the gate drives.
 *
 * No registry entry may DECLARE a table listed here or in {@link AMBIENT_GROWTH} (its
 * `staged.table`): an action that names a table as the one it changes cannot have that table's
 * movement excused. The self-test "an ambient table is never one an action declares" enforces it
 * against the real registry.
 */
const AMBIENT_DRAIN: ReadonlyMap<string, string> = new Map([
	["authz_tuple_repair", "the reconcile loop's tuple-repair pass deletes each repaired row, once a minute (lib/authz/tuple-repair.ts)"],
]);

function diffFingerprints(before: Map<string, number>, after: Map<string, number>): string[] {
	const moved: string[] = [];
	for (const [table, n] of before) {
		const m = after.get(table);
		if (m === undefined || m === n) continue;
		if (m > n && AMBIENT_GROWTH.has(table)) continue;
		if (m < n && AMBIENT_DRAIN.has(table)) continue;
		moved.push(`${table} ${n}→${m}`);
	}
	return moved;
}

// ── settling the snapshot: NARROWING the window the page's own writes can land in (#5639) ──────
//
// THE WRITER, INFERRED from the code — not observed in a run (see below). `account.delete` failed on #5636's first
// gate run (job 112906793672) with "authz_activity_log 15→16". `authz_activity_log` has exactly one
// insert path, `recordActivity` (lib/authz/activity.ts), and it is FIRE-AND-FORGET: `void
// getServiceDb().insert(…)`, so the row can commit after the request that caused it has answered. It
// is reached from `enforceDecision` for every DENIAL and every ALLOW whose action is not in
// `READ_ONLY` (`view`, `view_activity`, `view_alerts`), and from a handful of explicit governance
// writes (roles, grants, SSO) that no page load reaches.
//
// `account.delete` lives on `/[org]`, whose overview mounts `AlertsCard`
// (components/overview/alerts-card.tsx), which AT THE TIME called a `getAlertsBootstrap()` server
// action from a `useEffect` (since removed: the card reads the prefetched `overview.alerts` GET read,
// #6118, and the hub's bootstrap is gone, #6125) — a client-side server action that started AFTER
// `domcontentloaded`, i.e. while the reach chain was already clicking "Account menu" → "Account
// settings". That action authorized `view_alerts`
// (read-only, not recorded) and then calls `canManageAlerts`, which probes the capability with
// `getPdp().enforce(actor, "manage_alerts", …)` — ENFORCE, not `can` — so for the owner persona an
// allowed `manage_alerts` on `alert` is recorded on EVERY overview load (`enforceDecision` records an
// allow whose action is not READ_ONLY). That chain is the INFERRED source of the +1: it is the only
// path the code offers that writes this table on a plain `/[org]` load, but the row itself was never
// read. It is a product defect in its own right (a capability probe recorded as if the user had
// managed alerts) and is #5660; this spec's job is only to stop timing its assertion against it.
//
// The gate artifact did not keep the row, so its action/resource are not quoted from a run. The spec
// now prints the new rows itself (`activityRowsSince`) whenever `authz_activity_log` moves, so the next
// failure names its writer instead of leaving it to be deduced — and confirms or refutes the inference.
//
// THE MECHANISM. The before-snapshot used to be taken when the UI was ready — the reach chain's
// overlay waits, then a fixed 300 ms floor — which says nothing about the PAGE's own requests. Now
// both snapshots are taken when the page is quiet: no request the page started is still in flight
// (`trackInFlight`, installed before `goto`, so page-load requests are counted), and two fingerprints
// read across a quiet interval agree (`settledFingerprint`). The first half anchors the snapshot on
// the writer's REQUEST finishing; the second covers the fire-and-forget tail after it.
//
// THE RACE IS NARROWED, NOT CLOSED, and every comment that mentions it says so. `recordActivity`'s
// `void getServiceDb().insert(…)` ties the commit to nothing the browser can see — not to the HTTP
// response, not to anything after it. Network-idle plus the quiet-interval re-read bound the window;
// an insert that commits more than one quiet interval plus one full fingerprint scan after its request
// answered still lands inside it. What changed is what the bound is measured FROM: the writer's
// response, not an overlay mounting.
//
// WHAT THE SETTLE ABSORBS, and why that is this spec's model rather than a hole in it. The before-
// snapshot settles everything the page did up to the trigger click: page load, and every reach step —
// including OPENING the surface the trigger lives in (here, the Account settings dialog). A write
// caused by any of that is never charged to the control. That was already the model — the snapshot
// was always taken after the reach — the settle only stops a slow one from leaking into the window.
// What it does NOT absorb: the trigger click, the CONFIRMATION opening, and Cancel all happen after
// the before-snapshot, and the after-snapshot is settled too, so a fire-and-forget write any of those
// cause is waited FOR and counted. Opening the confirmation is part of the measured window.

/**
 * Request types that legitimately never finish, so "nothing in flight" must not wait on them.
 *
 * A STREAMING `fetch` is not in this list because it cannot be: at request time it is a `fetch` like
 * every server action, and excluding `fetch` would exclude the very request that wrote #5639's row.
 * It is handled by the bound instead — {@link SETTLE_IDLE_MS} is a TOTAL per snapshot, so one stream
 * that never finishes costs at most that once — and by naming it: whatever is still open is carried
 * into the Cancel failure (`describeSettle`), never dropped.
 */
const LONG_LIVED_REQUESTS: ReadonlySet<string> = new Set(["eventsource", "websocket"]);

/**
 * A `fetch` that ASKS for an event stream — the console's change stream (`/{org}/~/events`, #6115)
 * sends `Accept: text/event-stream` and stays open for the life of the page. It is told apart by that
 * request header, which no server action or read sends, rather than by its URL; its `?probe=1`
 * requests send no such header and are tracked like any other request.
 */
function isEventStreamFetch(req: Request): boolean {
	return (req.headers()["accept"] ?? "").includes("text/event-stream");
}

/**
 * The TOTAL time one snapshot spends waiting for the page's requests to finish, across all its
 * readings — not per reading, so a request that never finishes cannot multiply it by
 * {@link SETTLE_ROUNDS} and eat the test's budget. Past it, the snapshot proceeds and says so.
 */
const SETTLE_IDLE_MS = 5_000;

/** The interval two agreeing fingerprints must span — the bound on the fire-and-forget tail. */
const SETTLE_QUIET_MS = 250;

/** How many readings a snapshot takes before it reports the database as never having settled. */
const SETTLE_ROUNDS = 6;

interface InFlight {
	/** Resolves once nothing tracked is in flight, or after `timeoutMs`; returns what is still open. */
	idle: (timeoutMs: number) => Promise<string[]>;
	/** Stops listening. */
	dispose: () => void;
}

/**
 * Track every request the page starts until it finishes or fails. Installed BEFORE navigation, so a
 * request the page fires on mount — like the since-removed `getAlertsBootstrap` that wrote #5639's row — is counted even
 * when it starts while the reach chain is still clicking.
 */
function trackInFlight(page: Page): InFlight {
	const open = new Set<Request>();
	let waiters: Array<() => void> = [];
	const onRequest = (req: Request) => {
		if (LONG_LIVED_REQUESTS.has(req.resourceType()) || isEventStreamFetch(req)) return;
		open.add(req);
	};
	const onDone = (req: Request) => {
		if (!open.delete(req) || open.size > 0) return;
		const wake = waiters;
		waiters = [];
		for (const w of wake) w();
	};
	const dispose = () => {
		page.off("request", onRequest);
		page.off("requestfinished", onDone);
		page.off("requestfailed", onDone);
	};
	page.on("request", onRequest);
	page.on("requestfinished", onDone);
	page.on("requestfailed", onDone);
	// A test that THROWS between `goto` and its last snapshot never reaches an explicit dispose; the
	// page closing does it instead.
	page.once("close", dispose);
	return {
		idle: async (timeoutMs) => {
			if (open.size > 0) {
				await new Promise<void>((resolve) => {
					const done = () => {
						clearTimeout(timer);
						resolve();
					};
					const timer = setTimeout(() => {
						waiters = waiters.filter((w) => w !== done);
						resolve();
					}, timeoutMs);
					waiters.push(done);
				});
			}
			return [...open].map((r) => describeRequests([r]));
		},
		dispose,
	};
}

interface SettledFingerprint {
	counts: Map<string, number>;
	/** Requests still open when the last reading was taken — evidence, never silently dropped. */
	pending: string[];
	/** False when no two readings agreed within {@link SETTLE_ROUNDS}: the database never went quiet. */
	settled: boolean;
}

/**
 * A fingerprint taken once the page is QUIET: nothing it started is in flight, and two readings a
 * quiet interval apart agree (ambient growth excepted, exactly as the verdict excepts it). `read` is
 * injectable so the self-tests can drive the settle with a write they control.
 */
async function settledFingerprint(
	inFlight: InFlight,
	read: () => Promise<Map<string, number>> = fingerprint,
	quietMs = SETTLE_QUIET_MS,
	idleBudgetMs = SETTLE_IDLE_MS,
): Promise<SettledFingerprint> {
	const deadline = Date.now() + idleBudgetMs;
	const remaining = () => Math.max(0, deadline - Date.now());
	let pending = await inFlight.idle(remaining());
	let prev = await read();
	for (let round = 1; round < SETTLE_ROUNDS; round++) {
		await new Promise((resolve) => setTimeout(resolve, quietMs));
		pending = await inFlight.idle(remaining());
		const now = await read();
		if (diffFingerprints(prev, now).length === 0) return { counts: now, pending, settled: true };
		prev = now;
	}
	return { counts: prev, pending, settled: false };
}

/** The highest `authz_activity_log` id right now (0 when empty) — the mark `activityRowsSince` reads from. */
async function activityHighWater(): Promise<string> {
	const rows = await db()<{ id: string }[]>`SELECT coalesce(max(id), 0)::text AS id FROM authz_activity_log`;
	return rows[0]?.id ?? "0";
}

/** Every activity row written after `mark`, as `action resource → allow|deny` — the writer, named. */
async function activityRowsSince(mark: string): Promise<string[]> {
	const rows = await db()<{ action: string; resource_type: string; resource_id: string | null; decision: boolean; reason: string | null }[]>`
		SELECT action, resource_type, resource_id::text AS resource_id, decision, reason
		FROM authz_activity_log WHERE id > ${mark}::bigint ORDER BY id`;
	return rows.map(
		(r) => `${r.action} ${r.resource_type}${r.resource_id ? `:${r.resource_id}` : ""} → ${r.decision ? "allow" : "deny"}${r.reason ? ` (${r.reason})` : ""}`,
	);
}

/** The settle's own account of itself, appended to a Cancel failure so a moved row is never bare. */
function describeSettle(label: string, s: SettledFingerprint): string {
	const parts: string[] = [];
	if (!s.settled) parts.push(`the database never settled across ${SETTLE_ROUNDS} readings`);
	if (s.pending.length > 0) parts.push(`still in flight after the ${SETTLE_IDLE_MS} ms budget: ${s.pending.join(", ")}`);
	return parts.length > 0 ? ` [${label}: ${parts.join("; ")}]` : "";
}

// ── reaching a control ──────────────────────────────────────────────────────────────────────────

/**
 * Walk the entry's `reach` chain. Returns null with a reason when a step cannot be taken — a
 * control behind an opener that is not rendered is NOT MEASURED, not absent.
 */
async function walkReach(page: Page, entry: ControlEntry): Promise<string | null> {
	for (const step of entry.reach ?? []) {
		const [kind, nameRaw] = Object.entries(step)[0] ?? [];
		if (!kind || !nameRaw) continue;
		const name = String(nameRaw);
		try {
			if (kind === "section") {
				// A `section` is the LABELLED REGION holding the control, and in this console that
				// label is often not a heading. `SettingsDangerRow` (settings-ui.tsx:193) renders
				// its `title` as `<div className="… font-medium …">` with no role at all, so a
				// heading-only lookup withheld `org.delete` and `project.delete` — both of which
				// need no fixture and were the two controls this suite could otherwise have
				// measured on a bare org. Measured on run 34364283140: 0 of 46.
				//
				// So: heading first, because that is the correct markup and the one the console is
				// moving toward (CLAUDE.md §6 / SectionHeading); plain text second, because that is
				// what is there today. Falling back is not papering over the a11y gap — the gap is
				// reported separately — it is refusing to let this suite's denominator depend on it.
				const heading = page.getByRole("heading", { name: new RegExp(escapeRe(name), "i") }).first();
				const label = page.getByText(new RegExp(`^\\s*${escapeRe(name)}\\s*$`, "i")).first();
				const target = (await heading.count()) > 0 ? heading : label;
				await target.waitFor({ state: "visible", timeout: 8_000 });
				await target.scrollIntoViewIfNeeded();
				continue;
			}
			if (kind === "tab") {
				// A TAB is its own step kind, not one more role in the opener union below. That union
				// matches a SUBSTRING and takes the first match in document order, which is right for
				// a menu item named inside an open overlay and wrong for "Settings": the canvas
				// inspector is a docked rail, not an overlay, so an unscoped /settings/i would also
				// reach any button on the page whose name contains the word. A tab is matched by its
				// EXACT accessible name and its role, so it resolves to the tab or to nothing.
				// `canvas.delete-resource` needs it: the inspector's danger zone sits on its Settings
				// tab (node-inspector.tsx), and a card opens on Overview (or the kind's last tab).
				const tab = (await openOverlay(page)).getByRole("tab", { name, exact: true }).first();
				await tab.waitFor({ state: "visible", timeout: 8_000 });
				await tab.click({ timeout: 8_000 });
				await page.waitForTimeout(300);
				continue;
			}
			// menu / open / select all resolve to "activate the thing named, then wait for it".
			//
			// `option` is in the list because a rail row is not always a button: #4433 rebuilt the
			// alerts channel and policy rails as `role="listbox"` of `role="option"`, precisely so a
			// policy's rail row stops colliding by role with its "Used by" pill. A button-only
			// opener would withhold every `select:` control on that route and blame the fixture.
			//
			// ⚠ THE LOOKUP IS SCOPED TO AN OPEN OVERLAY WHEN ONE IS UP. The previous step usually
			// opened it — a menu, the node palette's `CommandDialog` — and the next step names
			// something inside it. Unscoped, `.first()` took whichever match came first in DOCUMENT
			// order, and since #4754 gave canvas cards `role="group"` + `aria-label`, `getByLabel`
			// resolved `{open: "Prometheus + Grafana"}` to the canvas card BEHIND the palette: an
			// element the modal overlay covers, so the click waited on actionability until the test
			// timeout ate it (addons.remove, 118s, no reason recorded).
			//
			// The scope is only as good as the PREVIOUS step's wait: `openOverlay` counts without
			// waiting, so an overlay still opening reads as "none" and the lookup falls back to the
			// page — the same collision, now clickable because nothing covers the card yet (#5631).
			// That is why an `open:` step ends by waiting for the overlay it opened, below.
			const root = await openOverlay(page);
			const named = new RegExp(escapeRe(name), "i");
			const loose = root
				.getByRole("button", { name: named })
				.or(root.getByRole("option", { name: named }))
				.or(root.getByRole("menuitem", { name: named }))
				.or(root.getByLabel(named))
				.first();
			await loose.waitFor({ state: "visible", timeout: 8_000 });
			// A control whose name IS the step's name beats one whose label merely CONTAINS it (#6119).
			// `{open: "Add"}` is the canvas toolbar's **Add** button; the case-insensitive substring also
			// matches the canvas card labelled "Add-on Prometheus + Grafana", which comes FIRST in
			// document order. While the card arrived after the board's own client fetch, `.first()` won
			// the race by accident; with the board's reads prefetched the card is on the first paint,
			// and the step clicked the card — opening its inspector, not the palette. Exact first, the
			// substring union only when nothing is named exactly (an option whose name carries more).
			const exact = root
				.getByRole("button", { name, exact: true })
				.or(root.getByRole("option", { name, exact: true }))
				.or(root.getByRole("menuitem", { name, exact: true }))
				.first();
			const opener = (await exact.isVisible()) ? exact : loose;
			// What was already up BEFORE the click, so the wait below can tell the overlay this click
			// opens from the one it was clicked inside.
			const seen = kind === "open" ? await visibleOverlays(page) : null;
			// An EXPLICIT timeout, same as the wait above. Without one the click inherits the test's
			// 120s budget, so a step that resolves to something un-clickable (covered, clipped by an
			// `overflow: clip` ancestor) hangs, times the test out and records NO verdict — where
			// the catch below would have withheld it WITH the step that could not be taken.
			try {
				await opener.click({ timeout: 8_000 });
				// The step's settle is a POSTCONDITION, not a sleep (#5631). A `menu:` step waits for its
				// menu (`openMenu` fails the step when none opens); an `open:` step waits, bounded, for
				// the overlay it opened — see `awaitNewOverlay` for why a fixed 300 ms let the NEXT
				// step's lookup fall back to the whole page and click the canvas card behind the palette.
				//
				// There is NO fixed floor after it any more. #5636 kept a 300 ms one because, without it,
				// `account.delete` failed on its first gate run (job 112906793672) with "Cancel was pressed
				// and rows still moved: authz_activity_log 15→16" — the overview's then `getAlertsBootstrap` (since
				// removed, #6125) recorded a `manage_alerts` row on every load, fire-and-forget, and the snapshot was racing
				// it. That race is now NARROWED where it belongs, at the SNAPSHOT (`settledFingerprint`,
				// #5639: network-idle plus a quiet-interval re-read; a write landing later than that is
				// still possible, see there), so a step's settle answers only "is the UI ready", and an
				// overlay that mounted answers that.
				//
				// What removing the floor changes, stated: EVERY multi-step reach now takes its next step
				// as soon as the overlay is up, 300 ms sooner than on dev. One green gate run backs that
				// (37694683768: 30 measured, 0 errored, the same verdicts as #5651's baseline). If a step
				// starts failing on an overlay that mounted but is not yet interactive, that is the cause
				// to suspect first — and the fix is a postcondition on that step, not the floor back.
				if (kind === "menu") await openMenu(page, opener);
				else if (seen) await awaitNewOverlay(page, seen);
			} finally {
				await seen?.dispose().catch(() => {});
			}
		} catch (err) {
			await attachReachEvidence(page, entry.id, `${kind}: ${name}`);
			// A step that failed for a reason we MEASURED says it. Everything else — a locator that
			// never went visible, a click that timed out — keeps the generic sentence, because the
			// exception carries no observation worth relaying.
			const why = err instanceof ReachStepFailed ? ` — ${err.message}` : "";
			return `reach step {${kind}: "${name}"} could not be taken on ${entry.route}${why}`;
		}
	}
	return null;
}

/** How many times a `menu:` step clicks a trigger that has not opened a menu. */
const MENU_OPEN_ATTEMPTS = 3;

/**
 * A reach step that could not be taken, for a reason the run OBSERVED.
 *
 * `walkReach`'s catch says "could not be taken" and nothing else, which is right for an exception
 * that carries no observation — a locator that never went visible, a click that timed out. When the
 * step failed on something the step itself measured, that measurement is the finding, so it is
 * carried here and appended to the reason.
 */
class ReachStepFailed extends Error {}

/** Is a menu open on the page right now? The one question `openMenu` and the withhold both ask. */
function openMenuLocator(page: Page): Locator {
	return page.locator('[role="menu"]:visible').first();
}

/**
 * A `menu:` step's POSTCONDITION: a menu is open. Not "the trigger says it is".
 *
 * ── WHY THE TRIGGER'S OWN WORD IS NOT ENOUGH (#4852) ────────────────────────────────────────────
 *
 * The first version of this (#4855) read the trigger's `aria-expanded` and re-clicked while it said
 * the string "false". Everything else — "true", the attribute absent, the attribute UNREADABLE —
 * was treated as "opened", and the function never failed the step. That leaves two holes, and
 * `members.suspend` withheld on promotion job 105748557794 through one of them:
 *
 *   · `getAttribute` on an element React has just replaced REJECTS, the read was caught into `null`,
 *     and `null` is not `"false"`, so the loop returned as though the menu were up. A re-render
 *     around the click therefore looked identical to a successful open.
 *   · A menu that opened and was then dropped by a LATER re-render was never looked at again. The
 *     check ran once, immediately after the click; `resolveTrigger` then waited 8s for an item that
 *     no longer existed and withheld with "not rendered … for this persona" — a sentence about the
 *     PERSONA, and the persona had nothing to do with it.
 *
 * What job 105748557794 licenses, and it is a deduction rather than a guess: `members-table.tsx`
 * renders `Suspend` for EXACTLY the rows whose trigger is named "Manage member …" — the same
 * condition (`kind === "member"`, not `owner`, not `suspended`) decides both — so a reach that took
 * `{menu: "Manage member"}` cannot have opened a menu without `Suspend` in it. The item was absent
 * for the full 8s settle, while `members.remove` (the item BESIDE it in that same menu) and
 * `members.reactivate` were measured on the same page in the same run. So the menu was not open
 * when the item was read. Which of the two holes it went through is not recorded — the job kept no
 * trace of the page — and both are closed here.
 *
 * ── WHAT THIS ASKS INSTEAD ──────────────────────────────────────────────────────────────────────
 *
 * Is a `[role="menu"]` visible? Every `menu:` step in `destructive-actions.yaml` opens a Base UI
 * `Menu.Trigger`, whose popup carries `role="menu"` (`packages/ui/src/dropdown-menu.tsx` →
 * `@base-ui/react/menu`), so the menu itself can answer, and an unreadable trigger no
 * longer counts as a yes.
 *
 * The re-click keeps its old licence, and the reason is unchanged: only an explicit
 * `aria-expanded="false"` is positive evidence that the click did nothing. A trigger with no
 * `aria-expanded` — or one that says "true" while no popup is up — is left alone, because a second
 * click on it could close what the first one opened.
 *
 * And it now FAILS the step. A `menu:` step that opened no menu was never taken, and saying so is
 * the difference between a finding that names itself and one that blames the persona.
 */
async function openMenu(page: Page, trigger: Locator): Promise<void> {
	const menu = openMenuLocator(page);
	const isUp = (): Promise<boolean> => menu.waitFor({ state: "visible", timeout: 2_000 }).then(() => true).catch(() => false);
	// null when the trigger cannot be read — including when an open modal menu has hidden the page
	// behind it from the accessibility tree, and when a re-render has replaced the element.
	const expanded = (): Promise<string | null> => trigger.getAttribute("aria-expanded", { timeout: 1_000 }).catch(() => null);
	// `walkReach` has already clicked once.
	let clicks = 1;
	for (let attempt = 1; attempt <= MENU_OPEN_ATTEMPTS; attempt++) {
		if (await isUp()) return;
		if ((await expanded()) !== "false" || attempt === MENU_OPEN_ATTEMPTS) break;
		await trigger.click({ timeout: 8_000 }).catch(() => {});
		clicks++;
	}
	if (await menu.isVisible().catch(() => false)) return;
	throw new ReachStepFailed(`the trigger was clicked ${clicks} time(s) and no menu opened`);
}

/**
 * Say so when the item is missing because the MENU is shut, rather than because the persona cannot
 * see it.
 *
 * `resolveTrigger` reads the whole page and reports what it found there: "not rendered … for this
 * persona". For a control behind a `menu:` step that sentence is only true while the menu is open,
 * and a menu can be dropped by a re-render between `walkReach` returning and the count being taken
 * — after every check `openMenu` can make. The two are different findings with different fixes, so
 * they get different words; the observation comes first and the amendment is appended, never
 * substituted, because what the run SAW is still that the item was not on the page.
 *
 * Evidence for this path is attached by the caller, `resolveAfterReach`, through
 * `attachTriggerEvidence` — for every reached control withheld "not rendered", of which a lost menu
 * is one case (#5631; it used to be attached here, and only here). The reason is unchanged: a
 * withheld control fails no test, so Playwright keeps nothing, and #4852 spent two PRs on a cause
 * nobody could look at.
 */
async function amendForClosedMenu(page: Page, entry: ControlEntry, reason: string): Promise<string> {
	const step = [...(entry.reach ?? [])].reverse().find((s) => typeof s.menu === "string");
	if (!step?.menu || !reason.includes("is not rendered")) return reason;
	if (await openMenuLocator(page).isVisible().catch(() => false)) return reason;
	return `${reason} — and no menu was open when the item was read, so the menu opened by {menu: "${step.menu}"} was lost between the reach and the count; the item's absence says nothing about the persona`;
}

/** How many times the reach is re-walked when the menu holding the control was lost before the count. */
const REACH_REWALK_ATTEMPTS = 2;

/**
 * Was the control's MENU lost, rather than the control never offered? True only when the entry's
 * LAST reach step is a `menu:` step (so the control lives inside that menu), the count found
 * nothing, and no menu is open now. A chain that ends in some other step legitimately closes its
 * menu on the way (`{menu: "More"}, {open: "Environment settings"}`), so a shut menu there is not a
 * loss, and re-walking it would re-click an `open:` step.
 */
async function lostTheControlsMenu(page: Page, entry: ControlEntry, reason: string): Promise<boolean> {
	const last = entry.reach?.at(-1);
	if (typeof last?.menu !== "string" || !reason.includes("is not rendered")) return false;
	return !(await openMenuLocator(page).isVisible().catch(() => false));
}

/**
 * `resolveTrigger`, with the one retry a LOST MENU licenses.
 *
 * A row menu can be torn down by a re-render between `walkReach` opening it and the item being
 * counted (#5023: `members-table.tsx` rebuilt its cell components on every render, so a refetch
 * remounted the cell and shut the menu). The item's absence then says nothing about the persona,
 * and the fix is to open the menu again — the thing a person would do. So when the count withholds
 * "not rendered" AND `lostTheControlsMenu` says the menu is gone, the reach is re-walked (at most
 * `REACH_REWALK_ATTEMPTS` times) and the count taken again. A re-walk that cannot be taken stops the
 * retries at once and its reason is appended.
 *
 * Only then is the verdict withheld, with `amendForClosedMenu`'s reason unchanged at its head: the
 * retry buys a measurement when the loss was transient and changes nothing when it persists. It
 * never turns a withhold into a pass by itself — a locator comes back only from a count of one.
 */
async function resolveAfterReach(page: Page, entry: ControlEntry, where: string, settleMs = 8_000): Promise<Resolution> {
	let resolved = await resolveTrigger(page, entry, where, settleMs);
	let rewalks = 0;
	let rewalkFailure: string | null = null;
	while ("withhold" in resolved && rewalks < REACH_REWALK_ATTEMPTS && (await lostTheControlsMenu(page, entry, resolved.withhold))) {
		rewalks++;
		rewalkFailure = await walkReach(page, entry);
		if (rewalkFailure) break;
		resolved = await resolveTrigger(page, entry, where, settleMs);
	}
	if ("locator" in resolved) return resolved;
	const amended = await amendForClosedMenu(page, entry, resolved.withhold);
	const retried =
		rewalks === 0
			? null
			: rewalkFailure
				? `the reach was re-walked ${rewalks} time(s) and the last re-walk could not be taken: ${rewalkFailure}`
				: `the reach was re-walked ${rewalks} time(s) and the item was still not on the page`;
	const withhold = retried ? `${amended} (${retried})` : amended;
	await attachTriggerEvidence(page, entry, withhold);
	return { withhold };
}

/**
 * Attach what the page looked like when a control was withheld as NOT RENDERED after its reach
 * chain was walked successfully (#5631).
 *
 * {@link attachReachEvidence} covers a reach STEP that failed. This is the other way a reached
 * control is lost: every step "succeeds" and the trigger count is 0. `addons.remove` withheld
 * exactly so on run 37640391109, and the artifact held nothing about what had rendered — so whether
 * the reach had clicked the palette's option or the canvas card behind it could only be inferred.
 *
 * Only for an entry WITH a reach chain: a control with none withholds "not rendered" against the
 * route itself, which is a fixture question its own reason already names. Distinct file names from
 * `reach-*`, because a failed re-walk attaches those too. Best effort, like its sibling — a capture
 * that fails never changes the verdict.
 */
async function attachTriggerEvidence(page: Page, entry: ControlEntry, reason: string): Promise<void> {
	if ((entry.reach ?? []).length === 0 || !reason.includes("is not rendered")) return;
	try {
		const info = test.info();
		await info.attach(`trigger-${entry.id}.png`, { body: await page.screenshot({ timeout: 5_000 }), contentType: "image/png" });
		const tree = await page.locator("body").ariaSnapshot({ timeout: 5_000 });
		await info.attach(`trigger-${entry.id}.aria.yml`, { body: `# reach taken; withheld: ${reason}\n${tree}`, contentType: "text/plain" });
	} catch {
		// No evidence is still a withheld verdict with its reason; the capture is a diagnostic.
	}
}

/**
 * Attach what the page looked like when a reach step could not be taken: a screenshot and the
 * accessibility tree of the scope the step searched.
 *
 * A withheld control does not fail its test, so Playwright keeps no screenshot or error context
 * for it. The only record is the reason string, and "could not be taken" says which step failed
 * but not what was there instead. `canvas.delete-resource` failed on two consecutive runs
 * (35362045227 on `open: Danger zone`, 35367271014 on `tab: Settings`) with no way to tell whether
 * the inspector had opened at all (#4800). Attachments are written into the HTML report, which the
 * leg uploads. Best effort: evidence that cannot be captured never changes the verdict.
 */
async function attachReachEvidence(page: Page, id: string, step: string): Promise<void> {
	try {
		const info = test.info();
		await info.attach(`reach-${id}.png`, { body: await page.screenshot({ timeout: 5_000 }), contentType: "image/png" });
		const root = await openOverlay(page);
		const tree = await (root === page ? page.locator("body") : root).ariaSnapshot({ timeout: 5_000 });
		await info.attach(`reach-${id}.aria.yml`, { body: `# step {${step}} could not be taken\n${tree}`, contentType: "text/plain" });
	} catch {
		// No evidence is still a withheld verdict with its reason; the capture is a diagnostic.
	}
}

/**
 * The topmost open overlay — a dialog or a menu — or the page when none is up.
 *
 * Only surfaces that COVER the page count. A `role="listbox"` is deliberately not one: the alerts
 * rails are always-visible listboxes (#4433), so treating one as an overlay would scope a first
 * step to a rail it has nothing to do with. The LAST match is taken because a portal-mounted
 * overlay opened later is appended later.
 */
async function openOverlay(page: Page): Promise<Page | Locator> {
	const overlay = page.locator(OVERLAY_ROLES.map((role) => `[role="${role}"]:visible`).join(", ")).last();
	return (await overlay.count()) > 0 ? overlay : page;
}

/** The roles that make a surface an OVERLAY for {@link openOverlay} and {@link awaitNewOverlay} — one list, so the two cannot disagree. */
const OVERLAY_ROLES: readonly string[] = ["dialog", "alertdialog", "menu"];

/**
 * How long an `open:` step waits for the overlay its click may have opened.
 *
 * An `open:` step does not declare what it opens, and the console gives no signal to read: the
 * canvas toolbar's **Add** is a plain `<Button onClick={() => setPaletteOpen(true)}>` with no
 * `aria-haspopup`. Some opens raise an overlay (the node palette, a sheet), others expand a section
 * in place (`{open: "Danger zone"}`) and never will. So the wait is BOUNDED and its expiry is not a
 * failure — a step that opened no overlay is still taken, and its only cost is this bound, paid
 * once per such step. 3 s is ten times the 300 ms that was being missed.
 */
const OVERLAY_OPEN_WAIT_MS = 3_000;

/** The overlays visible right now, as element handles — the "before" an `open:` click is compared against. */
async function visibleOverlays(page: Page): Promise<JSHandle<Element[]>> {
	return page.evaluateHandle((roles) => {
		const shown = (el: Element): boolean => {
			const box = el.getBoundingClientRect();
			return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
		};
		return [...document.querySelectorAll(roles.map((r) => `[role="${r}"]`).join(", "))].filter(shown);
	}, [...OVERLAY_ROLES]);
}

/**
 * Wait, bounded, for an overlay that was NOT up before the `open:` click — the one the click opened.
 *
 * ── WHY (#5631) ─────────────────────────────────────────────────────────────────────────────────
 *
 * `addons.remove` reaches through `[{open: "Add"}, {open: "Prometheus + Grafana"}]`. The second
 * step's lookup is scoped by {@link openOverlay} to the open overlay — but `openOverlay` counts
 * WITHOUT waiting, and the walker used to give the first click a fixed 300 ms. If the node palette
 * was not up by then, the scope fell back to the whole page, where `getByLabel` also matches the
 * canvas add-on card carrying the same label (the collision `walkReach`'s ⚠ describes). That card
 * is visible and clickable while no modal covers it, so the step was "taken" against the wrong
 * element; the palette then opened over the page, and `{button: "Remove"}` counted 0 for the full
 * settle. Run 37640391109 withheld exactly that, in 10.6 s against ~3 s on green runs. That this is
 * what happened there is INFERRED from the code and the timing — the run attached nothing (which
 * is the other half of #5631) — but the race is real in the code either way.
 *
 * ── WHAT IT ASKS ────────────────────────────────────────────────────────────────────────────────
 *
 * Is an overlay visible that is not one of `seen`? IDENTITY, not a count: `{menu: "More"}, {open:
 * "Environment settings"}` closes one overlay as it opens another, so the count does not move. A
 * visible overlay that was already up (the step was clicked INSIDE it) is not what this waits for.
 * Expiry returns quietly — see {@link OVERLAY_OPEN_WAIT_MS} — so the bound costs time, never a
 * verdict.
 */
async function awaitNewOverlay(page: Page, seen: JSHandle<Element[]>, timeout = OVERLAY_OPEN_WAIT_MS): Promise<boolean> {
	return page
		.waitForFunction(
			({ roles, before }) => {
				const shown = (el: Element): boolean => {
					const box = el.getBoundingClientRect();
					return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
				};
				return [...document.querySelectorAll(roles.map((r) => `[role="${r}"]`).join(", "))].some((el) => shown(el) && !before.includes(el));
			},
			{ roles: [...OVERLAY_ROLES], before: seen },
			{ timeout },
		)
		.then(() => true)
		.catch(() => false);
}

/** Everything the spec treats as a confirmation dialog — one selector, so the snapshot and the lookup cannot disagree. */
const DIALOG_SELECTOR = '[data-slot="alert-dialog-content"], [role="alertdialog"], [role="dialog"]';

/** The confirmation-dialog candidates visible right now, as element handles — the "before" a trigger click is compared against. */
async function visibleDialogs(page: Page): Promise<JSHandle<Element[]>> {
	return page.evaluateHandle((sel) => {
		const shown = (el: Element): boolean => {
			const box = el.getBoundingClientRect();
			return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
		};
		return [...document.querySelectorAll(sel)].filter(shown);
	}, DIALOG_SELECTOR);
}

/**
 * The dialog the trigger click OPENED, pinned — or null when the click opened none.
 *
 * ── WHY (#5640) ─────────────────────────────────────────────────────────────────────────────────
 *
 * The lookup used to be `page.locator(DIALOG_SELECTOR).first()`, and a selector list resolves in
 * DOCUMENT order, not in the order the selectors are written. `agent.thread.delete`'s trigger sits
 * in the thread rail INSIDE the assistant modal (`role="dialog"`), and the confirmation it opens is
 * a portal appended after it. So `.first()` was the modal: the run reached the control, the click
 * opened "Delete Audit chat?", and the spec then looked for "Delete chat" inside the HOST — which
 * is `aria-hidden` while the confirmation is up — and failed with no verdict recorded (run
 * 37678527100).
 *
 * The same `.first()` also made "a dialog appeared" TRUE BEFORE THE CLICK whenever the reach chain
 * left a dialog open (`account.delete`, `teams.member.remove`, `env.destroy`, `addons.remove`, and
 * now `agent.thread.delete`): a trigger inside a dialog whose click opened nothing would have read
 * as confirmed. So the old lookup is NOT kept as a fallback. No new dialog means none appeared.
 *
 * ── WHAT IT ASKS ────────────────────────────────────────────────────────────────────────────────
 *
 * Is a dialog visible that was not one of `before`? IDENTITY, as {@link awaitNewOverlay} asks it.
 * The LAST new one in document order wins, because a nested confirmation is appended after its
 * host. It is pinned by id via {@link pinDialog}, and by a marker attribute when it has no id.
 *
 * ⚠ A confirmation that re-renders INSIDE its host element (same node, new content) is not new by
 * identity, so it reads as "none appeared" — a mismatch, loud, never a silent pass. None of the
 * registry's confirmations has that shape today: each is its own `ConfirmDialog` / dialog root.
 */
async function confirmationDialog(page: Page, before: JSHandle<Element[]>): Promise<Locator | null> {
	const found = await page.evaluate(
		({ sel, seen, mark }) => {
			const shown = (el: Element): boolean => {
				const box = el.getBoundingClientRect();
				return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
			};
			document.querySelectorAll(`[${mark}]`).forEach((el) => el.removeAttribute(mark));
			const fresh = [...document.querySelectorAll(sel)].filter((el) => shown(el) && !seen.includes(el));
			const last = fresh[fresh.length - 1];
			if (!last) return false;
			// Marked rather than addressed by index: an index into the selector list moves when the host
			// re-opens after Cancel (`manage-team-dialog.tsx` closes while its confirmation is up).
			last.setAttribute(mark, "");
			return true;
		},
		{ sel: DIALOG_SELECTOR, seen: before, mark: CONFIRMATION_MARK },
	);
	return found ? pinDialog(page, page.locator(`[${CONFIRMATION_MARK}]`)) : null;
}

/** The attribute {@link confirmationDialog} puts on the dialog it chose, so the choice survives DOM changes. */
const CONFIRMATION_MARK = "data-destructive-audit-confirmation";

/** How long after the trigger click the confirmation is given to mount before it is looked for. */
const CONFIRMATION_SETTLE_MS = 500;

/**
 * Click the trigger and return the confirmation the click OPENED, or null — the snapshot, the click
 * and the lookup as ONE seam, which the control loop calls and the self-tests drive (#5659, A3).
 *
 * The ORDER is the function, and each half has a way to be wrong that no other self-test sees:
 *
 *  · The snapshot is taken BEFORE the click. Taken after it, the confirmation is already in the
 *    "before" set, so every confirmation reads as "none appeared" — a mismatch on every entry, or,
 *    for a `none` control, a dialog that appeared and was never counted.
 *  · The lookup is {@link confirmationDialog}'s identity rule. `page.locator(DIALOG_SELECTOR).first()`
 *    answers with whichever dialog comes first in DOCUMENT order — the host the trigger lives in, for
 *    every entry whose reach leaves a dialog open — and makes "a dialog appeared" true before the
 *    click has done anything.
 *
 * The control loop calls nothing else between the reach and the verdict to click or to look for a
 * dialog; the self-test "the control loop clicks through `clickForConfirmation`" reads that off the
 * loop's source, so an inlined sequence that bypasses this seam fails rather than going unexercised.
 */
async function clickForConfirmation(page: Page, trigger: Locator, settleMs = CONFIRMATION_SETTLE_MS): Promise<Locator | null> {
	const before = await visibleDialogs(page);
	try {
		await trigger.click();
		await page.waitForTimeout(settleMs);
		return await confirmationDialog(page, before);
	} finally {
		await before.dispose().catch(() => {});
	}
}

/**
 * Measure a `confirm: undo` control: the click has already fired, so press the entry's undo chord
 * and check that the thing it removed is back.
 *
 * For this shape the undo IS the confirmation, so a restore counts as `confirmed`, the status the
 * registry records, and no restore counts as `missing`. The branch used to set `observed = "undo"`
 * without pressing anything. No registry status is "undo", so `canvas.delete-resource` failed as a
 * mismatch on the first run that reached it (35370286589, #4800). A label that no status can equal
 * is not a measurement.
 *
 * "Back" is the element the chain's first `select:` step clicked. That step named the thing the
 * control acts on, and it is the only name the entry gives it. An entry with no `select:` step
 * cannot be checked this way, and it is `missing` with the reason in the assertion message.
 *
 * An action that changes its subject's state instead of removing it (a rule turned off) names
 * `undo.shows`: the name its button carries while it holds. That button must appear after the
 * click and be gone after the chord.
 */
async function observeUndo(page: Page, entry: ControlEntry): Promise<Observed> {
	const shows = entry.undo?.shows;
	if (shows && shows.length > 0) {
		// A state change, not a removal: the label that exists only while the action holds must
		// APPEAR (the click did something), and must be GONE after the chord (it was taken back at
		// the server, since the label is drawn from the refetched row). A label that was already
		// there before the click never leaves, so stale state fails here rather than passing.
		// The subject is a control (a routing-map rule node is a button), asked for by role.
		const marked = page.getByRole("button", { name: new RegExp(shows.map(escapeRe).join(".*")) });
		const held = await marked.first().waitFor({ state: "visible", timeout: 10_000 }).then(() => true).catch(() => false);
		if (!held) return "missing";
		await page.keyboard.press(entry.undo?.shortcut ?? "ControlOrMeta+Z");
		const reversed = await expect(marked).toHaveCount(0, { timeout: 10_000 }).then(() => true).catch(() => false);
		return reversed ? "confirmed" : "missing";
	}
	const subject = (entry.reach ?? []).map((step) => step.select).find((name): name is string => typeof name === "string");
	if (!subject) return "missing";
	const node = page.getByLabel(new RegExp(escapeRe(subject), "i")).first();
	// The removal itself is part of the evidence: a click that removed nothing leaves nothing to undo.
	const removed = await node.waitFor({ state: "detached", timeout: 5_000 }).then(() => true).catch(() => false);
	if (!removed) return "missing";
	await page.keyboard.press(entry.undo?.shortcut ?? "ControlOrMeta+Z");
	const restored = await node.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false);
	return restored ? "confirmed" : "missing";
}

/** How long a toggle is given to show its new state once the click has fired. */
const TOGGLE_FLIP_MS = 10_000;

/**
 * Measure a `confirm: toggle` control (#10094, rung 0): a switch that runs at once and reverses in
 * place. The click has already fired, and the switch's `aria-checked` was read before it.
 *
 * The switch is held to what makes "no dialog" safe: a dialog must NOT have opened (one that did is
 * `confirmed` in the old sense, and the registry is stale); the state must flip, or the click did
 * nothing; and a second click must flip it back, or the control is not its own undo. Afterwards the
 * caller requires the org's row counts unchanged, so the round trip left nothing behind that it can
 * see. What it cannot see is the bound every count has: an update in place, here the flag itself.
 */
async function observeToggle(trigger: Locator, checkedBefore: string | null, dialogAppeared: boolean, entry: ControlEntry): Promise<Observed> {
	expect(dialogAppeared, `${entry.id}: the registry says this switch runs at once (\`confirm: toggle\`), and a dialog opened — flip the entry, or remove the dialog`).toBe(false);
	expect(checkedBefore, `${entry.id}: a toggle is a switch, and the control has no aria-checked to read`).not.toBeNull();
	const flipped = checkedBefore === "true" ? "false" : "true";
	const moved = await expect(trigger)
		.toHaveAttribute("aria-checked", flipped, { timeout: TOGGLE_FLIP_MS })
		.then(() => true)
		.catch(() => false);
	if (!moved) return "missing";
	await trigger.click();
	const back = await expect(trigger)
		.toHaveAttribute("aria-checked", String(checkedBefore), { timeout: TOGGLE_FLIP_MS })
		.then(() => true)
		.catch(() => false);
	return back ? "confirmed" : "missing";
}

/**
 * Measure a `confirm: staged` control: the click has already fired, and all it may have done is
 * stage the change in an edit draft.
 *
 * The draft's save bar IS the confirmation, so it is held to what a dialog is held to: the button
 * that decides (`staged.save`) must appear and is ASSERTED, never pressed; the way out
 * (`staged.discard`) is the one button pressed, and the control must come back — a discard that
 * does not restore what was staged is no way out at all. The "nothing was persisted" half is
 * {@link stagedContent}, taken by the caller before the click and after this returns — NOT the row
 * fingerprint, which counts rows and so cannot see the in-place update a staged save performs.
 * `recipients-editor.tsx`'s chip is the first entry of this shape (#4939).
 */
async function observeStaged(page: Page, entry: ControlEntry, trigger: Locator): Promise<Observed> {
	const save = entry.staged?.save;
	const discard = entry.staged?.discard;
	if (!save || !discard || discard.length === 0) return "missing";
	const saveButton = assertNeverPressed(page.getByRole("button", { name: controlNameMatcher(save) }).first(), entry.id);
	const staged = await saveButton.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false);
	if (!staged) return "missing";
	// The way out, pressed in order: a draft in a dialog asks once more before it drops what was
	// staged ("Cancel", then the discard question's "Discard"). Every step must be there.
	for (const step of typeof discard === "string" ? [discard] : discard) {
		const button = page.getByRole("button", { name: controlNameMatcher(step) }).first();
		const present = await button.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false);
		if (!present) return "missing";
		await button.click();
	}
	const barGone = await saveButton.waitFor({ state: "hidden", timeout: 5_000 }).then(() => true).catch(() => false);
	// A save bar beside the page restores the control in place. A draft held in a dialog
	// (`closes: true`) is dropped whole: the dialog, its Save and the staged control all go, and the
	// content hash the caller takes after this is what proves nothing was persisted.
	const restored = String(entry.staged?.closes) === "true"
		? await trigger.waitFor({ state: "hidden", timeout: 5_000 }).then(() => true).catch(() => false)
		: await trigger.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false);
	return restored && barGone ? "confirmed" : "missing";
}

/** How long a typed confirmation is given to render its field — `env.destroy` looks the environment up first. */
const TYPED_FIELD_WAIT_MS = 10_000;

/** How long a keystroke is given to reach the destructive button before its state is read. */
const TYPED_SETTLE_MS = 300;

/**
 * A value that is NOT the subject but is as close to it as a slip of the hand: same length, last
 * character changed. A prefix would also do; this one also fails a gate that compares lengths.
 */
function nearMiss(subject: string): string {
	return `${subject.slice(0, -1)}${subject.endsWith("x") ? "y" : "x"}`;
}

/**
 * Prove a `confirm: typed` dialog's gate: its destructive button enables ONLY once the subject's
 * exact name is typed (#7210). Throws on the first step that does not hold.
 *
 * "Disabled when the dialog opens" is not that proof. `env.destroy`'s button is also disabled while
 * the environment lookup loads, so that check passed with no typed field at all. Each step below
 * closes one way the weaker check is satisfied by something that is not the gate:
 *
 *  1. The typed field is present (waited for — the loading state has no field), and it is the ONLY
 *     field, so what is typed goes where the gate reads.
 *  2. The subject is read off the field's own label — the monospace name both typed dialogs show
 *     (`ConfirmAction`'s `TypedConfirmation`, `destroy-environment-dialog.tsx`'s `CascadeConfirm`).
 *     A label that names none fails here: the instrument cannot type what it cannot read.
 *  3. Before anything is typed, the button is disabled — a plain confirmation fails here.
 *  4. A near miss typed, still disabled — a gate that opens on ANY input fails here.
 *  5. The exact subject typed, ENABLED — a button disabled for some other reason (loading, a
 *     permission, a gate nobody can satisfy) fails here, which step 3 alone could never see.
 *
 * Nothing is submitted: `fill` types without pressing Enter, and `confirmButton` arrives wrapped in
 * {@link assertNeverPressed}. The caller then presses Cancel exactly as for every other dialog.
 * The self-tests "a typed gate …" drive this function against planted dialogs in every direction.
 */
async function proveTypedGate(
	dialog: Locator,
	confirmButton: Locator,
	id: string,
	{ fieldWaitMs = TYPED_FIELD_WAIT_MS, settleMs = TYPED_SETTLE_MS }: { fieldWaitMs?: number; settleMs?: number } = {},
): Promise<void> {
	const fields = dialog.getByRole("textbox");
	await expect(fields.first(), `${id}: \`confirm: typed\` — no typed field appeared in the dialog within ${fieldWaitMs}ms; a disabled button with nothing to type into is not a typed confirmation`).toBeVisible({
		timeout: fieldWaitMs,
	});
	await expect(fields, `${id}: \`confirm: typed\` — the dialog has more than one field, so which one the gate reads is ambiguous`).toHaveCount(1);
	const field = fields.first();
	const subject = await field.evaluate((el) => {
		const label = el instanceof HTMLInputElement ? el.labels?.[0] : undefined;
		return label?.querySelector(".font-mono")?.textContent?.trim() ?? "";
	});
	expect(subject, `${id}: \`confirm: typed\` — the field's label names no subject (no monospace name inside the <label>), so there is nothing to type`).not.toBe("");

	await dialog.page().waitForTimeout(settleMs);
	expect(await confirmButton.isDisabled(), `${id}: \`confirm: typed\` — the destructive button is enabled before anything is typed`).toBe(true);

	const wrong = nearMiss(subject);
	await field.fill(wrong);
	await dialog.page().waitForTimeout(settleMs);
	expect(await confirmButton.isDisabled(), `${id}: \`confirm: typed\` — the destructive button enabled on "${wrong}", which is not the subject "${subject}"`).toBe(true);

	await field.fill(subject);
	await expect(confirmButton, `${id}: \`confirm: typed\` — "${subject}" was typed exactly and the destructive button stayed disabled; it is disabled for some reason other than the typed gate`).toBeEnabled({
		timeout: 5_000,
	});
}

/**
 * The dialog `dialog` resolves to NOW, as a locator that keeps naming that one element.
 *
 * `teams.member.remove` needs this (#4800). Its confirmation replaces the Manage members dialog,
 * which returns once the confirmation is answered (manage-team-dialog.tsx: `open={open &&
 * pendingRemoval === null}`). The unpinned `.first()` therefore resolved to the returning team
 * dialog and reported "Cancel should close the dialog" against a confirmation that had closed (run
 * 35367271014). Pinning keeps the failure it exists for: a Cancel that leaves THIS confirmation up
 * still fails.
 *
 * It pins by the element's `id`, which base-ui gives every popup. With no id, it returns the
 * lazy locator unchanged, which is the old behaviour.
 */
async function pinDialog(page: Page, dialog: Locator): Promise<Locator> {
	const id = await dialog.getAttribute("id").catch(() => null);
	return id ? page.locator(`[id="${id.replace(/["\\]/g, "\\$&")}"]`) : dialog;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The roles the registry is allowed to name.
 *
 * The ledger is DATA — a YAML file a person edits — so its `role` arrives as an unconstrained
 * string, and `getByRole` takes a union. Narrowing against this list rather than casting is what
 * turns a typo into a recorded finding: an unknown role withholds the control WITH its reason,
 * where a cast would have thrown mid-test or, worse, silently matched nothing.
 *
 * It holds exactly what the ledger uses today (`button`, `menuitem`, `switch`) plus the roles a
 * destructive trigger could plausibly take next. Extend it when a control needs one; the failure
 * when you have not is legible.
 */
const CONTROL_ROLES = ["button", "menuitem", "switch", "link", "tab", "option", "checkbox", "radio", "menuitemcheckbox"] as const;

type ControlRole = (typeof CONTROL_ROLES)[number];

function asControlRole(role: string | undefined): ControlRole | null {
	return CONTROL_ROLES.find((r): r is ControlRole => r === role) ?? null;
}

/**
 * The candidate set for the trigger, by accessible role + name — never a CSS class, per the field
 * contract.
 *
 * It returns the locator UNNARROWED. That is the whole point: a `.first()` here would make
 * `resolveTrigger`'s ambiguity check structurally unable to fire, because a `.first()` locator
 * resolves to at most one element and `count()` can then only be 0 or 1. It was written that way,
 * under a comment describing the hazard it caused (#4639), and the audit resolved every collision
 * by document order for as long as it stood. Narrowing is a DECISION, and it belongs where the
 * decision is made.
 */
function triggerCandidates(page: Page, entry: ControlEntry): { locator: Locator } | { problem: string } {
	const role = asControlRole(entry.control?.role);
	const name = entry.control?.name;
	if (!entry.control?.role || !name) return { problem: "the entry declares no `control` role+name, so there is nothing to activate" };
	if (!role) {
		return {
			problem: `the entry names role "${entry.control.role}", which is not one of ${CONTROL_ROLES.join(", ")}. Either the role is a typo or a destructive control has taken a new shape — add it to CONTROL_ROLES.`,
		};
	}
	// A name carrying a `<placeholder>` is a template; match its literal prefix.
	const literal = name.split("<")[0].trim();
	return { locator: page.getByRole(role, { name: controlNameMatcher(literal || name) }) };
}

/**
 * The accessible-name matcher for a registry `control.name`: a case-insensitive SUBSTRING that may
 * not end in the middle of a word.
 *
 * A substring, because a template's literal prefix must match the rendered name ("Delete" in
 * "Delete production"). Not mid-word, because a bare substring made `{button: "Suspend"}` match
 * the row trigger "Manage suspended member …" as well as the bulk bar's Suspend — two candidates,
 * so `members.bulk-suspend` was withheld as ambiguous on every run. The guard applies only when the
 * name ends in a word character; a name ending in punctuation already delimits itself.
 */
function controlNameMatcher(name: string): RegExp {
	return new RegExp(`${escapeRe(name)}${/\w$/.test(name) ? "(?!\\w)" : ""}`, "i");
}

/** The single control to drive, or the reason no verdict can be attributed to any of them. */
type Resolution = { locator: Locator } | { withhold: string };

/**
 * Turn the candidate set into ONE control, or into a withheld verdict with its reason.
 *
 * AMBIGUITY IS A FINDING, NOT A COIN FLIP.
 *
 * `.first()` picks one of N identically-named controls and records the verdict against whichever it
 * happened to be — a true assertion about the wrong control, which is worse than no assertion
 * because it reads as measured. The settings pages make this concrete: `SettingsDangerRow` names
 * every destructive button just "Delete" and puts the thing being deleted in an unassociated
 * `<div>`, so two danger rows on one page are two identical buttons.
 *
 * After `reach` has run, more than one match means the entry's reach did not narrow to a single
 * control — that is a defect in the registry entry, or in the product's naming, and either way it
 * must be reported rather than guessed past. So `.first()` is applied HERE and only once
 * `matches === 1` has been established, which makes it a no-op on a set of one rather than a choice
 * between N.
 *
 * ⚠ WHAT IS COUNTED IS THE ACCESSIBILITY TREE, AND THE COUNT COMES BEFORE THE VISIBILITY GATE.
 * Both halves are measured rather than assumed, because the first draft of this comment asserted the
 * opposite of the first half and passed every test and linter — which is the defect class this unit
 * exists to close, committed inside the fix for it.
 *
 *  · `getByRole` defaults to `includeHidden: false`, so a duplicate hidden by `hidden`,
 *    `display:none`, `visibility:hidden` or `aria-hidden` is NOT a candidate (measured: 2 in the DOM,
 *    `count()` 1). That is the behaviour to want. The persona cannot activate such a control, so no
 *    verdict could be mis-attributed to it, and counting it would withhold a perfectly measurable
 *    control on every page carrying a closed menu with a "Delete" item in it — mass false ambiguity,
 *    which costs exactly what #4646 is about.
 *  · A match that IS in the tree but that `isVisible()` rejects — a zero-box control — is counted
 *    (measured: `count()` 2, `first().isVisible()` false). Hence the order: gate on visibility first
 *    and that duplicate silently drops out, leaving `.first()` to pick the survivor and report a
 *    verdict as though the name were unambiguous. Counting first names the collision instead.
 *
 * Driven in all five directions by the self-tests at the foot of this file: 0 matches, 1 match, 2
 * identically-named controls, a hidden duplicate (not ambiguity), and a zero-box duplicate
 * (ambiguity). The ⚠ above is a claim about behaviour, and an unasserted claim is what #4639 is.
 */
async function resolveTrigger(page: Page, entry: ControlEntry, where: string, settleMs = 8_000): Promise<Resolution> {
	const candidates = triggerCandidates(page, entry);
	if ("problem" in candidates) return { withhold: candidates.problem };
	// WAIT FOR THE FIRST CANDIDATE BEFORE COUNTING. `count()` does not wait, and a control with no
	// `reach` step is counted straight after `goto(…, "domcontentloaded")` — before a client-fetched
	// page has rendered anything. The billing panel, the runner list and the job page all fetch
	// their state in an effect, so `billing.subscription.cancel`, `runners.remove` and `jobs.cancel`
	// were each counted against a skeleton in under a second and withheld as "not rendered" with
	// their fixtures seeded. A timeout here is not a failure: the count below then reads 0 and the
	// verdict is withheld with that reason, exactly as before — it just stops being a race.
	await candidates.locator.first().waitFor({ state: "attached", timeout: settleMs }).catch(() => {});
	const matches = await candidates.locator.count();
	const named = `the trigger {${entry.control?.role}: "${entry.control?.name}"}`;
	if (matches === 0) return { withhold: `${named} is not rendered at ${where} for this persona` };
	if (matches > 1) {
		return {
			withhold:
				`${named} matches ${matches} controls at ${where} after its reach chain — ` +
				"ambiguous, so no verdict can be attributed. Narrow the entry's `reach`, or give the control an accessible name that distinguishes it.",
		};
	}
	const locator = candidates.locator.first();
	if (!(await locator.isVisible().catch(() => false))) {
		return { withhold: `${named} is not rendered at ${where} for this persona` };
	}
	return { locator };
}

// ── the suite ───────────────────────────────────────────────────────────────────────────────────

let contextOnce: Promise<AuditContext> | null = null;

/**
 * What the fixture pass achieved, or null until it has run.
 *
 * Read by `withholdWithFixture` below so a control whose ROW was never written says so. Before this,
 * every such control withheld with "the trigger is not rendered … for this persona" — which is true,
 * and is not the whole truth: the trigger is absent because the row it acts on does not exist, and
 * those are different findings with different fixes (#4458).
 */
let fixtureReport: FixtureSeedReport | null = null;

/**
 * Withhold, naming the FIXTURE when the fixture is what is missing.
 *
 * The page-level reason comes first because it is what the run observed; the fixture reason is
 * appended because it is what has to change. Both, never one: a control can be un-rendered for a
 * reason that has nothing to do with its fixture (a reach step that cannot resolve, a persona that
 * cannot see the page), and replacing the observation with a guess about the cause is the
 * mis-attribution this file's header calls the repo's most expensive recurring defect.
 */
/**
 * The id of ANOTHER registry entry driven by the very same trigger — same route, same reach chain,
 * same control — or null when this entry's trigger is its own.
 *
 * Two entries share a trigger when one button opens different confirmations depending on the data
 * behind it: `env.destroy` and `env.destroy.cascade` are one Destroy button, and which dialog it
 * opens depends on whether a live environment is placed on the cluster (#5261). For such an entry
 * a reachable trigger proves nothing about its fixture — the click opens the sibling's dialog — so
 * an unseedable fixture must withhold it BEFORE the click rather than fail it on the wrong dialog.
 */
function sharedTriggerSibling(entry: ControlEntry): string | null {
	const key = (e: ControlEntry) => JSON.stringify([e.route, e.reach ?? [], e.control ?? {}]);
	const mine = key(entry);
	return CONTROLS.find((other) => other.id !== entry.id && key(other) === mine)?.id ?? null;
}

function withholdWithFixture(entry: ControlEntry, observed: string): void {
	const fixture = fixtureSeedFailureReason(entry, fixtureReport);
	withhold(entry, fixture ? `${observed} — ${fixture}` : observed);
}

/**
 * The audit context — the org, its owner, and the rows the parameterised routes need.
 *
 * Established LAZILY, on the first control test that needs it, rather than in a file-level
 * `beforeAll`. Two reasons, and the second is why it changed:
 *
 *  1. A `beforeAll` that throws makes every test in the file fail with the hook's error, which says
 *     nothing about any individual control. Reached from the test body, the same failure is recorded
 *     as a withheld verdict WITH ITS REASON on each control — the distinction this file's header
 *     calls the repo's most expensive recurring defect.
 *  2. A file-level hook runs for EVERY test in the file, including the self-tests at the foot of
 *     this one. Those drive `resolveTrigger` against `page.setContent()` markup and need no app, no
 *     database and no seeded org; a hook that reaches for all three would make the instrument's own
 *     test depend on the environment it exists to keep honest.
 *
 * It restores before it seeds, so a WORKER RESTART reuses the previous worker's rows instead of
 * writing a second set (see `context.ts` — a single timeout discards the worker, and `beforeAll`
 * ran again in the fresh one).
 */
function auditContext(browser: Browser): Promise<AuditContext> {
	contextOnce ??= (async () => {
		const page = await browser.newPage();
		try {
			const orgSlug = await resolveOrgSlug(page);
			const ctx: AuditContext = { orgSlug, owner: await resolveOwner(orgSlug) };
			restoreContext(ctx);
			if (!ctx.projectSlug) {
				await seedRouteFixtures(ctx);
				saveContext(ctx);
			}
			// THE FIXTURE PASS. It runs on every worker, not only the one that seeded the project:
			// `seedDestructiveFixtures` keeps its own per-org marker of what it already wrote, so a
			// worker restart re-reads that rather than writing a second copy of every row. It never
			// throws — a seeder that fails is recorded against ITS fixture and withholds only the
			// controls that declare it.
			fixtureReport = await seedDestructiveFixtures(ctx);
			return ctx;
		} finally {
			await page.close();
		}
	})();
	return contextOnce;
}

for (const entry of CONTROLS) {
	test(`${entry.id} — declares ${entry.confirm ?? "none"} (${entry.status})`, async ({ page, browser }) => {
		const routeRecord = consoleRoutes().routes.find((r) => r.route === entry.route);
		if (!routeRecord) {
			withhold(entry, `the manifest has no route ${entry.route} — the control's page moved or was removed`);
			return;
		}

		let ctx: AuditContext;
		try {
			ctx = await auditContext(browser);
		} catch (err) {
			withhold(entry, `the audit context could not be established: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}

		let url: string;
		try {
			url = materialize(routeRecord, ctx);
		} catch (err) {
			withhold(entry, `route could not be materialised: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}

		// A trigger shared with another entry opens whichever dialog the DATA selects, so reaching it
		// says nothing about this entry's fixture. Unseedable means the click would open the
		// sibling's confirmation — withheld with the fixture's reason, never failed on the wrong one.
		const sibling = sharedTriggerSibling(entry);
		if (sibling && entry.fixture && UNSEEDABLE.has(entry.fixture)) {
			withholdWithFixture(entry, `its trigger is also \`${sibling}\`'s, and which dialog it opens depends on the row its fixture would write`);
			return;
		}

		// Installed before `goto`, so the requests the page fires on load are the ones the snapshot waits
		// out (#5639) — see `settledFingerprint`.
		const inFlight = trackInFlight(page);
		await page.goto(url, { waitUntil: "domcontentloaded" });
		// VISIBLE IS NOT INTERACTIVE (e2e/helpers/hydration.ts, #5786). A page whose reads are prefetched
		// paints its rows in the server's HTML, and a reach step clicked on that markup before React owns
		// it is DROPPED — the step reads as taken and the control it should have opened never mounts.
		// Measured on release-gate run 52983170988 (attempt 1): `connectors.disconnect.api-key` clicked
		// the Cloudflare row 375 ms after navigating (73 ms click) where the four connector entries before
		// it clicked at 430–520 ms (170–200 ms clicks); no manage window opened, and
		// "Disconnect Cloudflare" was withheld as "not rendered … for this persona". So no step is taken
		// until every control the page painted has hydrated.
		await untilPageHydrated(page);

		const reachFailure = await walkReach(page, entry);
		if (reachFailure) {
			inFlight.dispose();
			withholdWithFixture(entry, reachFailure);
			return;
		}

		// A menu lost between the reach and the count is re-opened (bounded) before anything is
		// withheld — see `resolveAfterReach`.
		const resolved = await resolveAfterReach(page, entry, url);
		if ("withhold" in resolved) {
			inFlight.dispose();
			withholdWithFixture(entry, resolved.withhold);
			return;
		}
		const trigger = resolved.locator;

		// ── both observations start BEFORE the click, once the page has gone quiet (#5639) — which
		// narrows, and does not close, the window a fire-and-forget write of its own can land in.
		const settledBefore = await settledFingerprint(inFlight);
		const before = settledBefore.counts;
		const activityMark = await activityHighWater();
		// A staged control's save updates in place, which the row counts cannot see; its table is
		// hashed as well. A registry entry that names no table is a finding, not a skipped check.
		const stagedTable = entry.confirm === "staged" ? entry.staged?.table : undefined;
		if (entry.confirm === "staged") {
			expect(stagedTable, `${entry.id}: a \`confirm: staged\` entry must name \`staged.table\` — without it nothing can see the in-place save`).toBeTruthy();
		}
		const stagedBefore = stagedTable ? await stagedContent(stagedTable, ctx.owner.orgId) : null;
		if (stagedTable) {
			expect(stagedBefore, `${entry.id}: \`staged.table: ${stagedTable}\` is not a public table with an org_id column`).not.toBeNull();
			expect(stagedBefore?.rows ?? 0, `${entry.id}: the org has no \`${stagedTable}\` rows, so the content hash cannot see a save — the fixture is not in the audit org`).toBeGreaterThan(0);
		}
		const watch = watchMutations(page);

		// A dialog APPEARED only if the click opened one: a dialog already up (the modal or sheet the
		// reach chain left open) is the trigger's host, not its confirmation (#5640: the thread rail is
		// inside the assistant modal). The snapshot, the click and the lookup are ONE seam so the
		// self-tests drive this exact sequence — see `clickForConfirmation`. There is no fallback
		// locator: with nothing new, there is no dialog to read.
		// A toggle's state is read BEFORE the click, so the flip and the flip back can be required.
		const checkedBefore = entry.confirm === "toggle" ? await trigger.getAttribute("aria-checked") : null;
		const opened = await clickForConfirmation(page, trigger);
		const dialogAppeared = opened !== null;

		// `typed` is a dialog too — the destroy-class one, whose destructive button is disabled until
		// the subject's name is typed (#6830). It is measured exactly as the other two, plus the proof
		// of that gate (`proveTypedGate`, #7210).
		const expectsDialog = entry.confirm === "alert-dialog" || entry.confirm === "confirm-dialog" || entry.confirm === "typed";
		let observed: Observed;

		if (expectsDialog) {
			if (!opened) {
				const requests = watch.stop();
				record({ id: entry.id, route: entry.route, expected: String(entry.status), observed: "missing", verdict: "mismatch", reason: "no confirmation appeared" });
				expect(dialogAppeared, `${entry.id}: the registry says this control confirms with a ${entry.confirm}, and no dialog appeared. Requests seen: ${describeRequests(requests) || "none"}`).toBe(true);
				return;
			}
			const dialog = opened;
			// The destructive button is ASSERTED, never activated.
			if (entry.confirm_action) {
				const confirmButton = assertNeverPressed(dialog.getByRole("button", { name: new RegExp(escapeRe(entry.confirm_action), "i") }).first(), entry.id);
				await expect(confirmButton, `${entry.id}: the dialog should offer "${entry.confirm_action}"`).toBeVisible();
				// Disabled-on-open cannot tell "disabled until typed" from "disabled while loading", so the
				// gate is driven: nothing typed, a near miss, the exact name — then Cancel below, as for
				// every dialog. The button is never pressed. The census cannot see any of this.
				if (entry.confirm === "typed") {
					await proveTypedGate(dialog, confirmButton, entry.id);
				}
			}
			if (entry.dialog_title) {
				const literal = entry.dialog_title.split("<")[0].trim();
				if (literal) {
					await expect(dialog, `${entry.id}: a renamed dialog is a finding, not a pass — expected a title beginning "${literal}"`).toContainText(new RegExp(escapeRe(literal), "i"));
				}
			}
			// The ONLY button this file ever presses inside a dialog.
			const cancel = dialog
				.getByRole("button", {
					name: entry.cancel_action
						? new RegExp(`^${escapeRe(entry.cancel_action)}$`, "i")
						: /^(cancel|no|keep|nevermind|never mind)\b/i,
				})
				.first();
			await expect(cancel, `${entry.id}: a confirmation with no way out is worse than none`).toBeVisible();
			// Pinned BEFORE the click, so after Cancel it cannot re-resolve to a DIFFERENT dialog.
			// `confirmationDialog` already pinned it by id; pinning twice is a no-op.
			const confirmation = await pinDialog(page, dialog);
			await cancel.click();
			await expect(confirmation, `${entry.id}: Cancel should close the dialog`).toBeHidden({ timeout: 5_000 });
			observed = "confirmed";
		} else if (entry.confirm === "undo") {
			observed = await observeUndo(page, entry);
		} else if (entry.confirm === "staged") {
			observed = await observeStaged(page, entry, trigger);
		} else if (entry.confirm === "toggle") {
			observed = await observeToggle(trigger, checkedBefore, dialogAppeared, entry);
		} else {
			// `none` / `popover`: the registry records that a bare click fires. The spec asserts the
			// RECORDED state — a dialog appearing here is stale evidence, and the lane that added it
			// must flip the entry in the same PR. It is a finding either way, never a silent pass.
			//
			// It is asserted WITHOUT clicking: the trigger was already activated above, and for a
			// `none` control that click is the mutation. That is why the two observations below are
			// read but not required to be empty for this branch — see the verdict.
			observed = dialogAppeared ? "confirmed" : entry.status === "inert" ? "inert" : "missing";
		}

		const requests = watch.stop();
		// Settled the same way as `before`: a fire-and-forget write the CLICK caused is waited FOR, so it
		// is counted rather than missed — the settle makes this assertion stricter, never looser.
		const settledAfter = await settledFingerprint(inFlight);
		inFlight.dispose();
		const after = settledAfter.counts;
		const moved = diffFingerprints(before, after);

		// A staged control's way out was pressed exactly as a dialog's Cancel is. Its "nothing was
		// persisted" half is the content hash of `staged.table` — the save is an update in place,
		// which the row counts below cannot see. The counts still run, for anything else it moved.
		if (stagedTable) {
			const stagedAfter = await stagedContent(stagedTable, ctx.owner.orgId);
			expect(stagedAfter?.hash, `${entry.id}: Discard was pressed and the org's \`${stagedTable}\` rows still changed — the staged edit was persisted before Save`).toBe(stagedBefore?.hash);
		}
		// A toggle's round trip ends where it started, so it is held to the same "no row moved" as a
		// cancelled dialog: the counts see an insert or a delete the pause or the resume left behind.
		// The activity log is the exception the toggle is ALLOWED — each flip records itself through
		// `recordActivity` (lib/audit-stream/destinations.ts) — so it is the one table not required to
		// stand still for this shape.
		if (entry.confirm === "toggle") {
			const unexpected = moved.filter((m) => !m.startsWith("authz_activity_log "));
			expect(unexpected, `${entry.id}: the switch was flipped and flipped back, and rows still moved: ${unexpected.join(", ")}`).toEqual([]);
		}
		if (expectsDialog || entry.confirm === "staged") {
			// ── WHAT EACH OBSERVATION CAN AND CANNOT PROVE ──────────────────────────────────
			//
			// The header comment used to claim these were two independent proofs of "nothing
			// mutated". The first run showed that to be an overclaim, and the retraction is worth
			// stating precisely because the shape is this repo's most expensive defect: an
			// assertion that is true about the wrong thing.
			//
			// A Next server action POSTs to the CURRENT url carrying an opaque action id in
			// `Next-Action` — the action's NAME is nowhere in the request. So "a POST happened
			// while the dialog was open" does not mean "this control's mutation fired": measured on
			// run 34368830312, `project.delete` produced SIX such POSTs to `…/settings/general`
			// from the page's own unrelated work, and the assertion failed on all of them.
			//
			// So the deny-list asserts ONLY where the request can be attributed to this entry's
			// mutation — the bare-fetch shape (`<path> <VERB>`), where the path IS the identifier.
			// For a server action it is recorded as evidence and not asserted on, because an
			// unattributable request is not evidence about THIS control.
			//
			// The DATABASE FINGERPRINT carries the assertion in every other case. It is not
			// complete either, and the bound is stated rather than implied: it counts rows, so it
			// sees an insert or a delete and CANNOT see an update in place — a mutation like
			// `setMemberSuspended` that flips a column would pass it. That is a real gap, and the
			// honest answer is that this suite proves "no row was created or destroyed", not
			// "nothing happened at all".
			const mutating = requests.filter((r) => r.method() !== "GET");
			const fetchShape = entry.mutation.match(/^(\S+)\s+(DELETE|PUT|POST)$/);
			if (fetchShape) {
				const attributable = mutating.filter((r) => new URL(r.url()).pathname.includes(fetchShape[1]) && r.method() === fetchShape[2]);
				expect(
					attributable.length,
					`${entry.id}: \`${entry.mutation}\` was issued while the confirmation was open and Cancel was pressed — the mutation fired before the user agreed. ${describeRequests(attributable)}`,
				).toBe(0);
			}
			// A moved activity log names its rows, so the writer is read off the failure, not deduced.
			const activity = moved.some((m) => m.startsWith("authz_activity_log ")) ? ` — new authz_activity_log rows: ${(await activityRowsSince(activityMark)).join("; ")}` : "";
			const settle = describeSettle("before", settledBefore) + describeSettle("after", settledAfter);
			expect(moved, `${entry.id}: Cancel was pressed and rows still moved: ${moved.join(", ")}${activity}${settle}`).toEqual([]);
		}

		record({
			id: entry.id,
			route: entry.route,
			expected: String(entry.status),
			observed,
			verdict: observed === entry.status ? "match" : "mismatch",
			reason: observed === entry.status ? undefined : `the registry records "${entry.status}" and the run observed "${observed}"`,
		});

		expect(
			observed,
			`${entry.id}: the registry records "${entry.status}" but the run observed "${observed}". ` +
				(observed === "confirmed"
					? "A confirmation now exists where the ledger says there is none — the lane that added it must flip this entry in the same PR (the registry header states this)."
					: "The confirmation the ledger promises is not there."),
		).toBe(entry.status);
	});
}

// ── the report, and the guard on its own emptiness ──────────────────────────────────────────────

test.afterAll(async () => {
	const dir = path.resolve(__dirname, "..", "..", "test-results");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

	// RECONCILE, so the ledger's own arithmetic holds. A test that THREW — a failed assertion, a
	// timeout — never reaches its `record()`, so it is neither measured nor withheld: it is absent,
	// and the report silently describes fewer controls than exist. Measured on run 34368830312,
	// which printed "0 of 46 controls measured, 44 withheld" — the missing 2 are exactly the two
	// that failed, and the two numbers not summing to 46 is the only thing that said so.
	//
	// An absent row and a withheld one are different findings, so they get different words rather
	// than a shared silence.
	//
	// The reconciled rows go into a LOCAL list, never through `record()`: this hook also runs in a
	// worker torn down mid-file, where every control it has not reached yet is "absent", and writing
	// those to the run's log would put an `errored` row in front of the real verdict still to come.
	const all = runVerdicts();
	const seen = new Set(all.map((v) => v.id));
	for (const c of CONTROLS) {
		if (seen.has(c.id)) continue;
		all.push({
			id: c.id,
			route: c.route,
			expected: String(c.status),
			observed: "errored",
			verdict: "errored",
			reason: "the test threw before recording a verdict — see this control's failure in the run log",
		});
	}

	const measured = all.filter((v) => v.verdict === "match" || v.verdict === "mismatch").length;
	writeFileSync(
		path.join(dir, "destructive.json"),
		`${JSON.stringify(
			{
				generatedAt: new Date().toISOString(),
				ledgerCount: CONTROLS.length,
				measured,
				withheld: all.filter((v) => v.verdict === "withheld").length,
				errored: all.filter((v) => v.verdict === "errored").length,
				controls: all,
			},
			null,
			2,
		)}\n`,
	);
	await closeDb();
});

/**
 * Which entries the run OWED a measurement, given the registry and what this spec can seed.
 *
 * An entry is owed when the registry records `confirmed` — the claim that a confirmation exists —
 * AND its fixture is one `seedRouteFixtures` writes. `missing` and `inert` are recorded DEFECTS, not
 * claims, so withholding on one is honest.
 */
function owedIds(controls: ControlEntry[], seedable: ReadonlySet<string>, unreached: ReadonlyMap<string, string>): string[] {
	return controls.filter((c) => c.status === "confirmed" && seedable.has(String(c.fixture)) && !unreached.has(c.id)).map((c) => c.id);
}

/**
 * Everything wrong with this run's coverage, as a list of findings. Empty means the floor held.
 *
 * A PURE function of the registry and the verdicts — no page, no database, no clock — so the floor
 * itself can be driven in both directions by the self-tests at the foot of this file. A floor that
 * can only be exercised by a full gate run is a floor nobody can show is working, and #4646 is what
 * that costs.
 *
 * It returns findings rather than asserting, and each finding NAMES AN ID. The constant it replaces
 * compared two integers, so its failure message could say "only 1 of 47 were driven" and could not
 * say WHICH — and a count is the one thing a reader cannot act on.
 */
function owedFindings(
	controls: ControlEntry[],
	vs: Verdict[],
	seedable: ReadonlySet<string>,
	unreached: ReadonlyMap<string, string>,
): string[] {
	const byId = new Map(vs.map((v) => [v.id, v]));
	const measured = (id: string): boolean => {
		const v = byId.get(id);
		return v?.verdict === "match" || v?.verdict === "mismatch";
	};
	const findings: string[] = [];

	// ── direction 1: an owed control that was not driven. The defect #4646 records.
	for (const id of owedIds(controls, seedable, unreached)) {
		const v = byId.get(id);
		if (measured(id)) continue;
		findings.push(
			`${id}: the registry records "confirmed" and its fixture is seedable, so this run owed a measurement — ` +
				`it ${v ? `${v.verdict}: ${v.reason ?? "no reason recorded"}` : "recorded no verdict at all"}. ` +
				"A confirmation nothing opened is the registry asserting what no run has established.",
		);
	}

	// ── direction 2: the ledger and the seedable set may not OUTLIVE their subjects.
	for (const [id, why] of unreached) {
		const entry = controls.find((c) => c.id === id);
		if (!entry) {
			findings.push(`UNREACHED names "${id}", which is not in the registry — delete the line, or fix the id.`);
			continue;
		}
		if (entry.status !== "confirmed" || !seedable.has(String(entry.fixture))) {
			findings.push(
				`UNREACHED names "${id}", which is already excluded from what the run owes (status "${entry.status}", fixture "${entry.fixture}") — ` +
					"the line suppresses nothing and must go, or it will hide a real finding when that changes.",
			);
			continue;
		}
		if (measured(id)) {
			findings.push(`UNREACHED names "${id}" and the run MEASURED it — delete the line. It reads: ${why}`);
		}
	}

	// ── direction 3: the seedable set may not UNDERSTATE the run either.
	//
	// Without this, `SEEDABLE_FIXTURES` could be emptied and every finding above would disappear —
	// the cheapest escape from a red floor would be to deepen the defect. A fixture the run reached
	// but the set does not name is a fixture that must be added, so the floor rises on its own as
	// #4458 wires seeders, rather than waiting for someone to remember to raise it.
	const understated = new Set<string>();
	for (const c of controls) {
		if (c.status !== "confirmed" || seedable.has(String(c.fixture))) continue;
		if (measured(c.id)) understated.add(String(c.fixture));
	}
	for (const fixture of understated) {
		findings.push(
			`the run MEASURED a control whose fixture "${fixture}" is not in SEEDABLE_FIXTURES — the set understates what this ` +
				"spec can reach, so the floor is lower than the truth. Add it.",
		);
	}
	return findings;
}

// ⚠ THE TITLE IS A BASELINE KEY. `apps/console/e2e/gate-baseline.json` records this test by name,
// and `scripts/e2e-ratchet.mjs` rule 4 fails the leg on "baseline names a test the run lacks" — a
// rename is indistinguishable from a deletion there. What this test ASKS changed; what it is CALLED
// must not, unless the baseline moves in the same commit.
test("the run measured something — a withheld verdict is not a pass", async () => {
	// Read across WORKERS, not from this one's memory — see `VERDICT_LOG`.
	const recorded = runVerdicts();
	const measured = recorded.filter((v) => v.verdict === "match" || v.verdict === "mismatch").length;
	const withheld = recorded.filter((v) => v.verdict === "withheld");
	const errored = recorded.filter((v) => v.verdict === "errored");
	const summary = withheld.map((v) => `  · ${v.id}: ${v.reason}`).join("\n");
	const owed = owedIds(CONTROLS, SEEDABLE_FIXTURES, UNREACHED);
	// Printed on every run, pass or fail. The three counts MUST sum to the ledger — if they do not, a
	// control went unrecorded, which is the failure the reconciliation above exists to make
	// impossible to miss. `owed` is printed beside them because the interesting number is no longer
	// how many ran, it is how many SHOULD have.
	console.log(
		`destructive: ${measured} measured, ${withheld.length} withheld, ${errored.length} errored ` +
			`= ${measured + withheld.length + errored.length} of ${CONTROLS.length} in the ledger; ` +
			`${owed.length} owed (${owed.join(", ") || "none"}), ${UNREACHED.size} declared unreached.\n${summary}`,
	);
	const findings = owedFindings(CONTROLS, recorded, SEEDABLE_FIXTURES, UNREACHED);
	// The findings are PRINTED in the message, not counted. A boolean assertion about a structure
	// that does not show the structure when it fails sends the reader back to the run log.
	expect(findings, `the run did not establish what the registry claims:\n${findings.map((f) => `  · ${f}`).join("\n")}\n\nwithheld:\n${summary}`).toEqual([]);
});

// ── the instrument's own test ───────────────────────────────────────────────────────────────────
//
// `resolveTrigger` is the step that decides whether a control was MEASURED or WITHHELD, so a defect
// in it is invisible by construction: it does not make the suite red, it makes the suite report a
// verdict about the wrong element, or a reason that names the wrong cause. #4639 is exactly that —
// the ambiguity branch stood for as long as the file existed and could not fire, because the locator
// it counted had already been narrowed with `.first()`.
//
// So the decision is driven here against markup this file builds, in ALL SIX directions: no match,
// one match, two identically-named controls, a visible control beside an A11Y-HIDDEN duplicate (NOT
// ambiguity), a visible control beside a ZERO-BOX duplicate (ambiguity), and a name that is a
// mid-word PREFIX of another control's (not a candidate). A seventh test drives `walkReach`'s
// overlay scoping, the step before it; three more drive the `open:` step's wait for the overlay it
// opened (a SLOW palette still scopes the next step; an in-place open is taken within the bound; a
// replacing overlay is seen by identity — #5631), and two the evidence a reached-but-not-rendered
// withhold attaches (and does not, with no reach). Two more drive `resolveAfterReach`'s bounded re-walk of a
// LOST menu in both directions (re-opened → measured; lost for good → still withheld, #5023). Each drives the REAL
// function, not a restatement of it — a self-test that re-implements the rule verifies a copy.
//
// The last two are not decoration. They are the only assertions on the ⚠ in `resolveTrigger`'s
// doc comment, which states what is counted and in what order; the count and the order are each a
// separate decision, and each has its own mutation here. Keep this number in step with the tests
// below — a comment that says FOUR beside five tests is the same defect class as the one this unit
// closes, and nothing but a reader catches it.
//
// Their BODIES reach for no app, no database and no seeded org: `page.setContent` is the entire
// fixture, and nothing here calls `auditContext`, `materialize` or `record`. That is a property of
// the tests, NOT of the leg they ride in — `audit-interaction` declares `dependencies: ["setup"]`
// and the config's `webServer` boots the console for the controls above, so in CI these five start
// after it like everything else in the file. What the property buys is that they can be driven
// against a bare chromium with a config that declares neither, which is how #4639's fix was
// mutation-tested in both directions before it was written.

/** A registry-shaped entry for the self-tests. Never recorded: `record()` is not reached from here. */
function selfTestEntry(name: string): ControlEntry {
	return {
		id: "self-test.trigger",
		route: "/self-test",
		surface: "apps/console/e2e/audit/destructive.spec.ts",
		mutation: "",
		control: { role: "button", name },
	};
}

test("self-test — `resolveTrigger` withholds on AMBIGUITY rather than picking one of N", async ({ page }) => {
	// Two danger rows, both named "Delete" — the `SettingsDangerRow` shape the comment on
	// `resolveTrigger` names. A `.first()` anywhere upstream of the count makes this case
	// indistinguishable from the single-control one.
	await page.setContent(`
		<main>
			<div><span>Production</span><button>Delete</button></div>
			<div><span>Staging</span><button>Delete</button></div>
		</main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Delete <environment>"), "about:self-test");
	expect("withhold" in resolved, "two identically-named controls must NOT resolve to a locator — that is the mis-attribution #4639 records").toBe(true);
	if (!("withhold" in resolved)) return;
	expect(resolved.withhold).toContain("matches 2 controls");
	expect(resolved.withhold).toContain("ambiguous, so no verdict can be attributed");
});

test("self-test — `resolveTrigger` resolves a SINGLE match, and the template's prefix is what matches", async ({ page }) => {
	await page.setContent(`
		<main>
			<div><span>Production</span><button>Delete</button></div>
			<div><span>Staging</span><button>Keep</button></div>
		</main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Delete <environment>"), "about:self-test");
	expect("locator" in resolved, "one match is not ambiguous and must be driven").toBe(true);
	if (!("locator" in resolved)) return;
	await expect(resolved.locator).toHaveText("Delete");
});

test("self-test — an A11Y-HIDDEN duplicate is NOT a candidate, so one visible control still resolves", async ({ page }) => {
	// First half of the ⚠ on `resolveTrigger`. `getByRole` defaults to `includeHidden: false`, so the
	// duplicate behind `hidden` is not in the candidate set at all and the visible control is driven.
	// Flip that default and every page carrying a closed menu with a "Delete" item in it starts
	// withholding for ambiguity — a measurable control lost to a control nobody can press.
	await page.setContent(`
		<main>
			<div hidden><span>Production</span><button>Delete</button></div>
			<div><span>Staging</span><button>Delete</button></div>
		</main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Delete <environment>"), "about:self-test");
	expect("locator" in resolved, "a control the persona cannot activate is not a control the verdict could be mis-attributed to").toBe(true);
	if (!("locator" in resolved)) return;
	await expect(resolved.locator).toBeVisible();
});

test("self-test — a ZERO-BOX duplicate IS counted, so it reports ambiguity rather than `not rendered`", async ({ page }) => {
	// Second half of the ⚠: the count runs BEFORE the visibility gate. This markup is the case that
	// separates the two orders — both buttons are in the accessibility tree, and the first has no
	// box. Gate on visibility first and the zero-box one drops out silently, leaving `.first()` to
	// report a verdict as though the name were unambiguous.
	await page.setContent(`
		<main>
			<button style="width:0;height:0;padding:0;border:0;overflow:hidden">Delete</button>
			<button>Delete</button>
		</main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Delete <environment>"), "about:self-test");
	expect("withhold" in resolved, "two in-tree controls with one accessible name is a collision, whatever their boxes").toBe(true);
	if (!("withhold" in resolved)) return;
	expect(resolved.withhold).toContain("matches 2 controls");
	expect(resolved.withhold).not.toContain("is not rendered");
});

test("self-test — `resolveTrigger` withholds `not rendered` when NOTHING matches", async ({ page }) => {
	await page.setContent(`<main><button>Keep</button></main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Delete <environment>"), "about:self-test");
	expect("withhold" in resolved).toBe(true);
	if (!("withhold" in resolved)) return;
	expect(resolved.withhold).toContain("is not rendered at about:self-test");
	// The two withholding branches must stay DISTINGUISHABLE: "not rendered" and "ambiguous" are
	// different findings with different fixes, and a shared reason is how #4639's collisions were
	// reported as a missing fixture for as long as they were.
	expect(resolved.withhold).not.toContain("ambiguous");
});

test("self-test — a name that is a mid-word PREFIX of another control's is not a candidate", async ({ page }) => {
	// `members.bulk-suspend`'s shape, measured on the gate: `{button: "Suspend"}` beside a row
	// trigger whose name CONTAINS "suspended". A bare substring counts both and withholds the bulk
	// control as ambiguous on every run; the name may not end mid-word.
	await page.setContent(`
		<main>
			<button aria-label="Manage suspended member Audit Colleague">…</button>
			<button>Suspend</button>
		</main>`);
	const resolved = await resolveTrigger(page, selfTestEntry("Suspend"), "about:self-test");
	expect("locator" in resolved, "`Suspend` must not match `suspended` — that is a different word, not a second candidate").toBe(true);
	if (!("locator" in resolved)) return;
	await expect(resolved.locator).toHaveText("Suspend");
});

test("self-test — `walkReach` resolves a step INSIDE the open overlay, not the labelled element behind it", async ({ page }) => {
	// `addons.remove`'s shape, measured on the gate: the palette dialog is open and lists the add-on
	// as an option, and the canvas behind it carries a `role="group"` card with the SAME label. The
	// card comes first in document order, so an unscoped `.first()` picked it and the click hung on a
	// covered element until the test timed out.
	await page.setContent(`
		<main>
			<div role="group" aria-label="Prometheus + Grafana" onclick="document.body.dataset.hit='card'">card</div>
			<div role="dialog" aria-label="Add a node">
				<div role="listbox">
					<div role="option" onclick="document.body.dataset.hit='option'">Prometheus + Grafana</div>
				</div>
			</div>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Remove"), reach: [{ open: "Prometheus + Grafana" }] };
	expect(await walkReach(page, entry), "the step names a real option in the open dialog, so it must be taken").toBeNull();
	await expect(page.locator("body")).toHaveAttribute("data-hit", "option");
});

test("self-test — an `open:` step clicks the control NAMED exactly, not an earlier one whose label contains the name", async ({ page }) => {
	// #6119, `addons.remove`'s first step on the gate: the board's add-on card ("Add-on Prometheus +
	// Grafana") is in the DOM before the toolbar's **Add** button, and `/Add/i` matches both.
	await page.setContent(`
		<main>
			<div role="group" aria-label="Add-on Prometheus + Grafana" onclick="document.body.dataset.hit='card'">card</div>
			<button onclick="document.body.dataset.hit='add'">Add</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Remove"), reach: [{ open: "Add" }] };
	expect(await walkReach(page, entry), "the step names a real button, so it must be taken").toBeNull();
	await expect(page.locator("body")).toHaveAttribute("data-hit", "add");
});

test("self-test — an `open:` step waits for the overlay it opened, so a SLOW palette still scopes the next step", async ({ page }) => {
	// #5631, `addons.remove`'s whole chain: `{open: "Add"}` opens the palette, `{open: "Prometheus +
	// Grafana"}` names an option inside it, and the canvas card behind carries the same label. Here
	// the palette mounts 1 s after the click — slower than the fixed 300 ms the walker used to sleep,
	// well inside `OVERLAY_OPEN_WAIT_MS`. With the sleep, the second lookup ran against the whole
	// page and clicked the card (data-hit="card"); the step still read as taken.
	//
	// This is a TIMED test on purpose, because time is the subject. Both margins are wide — 700 ms
	// past the old sleep, 2 s inside the new bound — and `waitForFunction` polls on animation frames.
	await page.setContent(`
		<main>
			<div role="group" aria-label="Prometheus + Grafana" onclick="document.body.dataset.hit='card'">card</div>
			<button onclick="setTimeout(() => {
				const d = document.createElement('div');
				d.setAttribute('role', 'dialog');
				d.setAttribute('aria-label', 'Add a service');
				d.innerHTML = '<div role=&quot;listbox&quot;><div role=&quot;option&quot; onclick=&quot;document.body.dataset.hit=\\'option\\'&quot;>Prometheus + Grafana</div></div>';
				document.body.appendChild(d);
			}, 1000)">Add</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Remove"), reach: [{ open: "Add" }, { open: "Prometheus + Grafana" }] };
	expect(await walkReach(page, entry), "both steps name real elements, so both must be taken").toBeNull();
	await expect(page.locator("body"), "the second step must click the palette's option, not the card behind it").toHaveAttribute("data-hit", "option");
});

/**
 * A fake origin the settle self-tests route: `respondAfterMs` delays the answer like a slow server
 * action, and `onAnswered` runs once the response is sent — where `recordActivity`'s fire-and-forget
 * insert would still be in flight.
 */
async function routeSlowWriter(page: Page, respondAfterMs: number, onAnswered: () => void): Promise<void> {
	await page.route("https://settle.self-test.invalid/**", async (route) => {
		await new Promise((resolve) => setTimeout(resolve, respondAfterMs));
		await route.fulfill({ status: 200, body: "{}", headers: { "access-control-allow-origin": "*" } });
		onAnswered();
	});
}

test("self-test — the snapshot waits out a request the PAGE started, and the fire-and-forget write after it (#5639)", async ({ page }) => {
	// `account.delete`'s shape as #5639 found it: the overview fired a read on mount (then the since-removed
	// `getAlertsBootstrap`), the server answered,
	// and the activity row commits AFTER the answer. The request here answers at 600 ms — past the
	// 300 ms floor this replaced — and its "row" lands 150 ms after that, inside one quiet interval,
	// so a single reading taken the moment the request finished misses it as surely as one taken
	// when the UI was ready.
	let rows = 0;
	await routeSlowWriter(page, 600, () => {
		setTimeout(() => {
			rows += 1;
		}, 150);
	});
	const inFlight = trackInFlight(page);
	// Awaited so the test starts from "the request is in flight", which is where the reach chain
	// leaves `account.delete`; whether the page has fired it yet is not the subject.
	const started = page.waitForRequest("https://settle.self-test.invalid/bootstrap");
	await page.setContent(`<script>fetch("https://settle.self-test.invalid/bootstrap", { method: "POST" })</script>`);
	await started;
	const settled = await settledFingerprint(inFlight, async () => new Map([["authz_activity_log", rows]]));
	inFlight.dispose();
	expect(settled.counts.get("authz_activity_log"), "the page's own write must land BEFORE the snapshot, not inside the window").toBe(1);
	expect(settled.settled, "two readings agreed once it had landed").toBe(true);
	expect(settled.pending, "and nothing the page started was still open").toEqual([]);
});

test("self-test — a request that NEVER finishes bounds the wait and is NAMED, not silently dropped", async ({ page }) => {
	// The other direction: a page with a request that never answers must not hang the snapshot, and
	// the request must be carried into the failure message rather than forgotten.
	await page.route("https://settle.self-test.invalid/**", () => {});
	const inFlight = trackInFlight(page);
	const fired = page.waitForRequest("https://settle.self-test.invalid/hangs");
	await page.setContent(`<script>fetch("https://settle.self-test.invalid/hangs")</script>`);
	await fired;
	const started = Date.now();
	const pending = await inFlight.idle(300);
	inFlight.dispose();
	expect(Date.now() - started, "the wait is bounded").toBeLessThan(5_000);
	expect(pending).toEqual(["GET /hangs"]);
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("self-test — a fetch that asks for an event stream is not waited on; the same fetch without it is", async ({ page }) => {
	// The console's change stream never finishes by design (#6115). It must not eat the settle budget,
	// and the exclusion must be the Accept header, not "any fetch that hangs".
	await page.route("https://settle.self-test.invalid/**", () => {});
	const inFlight = trackInFlight(page);
	const stream = page.waitForRequest("https://settle.self-test.invalid/acme/~/events");
	const plain = page.waitForRequest("https://settle.self-test.invalid/hangs");
	await page.setContent(
		`<script>fetch("https://settle.self-test.invalid/acme/~/events", { headers: { Accept: "text/event-stream" } }); fetch("https://settle.self-test.invalid/hangs")</script>`,
	);
	await Promise.all([stream, plain]);
	const pending = await inFlight.idle(300);
	inFlight.dispose();
	expect(pending, "only the plain request is still waited on").toEqual(["GET /hangs"]);
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("self-test — the in-flight wait is a TOTAL per snapshot, so a request that never finishes is paid for once", async ({ page }) => {
	// A stream that never finishes, on a page whose database never settles either: every round runs.
	// Per-round, the 300 ms budget would be paid SETTLE_ROUNDS times (~1.8 s here, ~30 s with the real
	// budget, twice per test); as a total it is paid once.
	await page.route("https://settle.self-test.invalid/**", () => {});
	const inFlight = trackInFlight(page);
	const fired = page.waitForRequest("https://settle.self-test.invalid/stream");
	await page.setContent(`<script>fetch("https://settle.self-test.invalid/stream")</script>`);
	await fired;
	let n = 0;
	const started = Date.now();
	const settled = await settledFingerprint(inFlight, async () => new Map([["authz_activity_log", n++]]), 10, 300);
	const elapsed = Date.now() - started;
	inFlight.dispose();
	expect(elapsed, "one budget for the whole snapshot, not one per reading").toBeLessThan(1_000);
	expect(settled.pending, "and the request that ate it is named").toEqual(["GET /stream"]);
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("self-test — a database that never stops moving is reported UNSETTLED, never as a clean reading", async () => {
	const inFlight: InFlight = { idle: async () => [], dispose: () => {} };
	let n = 0;
	const settled = await settledFingerprint(inFlight, async () => new Map([["authz_activity_log", n++]]), 10);
	expect(settled.settled).toBe(false);
	expect(describeSettle("before", settled)).toContain(`never settled across ${SETTLE_ROUNDS} readings`);
});

test("self-test — a DRAINED queue's fall is excused, its growth and every other table's fall are not", async () => {
	// The exception is one direction of one table. Growth in `authz_tuple_repair` is a grant write a
	// trigger recorded, so it must still fail; a fall anywhere else is still a destroyed row.
	const before = new Map([
		["authz_tuple_repair", 3],
		["audit_stream_destinations", 1],
	]);
	expect(diffFingerprints(before, new Map([["authz_tuple_repair", 0], ["audit_stream_destinations", 1]])), "the worker's drain is not the control").toEqual([]);
	expect(diffFingerprints(before, new Map([["authz_tuple_repair", 4], ["audit_stream_destinations", 1]]))).toEqual(["authz_tuple_repair 3→4"]);
	expect(diffFingerprints(before, new Map([["authz_tuple_repair", 0], ["audit_stream_destinations", 0]]))).toEqual(["audit_stream_destinations 1→0"]);
	// And no table is excused in BOTH directions, which would be an unmeasured table under another name.
	expect([...AMBIENT_DRAIN.keys()].filter((t) => AMBIENT_GROWTH.has(t)), "a table excused both ways is not measured at all").toEqual([]);
});

test("self-test — an ambient table is never one an action declares, against the REAL registry", async () => {
	// An action that names a table as the one it changes (`staged.table`) cannot have that table's
	// movement excused as background work: the exception would excuse exactly the mutation.
	const declared = CONTROLS.flatMap((e) => (e.staged?.table ? [{ id: e.id, table: e.staged.table }] : []));
	const clashes = declared.filter((d) => AMBIENT_DRAIN.has(d.table) || AMBIENT_GROWTH.has(d.table)).map((d) => `${d.id} declares ${d.table}`);
	expect(clashes, "a declared table is excused as ambient").toEqual([]);
});

test("self-test — every AMBIENT_DRAIN table refuses the app role's DELETE, so no request can be the fall", async () => {
	// The drain exception rests on "no request a person makes can delete these rows". That is a
	// privilege, so it is read off the live catalogue rather than restated: the console's requests run
	// on `alethia_app` (ALETHIA_APP_DATABASE_URL), and a grant that gives it DELETE fails here.
	const sql = db();
	const role = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_roles WHERE rolname = 'alethia_app'`;
	expect(role[0]?.n, "no `alethia_app` role in this database, so nothing establishes that requests cannot delete an AMBIENT_DRAIN table").toBe(1);
	for (const table of AMBIENT_DRAIN.keys()) {
		const rows = await sql<{ can: boolean }[]>`SELECT has_table_privilege('alethia_app', ${`public.${table}`}, 'DELETE, TRUNCATE') AS can`;
		expect(rows[0]?.can, `the app role may DELETE from or TRUNCATE ${table}, so its fall can no longer be excused as the worker's`).toBe(false);
	}
});

test("self-test — an `open:` step that opens NO overlay is still taken, within the bound", async ({ page }) => {
	// The other direction: `{open: "Danger zone"}` expands a section in place and never raises an
	// overlay. The wait for one must expire quietly — a step is not failed for opening what it opens.
	await page.setContent(`
		<main>
			<button onclick="document.body.dataset.opened='yes'">Danger zone</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Delete"), reach: [{ open: "Danger zone" }] };
	const started = Date.now();
	expect(await walkReach(page, entry), "an in-place expand is a step taken").toBeNull();
	expect(Date.now() - started, "and the wait for an overlay that never comes is bounded").toBeLessThan(OVERLAY_OPEN_WAIT_MS + 5_000);
	await expect(page.locator("body")).toHaveAttribute("data-opened", "yes");
});

test("self-test — an overlay that REPLACES another counts as opened, by identity not by count", async ({ page }) => {
	// `{menu: "More"}, {open: "Environment settings"}`'s shape: the click closes the overlay it was
	// made in and opens another, so the number of overlays never moves. The new one is what the
	// wait is for.
	await page.setContent(`
		<main>
			<div role="menu" id="old"><div role="menuitem" tabindex="-1">Environment settings</div></div>
		</main>`);
	const seen = await visibleOverlays(page);
	await page.evaluate(() => {
		setTimeout(() => {
			document.getElementById("old")?.remove();
			const d = document.createElement("div");
			d.setAttribute("role", "dialog");
			d.textContent = "settings";
			document.body.appendChild(d);
		}, 500);
	});
	expect(await awaitNewOverlay(page, seen), "a different overlay appeared, so the wait must see it").toBe(true);
	await seen.dispose();
	// And one that was ALREADY up is not mistaken for a new one.
	const again = await visibleOverlays(page);
	expect(await awaitNewOverlay(page, again, 500), "nothing new opened, so the wait expires").toBe(false);
	await again.dispose();
});

/**
 * A host dialog holding the trigger, whose click appends `opens` new dialogs after it, in order —
 * SYNCHRONOUSLY, inside the click handler. Synchronous is the point: a snapshot taken after the
 * click then already contains them, which is the misordering the seam's self-tests must catch.
 */
function hostWithTrigger(opens: { id: string; role: string; title: string }[]): string {
	return `
		<div role="dialog" aria-label="Host"><button id="t">Delete chat Audit chat</button></div>
		<script>
			const opens = ${JSON.stringify(opens)};
			document.getElementById("t").addEventListener("click", () => {
				for (const o of opens) {
					const d = document.createElement("div");
					d.setAttribute("role", o.role);
					d.id = o.id;
					d.innerHTML = "<h2>" + o.title + "</h2><button>Cancel</button><button>Delete chat</button>";
					document.body.appendChild(d);
				}
			});
		</script>`;
}

test("self-test — a confirmation NESTED over the dialog holding its trigger is the one measured, not the host", async ({ page }) => {
	// #5640's shape: the trigger lives inside a modal, and its confirmation is a portal appended
	// after. Driven through `clickForConfirmation`, the seam the control loop calls (#5659, A3), so
	// this fails if the snapshot moves after the click (the confirmation is then "already up", and
	// null comes back) or if the lookup goes back to `.first()` (the HOST comes back).
	await page.setContent(hostWithTrigger([{ id: "confirm", role: "alertdialog", title: "Delete Audit chat?" }]));
	const dialog = await clickForConfirmation(page, page.locator("#t"), 100);
	expect(dialog, "the click opened a confirmation, so one must be found — null here means the snapshot was taken AFTER the click").not.toBeNull();
	await expect(dialog ?? page.locator("#none"), "the HOST came back — the lookup is reading document order, not identity").toHaveAttribute("id", "confirm");
	await expect((dialog ?? page.locator("#none")).getByRole("button", { name: /^Delete chat$/ })).toBeVisible();
	// The hazard it replaces: document order puts the HOST first.
	await expect(page.locator(DIALOG_SELECTOR).first()).toHaveAttribute("aria-label", "Host");
});

test("self-test — a trigger INSIDE an open dialog whose click opens nothing has NO confirmation", async ({ page }) => {
	// The old lookup answered "a dialog appeared" from the HOST, before the click had done anything.
	await page.setContent(hostWithTrigger([]));
	const dialog = await clickForConfirmation(page, page.locator("#t"), 100);
	expect(dialog, "the host dialog was up before the click; it is not this control's confirmation").toBeNull();
	// What the old `.first().isVisible()` read here — the false "confirmed" this replaces.
	expect(await page.locator(DIALOG_SELECTOR).first().isVisible()).toBe(true);
});

test("self-test — when ONE click opens TWO new dialogs, the LAST in document order is the one measured", async ({ page }) => {
	// #5659, A2. `confirmationDialog` takes the last NEW dialog, because a confirmation nested over a
	// surface the same click raised is appended after it. Nothing pinned that choice: taking the
	// first new one passed every other self-test. Here both are new, the confirmation comes second,
	// and only "last" reaches it — the first is a plain dialog with no such title.
	await page.setContent(
		hostWithTrigger([
			{ id: "sheet", role: "dialog", title: "Chat details" },
			{ id: "confirm", role: "alertdialog", title: "Delete Audit chat?" },
		]),
	);
	const dialog = await clickForConfirmation(page, page.locator("#t"), 100);
	expect(dialog, "two dialogs appeared, so one must be found").not.toBeNull();
	await expect(dialog ?? page.locator("#none"), "the FIRST new dialog came back; the rule is the last").toHaveAttribute("id", "confirm");
	await expect(dialog ?? page.locator("#none")).toContainText("Delete Audit chat?");
});

test("self-test — the control loop clicks through `clickForConfirmation`, and through nothing else", async () => {
	// The seam's self-tests above prove the seam. They prove nothing about a loop that stopped
	// calling it: an inlined snapshot-click-lookup in the loop body would be exercised only by the
	// live gate. So the loop's own source is read, from `for (const entry of CONTROLS)` to the end
	// of that block.
	//
	// ⚠ BOUNDARY: this reads TEXT, so it checks the loop body's own statements — not helpers it calls.
	// `observeUndo` / `observeStaged` act after the verdict's click and are out of its reach by design.
	const src = readFileSync(__filename, "utf8");
	const start = src.indexOf("\nfor (const entry of CONTROLS) {");
	expect(start, "the control loop moved — re-point this test at it").toBeGreaterThan(-1);
	const end = src.indexOf("\n}\n", start);
	const loop = src.slice(start, end);
	expect(loop.match(/\bclickForConfirmation\(page, trigger\)/g)?.length ?? 0, "the loop must click its trigger through the seam, exactly once").toBe(1);
	expect(loop, "the loop clicks the trigger itself, bypassing the seam's snapshot order").not.toMatch(/\btrigger\.click\(/);
	expect(loop, "the loop takes its own dialog snapshot, which no self-test drives").not.toMatch(/\bvisibleDialogs\(/);
	expect(loop, "the loop looks the confirmation up itself, which no self-test drives").not.toMatch(/\bconfirmationDialog\(/);
	expect(loop, "a document-order dialog lookup in the loop answers with the HOST").not.toMatch(/locator\(DIALOG_SELECTOR\)\.first\(\)/);
});

test("self-test — the control loop waits for HYDRATION between the navigation and the first reach step", async () => {
	// A reach step clicked on server HTML is dropped (run 52983170988, `connectors.disconnect.api-key`).
	// Read off the loop's source like the seam test above: the wait must sit after `goto` and before
	// `walkReach`, or the first step races hydration again.
	const src = readFileSync(__filename, "utf8");
	const start = src.indexOf("\nfor (const entry of CONTROLS) {");
	const loop = src.slice(start, src.indexOf("\n}\n", start));
	const goto = loop.indexOf("await page.goto(");
	const hydrated = loop.indexOf("await untilPageHydrated(page)");
	const reach = loop.indexOf("await walkReach(page, entry)");
	expect(goto, "the loop no longer navigates — re-point this test").toBeGreaterThan(-1);
	expect(hydrated, "the loop takes its first reach step without waiting for hydration").toBeGreaterThan(goto);
	expect(reach, "the hydration wait must come BEFORE the first reach step").toBeGreaterThan(hydrated);
});

// ── the typed gate's self-tests (#7210) ──────────────────────────────────────────────────────────
//
// `proveTypedGate` driven against planted dialogs: one that holds the gate (passes) and four that
// each break exactly one of its steps (each must FAIL — the rejection is the assertion). The plant
// mirrors `ConfirmAction`'s typed body: a <label> naming the subject in a monospace span, one input,
// a disabled submit. Like the seam tests above, `page.setContent` is the whole fixture.

/** How the planted typed dialog's destructive button responds to what is typed. */
type PlantedGate = "on-exact-name" | "always-enabled" | "on-any-input" | "never-enables" | "no-field";

/** The subject the planted dialog asks for. */
const PLANTED_SUBJECT = "audit-prod";

/**
 * A typed confirmation whose button follows `gate`. Its field mounts after `fieldAfterMs`, the way
 * `env.destroy`'s waits for its lookup; until then the button is disabled and there is nothing to
 * type into. A submit marks the form `data-submitted`, so "nothing was confirmed" is read, not assumed.
 */
function plantedTypedDialog(gate: PlantedGate, fieldAfterMs = 0): string {
	return `
		<div role="alertdialog" id="confirm" aria-label="Delete ${PLANTED_SUBJECT}?">
			<h2>Delete ${PLANTED_SUBJECT}?</h2>
			<form id="f"><div id="slot"></div>
				<button type="button">Cancel</button>
				<button type="submit" id="go" ${gate === "always-enabled" ? "" : "disabled"}>Delete environment</button>
			</form>
		</div>
		<script>
			const gate = ${JSON.stringify(gate)};
			const subject = ${JSON.stringify(PLANTED_SUBJECT)};
			const go = document.getElementById("go");
			document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); e.target.setAttribute("data-submitted", "yes"); });
			const mount = () => {
				if (gate === "no-field") return;
				document.getElementById("slot").innerHTML =
					'<label for="c">Type <span class="font-mono">' + subject + '</span> to confirm</label><input id="c" autocomplete="off">';
				document.getElementById("c").addEventListener("input", (e) => {
					const v = e.target.value;
					go.disabled =
						gate === "on-exact-name" ? v.trim() !== subject :
						gate === "on-any-input" ? v === "" :
						gate === "never-enables";
				});
			};
			setTimeout(mount, ${fieldAfterMs});
		</script>`;
}

/** Run `proveTypedGate` over the planted dialog, with the loop's own never-press wrapper. */
async function drivePlantedGate(page: Page): Promise<void> {
	const dialog = page.locator("#confirm");
	const button = assertNeverPressed(dialog.getByRole("button", { name: /Delete environment/i }).first(), "self-test.typed");
	await proveTypedGate(dialog, button, "self-test.typed", { fieldWaitMs: 2_000, settleMs: 100 });
}

test("self-test — a typed gate that holds PASSES, after its field loads, and nothing is submitted", async ({ page }) => {
	await page.setContent(plantedTypedDialog("on-exact-name", 500));
	await drivePlantedGate(page);
	await expect(page.locator("#c"), "the exact subject is what was typed last").toHaveValue(PLANTED_SUBJECT);
	await expect(page.locator("#f"), "the proof must never submit the destructive form").not.toHaveAttribute("data-submitted", "yes");
});

test("self-test — a typed entry whose button enables WITHOUT typing FAILS", async ({ page }) => {
	await page.setContent(plantedTypedDialog("always-enabled"));
	await expect(drivePlantedGate(page)).rejects.toThrow(/enabled before anything is typed/);
});

test("self-test — a typed gate that opens on a NEAR MISS fails", async ({ page }) => {
	await page.setContent(plantedTypedDialog("on-any-input"));
	await expect(drivePlantedGate(page)).rejects.toThrow(/enabled on "audit-prox"/);
});

test("self-test — a button that stays disabled after the EXACT name fails (disabled for another reason)", async ({ page }) => {
	// The shape #7210 was filed for: disabled-on-open alone passed this dialog.
	await page.setContent(plantedTypedDialog("never-enables"));
	await expect(drivePlantedGate(page)).rejects.toThrow(/typed exactly and the destructive button stayed disabled/);
});

test("self-test — a disabled button with NO typed field fails, rather than passing as disabled-on-open", async ({ page }) => {
	await page.setContent(plantedTypedDialog("no-field"));
	await expect(drivePlantedGate(page)).rejects.toThrow(/no typed field appeared/);
});

test("self-test — the control loop proves a typed entry through `proveTypedGate`", async () => {
	// The plants above prove the seam; this proves the loop still calls it. Same boundary as the
	// `clickForConfirmation` test: it reads the loop body's TEXT.
	const src = readFileSync(__filename, "utf8");
	const start = src.indexOf("\nfor (const entry of CONTROLS) {");
	expect(start, "the control loop moved — re-point this test at it").toBeGreaterThan(-1);
	const loop = src.slice(start, src.indexOf("\n}\n", start));
	expect(loop.match(/\bawait proveTypedGate\(dialog, confirmButton, entry\.id\)/g)?.length ?? 0, "a typed entry must be proved through the seam, exactly once").toBe(1);
	expect(loop, "a bare disabled-on-open check is the weaker proof #7210 replaced").not.toMatch(/\btoBeDisabled\(/);
});

test("self-test — a reached control withheld as NOT RENDERED attaches its evidence", async ({ page }, testInfo) => {
	// #5631's second half. Every reach step succeeds, the trigger count is 0, and the verdict is
	// withheld — a withhold fails no test, so before this the run kept nothing about what rendered.
	await page.setContent(`
		<main>
			<button onclick="document.body.dataset.opened='yes'">Open card</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Remove"), id: "self-test.evidence", reach: [{ open: "Open card" }] };
	expect(await walkReach(page, entry), "premise: the reach is taken").toBeNull();
	const resolved = await resolveAfterReach(page, entry, "about:self-test", 500);
	expect("withhold" in resolved && resolved.withhold, "the trigger is absent, so the verdict is withheld").toContain("is not rendered");
	const names = testInfo.attachments.map((a) => a.name);
	expect(names, "a screenshot of what rendered").toContain("trigger-self-test.evidence.png");
	expect(names, "and the accessibility tree").toContain("trigger-self-test.evidence.aria.yml");
});

test("self-test — a control with NO reach chain attaches nothing on `not rendered`", async ({ page }, testInfo) => {
	// The bound on the above: with no reach there was nothing to walk, and "not rendered" against the
	// route is a fixture question its reason already names — 20-odd screenshots a run would bury the
	// ones that mean something.
	await page.setContent(`<main><button>Keep</button></main>`);
	const resolved = await resolveAfterReach(page, selfTestEntry("Remove"), "about:self-test", 500);
	expect("withhold" in resolved).toBe(true);
	expect(testInfo.attachments.map((a) => a.name).filter((n) => n.startsWith("trigger-"))).toEqual([]);
});

test("self-test — a `menu:` step re-clicks a trigger whose first click was LOST, so the item is measured", async ({ page }) => {
	// A trigger whose first click does nothing and which still says `aria-expanded="false"`. Without
	// the re-click the item is never rendered and `resolveTrigger` withholds "not rendered".
	await page.setContent(`
		<main>
			<button aria-label="Manage member Audit Active Colleague" aria-haspopup="menu" aria-expanded="false"
				onclick="
					this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1);
					if (this.dataset.clicks === '1') return;
					this.setAttribute('aria-expanded', 'true');
					const menu = document.createElement('div');
					menu.setAttribute('role', 'menu');
					menu.innerHTML = '<div role=&quot;menuitem&quot; tabindex=&quot;-1&quot;>Suspend</div>';
					document.body.appendChild(menu);
				">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	expect(await walkReach(page, entry), "the trigger exists, so the step must be taken").toBeNull();
	const resolved = await resolveTrigger(page, entry, "about:self-test", 1_000);
	expect("locator" in resolved, `a lost first click must not withhold the item: ${"withhold" in resolved ? resolved.withhold : ""}`).toBe(true);
	await expect(page.getByRole("button", { name: /Manage member/ })).toHaveAttribute("data-clicks", "2");
});

test("self-test — a `menu:` step does NOT re-click a trigger that carries no `aria-expanded`", async ({ page }) => {
	// A toggle that states nothing about its own state may have opened on the first click; a second
	// click would close it again. The re-click is licensed only by an explicit "false".
	//
	// The step still FAILS, because no menu opened — and that is the point of the pair: the licence
	// to click again and the verdict on whether the step was taken are different questions, and
	// answering the second one "yes" because we declined to ask again is how #4852 reached
	// `resolveTrigger` with a shut menu and a sentence about the persona.
	await page.setContent(`
		<main>
			<button aria-label="Stateless toggle" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Delete"), reach: [{ menu: "Stateless toggle" }] };
	expect(await walkReach(page, entry)).toContain("clicked 1 time(s) and no menu opened");
	await expect(page.getByRole("button", { name: "Stateless toggle" })).toHaveAttribute("data-clicks", "1");
});

test("self-test — a trigger that SAYS it is open while no menu is up fails the `menu:` step", async ({ page }) => {
	// The hole #4852 went through. `aria-expanded` is the trigger's own word, and the first version
	// of this check believed anything that was not the literal string "false" — including "true"
	// from a trigger whose popup a re-render had just taken away, and including the `null` a read
	// of a replaced element yields. Both then read as "the menu is open" and the step was taken.
	//
	// So: the menu answers, not the trigger. The trigger below is never re-clicked (its word is not
	// "false", and a second click on an open toggle would close it), and the step is still reported
	// as not taken, with the count it measured.
	await page.setContent(`
		<main>
			<button aria-label="Manage member Audit Active Colleague" aria-haspopup="menu" aria-expanded="true"
				onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	const failure = await walkReach(page, entry);
	expect(failure, "a `menu:` step that opened no menu was not taken, whatever the trigger says about itself").not.toBeNull();
	expect(failure).toContain(`reach step {menu: "Manage member"} could not be taken`);
	expect(failure).toContain("clicked 1 time(s) and no menu opened");
	await expect(page.getByRole("button", { name: /Manage member/ })).toHaveAttribute("data-clicks", "1");
});

test("self-test — a menu LOST after the reach withholds naming the menu, not the persona", async ({ page }) => {
	// The other half of #4852: the menu opens, the step is legitimately taken, and it is gone by the
	// time the item is counted — a re-render of a row-keyed table is enough. `resolveTrigger` can
	// only report what is on the page ("not rendered … for this persona"), which is true and is
	// about the wrong thing: the persona could see the item perfectly well a moment earlier.
	await page.setContent(`
		<main>
			<button aria-label="Manage member Audit Active Colleague" aria-haspopup="menu" aria-expanded="false"
				onclick="
					this.setAttribute('aria-expanded', 'true');
					const menu = document.createElement('div');
					menu.id = 'row-menu';
					menu.setAttribute('role', 'menu');
					menu.innerHTML = '<div role=&quot;menuitem&quot; tabindex=&quot;-1&quot;>Suspend</div>';
					document.body.appendChild(menu);
				">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	expect(await walkReach(page, entry), "the menu WAS open while the step ran — the step was taken").toBeNull();
	// The re-render, driven rather than timed: a `setTimeout` racing `walkReach`'s own settle would
	// make this test assert whichever side won, which is the thing it is here to stop happening.
	await page.evaluate(() => {
		document.getElementById("row-menu")?.remove();
		document.querySelector("button")?.setAttribute("aria-expanded", "false");
	});
	const resolved = await resolveTrigger(page, entry, "about:self-test", 1_000);
	expect("withhold" in resolved, "the item really is gone, so the verdict is still withheld").toBe(true);
	if (!("withhold" in resolved)) return;
	const amended = await amendForClosedMenu(page, entry, resolved.withhold);
	expect(amended, "the observation is kept").toContain("is not rendered at about:self-test");
	expect(amended, "and the finding names the menu it lost").toContain(`the menu opened by {menu: "Manage member"} was lost between the reach and the count`);
});

test("self-test — a menu LOST once is re-walked, and the item is then MEASURED", async ({ page }) => {
	// #5023's shape: the menu opens, a re-render removes it, and it opens again on the next click.
	// `resolveAfterReach` must re-walk the reach and resolve the item rather than withhold it.
	await page.setContent(`
		<main>
			<button aria-label="Manage member Audit Active Colleague" aria-haspopup="menu" aria-expanded="false"
				onclick="
					this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1);
					this.setAttribute('aria-expanded', 'true');
					const menu = document.createElement('div');
					menu.id = 'row-menu';
					menu.setAttribute('role', 'menu');
					menu.innerHTML = '<div role=&quot;menuitem&quot; tabindex=&quot;-1&quot;>Suspend</div>';
					document.body.appendChild(menu);
				">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	expect(await walkReach(page, entry), "premise: the first reach opened the menu").toBeNull();
	// The re-render, driven once rather than timed.
	await page.evaluate(() => {
		document.getElementById("row-menu")?.remove();
		document.querySelector("button")?.setAttribute("aria-expanded", "false");
	});
	const resolved = await resolveAfterReach(page, entry, "about:self-test", 1_000);
	expect("locator" in resolved, `a menu lost ONCE must be re-opened and the item measured: ${"withhold" in resolved ? resolved.withhold : ""}`).toBe(true);
	if (!("locator" in resolved)) return;
	await expect(resolved.locator).toHaveText("Suspend");
	await expect(page.getByRole("button", { name: /Manage member/ }), "exactly one re-walk: the reach, then the re-open").toHaveAttribute("data-clicks", "2");
});

test("self-test — a menu LOST for good still withholds, with the lost-menu reason and the re-walk named", async ({ page }) => {
	// The persistence direction: the trigger opens its menu on the FIRST click only, so once the
	// menu is gone every re-walk fails. The retry must change nothing about the verdict — it is
	// still withheld, the lost-menu amendment still heads it, and the retries are bounded.
	await page.setContent(`
		<main>
			<button aria-label="Manage member Audit Active Colleague" aria-haspopup="menu" aria-expanded="false"
				onclick="
					this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1);
					if (this.dataset.clicks !== '1') return;
					this.setAttribute('aria-expanded', 'true');
					const menu = document.createElement('div');
					menu.id = 'row-menu';
					menu.setAttribute('role', 'menu');
					menu.innerHTML = '<div role=&quot;menuitem&quot; tabindex=&quot;-1&quot;>Suspend</div>';
					document.body.appendChild(menu);
				">…</button>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	expect(await walkReach(page, entry), "premise: the first reach opened the menu").toBeNull();
	await page.evaluate(() => {
		document.getElementById("row-menu")?.remove();
		document.querySelector("button")?.setAttribute("aria-expanded", "false");
	});
	const resolved = await resolveAfterReach(page, entry, "about:self-test", 1_000);
	expect("withhold" in resolved, "a menu that never comes back cannot be measured").toBe(true);
	if (!("withhold" in resolved)) return;
	expect(resolved.withhold, "the observation is kept").toContain("is not rendered at about:self-test");
	expect(resolved.withhold, "the lost-menu amendment still names the menu").toContain(`the menu opened by {menu: "Manage member"} was lost between the reach and the count`);
	expect(resolved.withhold, "and the retry is on the record").toContain("the reach was re-walked 1 time(s) and the last re-walk could not be taken");
	const clicks = Number(await page.getByRole("button", { name: /Manage member/ }).getAttribute("data-clicks"));
	expect(clicks, "the re-walks are bounded").toBeLessThanOrEqual(1 + REACH_REWALK_ATTEMPTS * MENU_OPEN_ATTEMPTS);
});

test("self-test — a control whose item is genuinely absent from an OPEN menu keeps the persona reason", async ({ page }) => {
	// The other direction, and the one that keeps the amendment honest: a menu that is open and
	// simply does not carry the item is exactly the finding `resolveTrigger` words, and adding a
	// sentence about a lost menu to it would manufacture a cause. An amendment that fires either
	// way says nothing.
	await page.setContent(`
		<main>
			<div role="menu"><div role="menuitem" tabindex="-1">Reactivate</div></div>
		</main>`);
	const entry: ControlEntry = { ...selfTestEntry("Suspend"), control: { role: "menuitem", name: "Suspend" }, reach: [{ menu: "Manage member" }] };
	const resolved = await resolveTrigger(page, entry, "about:self-test", 1_000);
	if (!("withhold" in resolved)) throw new Error("premise: `Suspend` is not in this menu, so the verdict must be withheld");
	const amended = await amendForClosedMenu(page, entry, resolved.withhold);
	expect(amended, "nothing was lost — the menu is right there").toBe(resolved.withhold);
	// And no re-walk: an open menu without the item is not a loss, so the retry must not fire (this
	// markup has no trigger, so a re-walk would fail and append its reason).
	const viaRetry = await resolveAfterReach(page, entry, "about:self-test", 1_000);
	expect(viaRetry, "the retry path withholds with the same persona reason, untouched").toEqual({ withhold: resolved.withhold });
});

// ── the floor's own test ────────────────────────────────────────────────────────────────────────
//
// `owedFindings` is the whole of #4646: it is what decides whether a run that DROVE NOTHING is
// allowed to be green. The constant it replaced could only be exercised by a full gate run — an app,
// a database, a seeded org and a browser — so nothing ever demonstrated it working, and it did not.
// These drive it directly, on synthetic verdicts, in both directions.
//
// They build their registry and their verdicts rather than reading the real ones on purpose. A
// self-test that ran against `CONTROLS` would change meaning every time a lane flips an entry, and
// would then be asserting whatever the registry happens to say — which is the thing under test.

/** A registry-shaped entry for the floor's self-tests. */
function floorEntry(id: string, status: string, fixture: string): ControlEntry {
	return { id, route: "/self-test", surface: "apps/console/e2e/audit/destructive.spec.ts", mutation: "", status, fixture };
}

/**
 * An EMPTY UNREACHED ledger, for the self-tests that build their own registry.
 *
 * Passing the real `UNREACHED` to a synthetic three-entry registry would make every real ledger
 * line report "not in the registry" — which is direction 2 working correctly on the wrong input.
 * This is why the ledger and the seedable set are PARAMETERS rather than module reads: the one
 * test that must drive the REAL ledger passes it explicitly, and says so in its name.
 */
const NO_LEDGER: ReadonlyMap<string, string> = new Map();

/** A verdict for `id` that counts as MEASURED. */
function measuredVerdict(id: string): Verdict {
	return { id, route: "/self-test", expected: "confirmed", observed: "confirmed", verdict: "match" };
}

/** A verdict for `id` that counts as WITHHELD — the shape that used to read as a pass. */
function withheldVerdict(id: string): Verdict {
	return { id, route: "/self-test", expected: "confirmed", observed: "not-measured", verdict: "withheld", reason: "the trigger is not rendered for this persona" };
}

test("self-test — a FULL array of withheld verdicts is not a pass, and the old floor let it be one", async () => {
	// The exact shape #4646 records: one control measured, every other one withheld. `MIN_MEASURED`
	// was 1, so `measured >= 1` held and the suite was GREEN with 46 of 47 controls asserting
	// nothing — while each withheld control test passed on its own too, because `withhold()` returns
	// before any `expect` runs.
	const controls = [floorEntry("a.delete", "confirmed", "project"), floorEntry("b.delete", "confirmed", "project"), floorEntry("c.delete", "confirmed", "none")];
	const vs = [measuredVerdict("a.delete"), withheldVerdict("b.delete"), withheldVerdict("c.delete")];

	const measured = vs.filter((v) => v.verdict === "match" || v.verdict === "mismatch").length;
	expect(measured, "the premise: the old constant floor of 1 is satisfied by this run").toBeGreaterThanOrEqual(1);

	const findings = owedFindings(controls, vs, SEEDABLE_FIXTURES, NO_LEDGER);
	expect(findings.length, `the derived floor must reject it and name both: ${findings.join(" | ")}`).toBe(2);
	expect(findings.join("\n")).toContain("b.delete");
	expect(findings.join("\n")).toContain("c.delete");
	// The finding must NAME the id. A count is the one thing a reader cannot act on.
	expect(findings.join("\n")).toContain("owed a measurement");
});

test("self-test — withholding on a `missing` or `inert` entry stays GREEN", async () => {
	// A recorded DEFECT is not a claim. The floor must not manufacture work out of an entry that
	// already says the confirmation is absent — that is the over-reporting direction, and it would
	// push the next reader to silence the floor rather than seed a fixture.
	const controls = [floorEntry("byo.chart.detach", "missing", "project"), floorEntry("account.delete", "inert", "none")];
	expect(owedFindings(controls, [withheldVerdict("byo.chart.detach"), withheldVerdict("account.delete")], SEEDABLE_FIXTURES, NO_LEDGER)).toEqual([]);
});

test("self-test — an entry whose fixture is UNSEEDABLE is not owed, so a real gap is not manufactured work", async () => {
	// ⚠ SYNTHETIC FIXTURE NAME, for the same reason as direction 3's test above — this is the SECOND
	// time the coupling bit. It read `"team-with-a-member"`, a fixture that was genuinely unseeded
	// when #4646 was written; #4458 wrote a seeder for it, the entry became owed, and this test
	// failed for a reason that had nothing to do with the rule it guards.
	//
	// The lesson is general enough to state: a self-test for "what happens when X is ABSENT" must not
	// name a real X that somebody's job is to add. Both sites now use a name no seeder will hold, so
	// they assert the rule rather than a snapshot of today's coverage.
	const controls = [floorEntry("a.delete", "confirmed", "a-fixture-no-seeder-writes")];
	expect(owedFindings(controls, [withheldVerdict("a.delete")], SEEDABLE_FIXTURES, NO_LEDGER)).toEqual([]);
});

test("self-test — every OWED control measured is the pass", async () => {
	const controls = [floorEntry("a.delete", "confirmed", "project"), floorEntry("b.delete", "confirmed", "none")];
	expect(owedFindings(controls, [measuredVerdict("a.delete"), measuredVerdict("b.delete")], SEEDABLE_FIXTURES, NO_LEDGER)).toEqual([]);
});

test("self-test — the UNREACHED ledger fails in BOTH directions, against the REAL registry", async () => {
	// This one drives the REAL `UNREACHED` and the REAL `CONTROLS`, which is what makes it the
	// ledger's own test rather than a test of a ledger shape. Every other floor self-test builds a
	// synthetic registry and passes `NO_LEDGER`.
	const declared = [...UNREACHED.keys()];
	expect(declared.length, "an empty ledger would make this test vacuous").toBeGreaterThan(0);

	// A ledger line that OUTLIVES its subject is the silent failure: it suppresses a real finding
	// forever. So every declared id must still be a real entry that would otherwise be owed.
	for (const id of declared) {
		const entry = CONTROLS.find((c) => c.id === id);
		expect(entry, `UNREACHED names "${id}", which is not in the registry — delete the line, or fix the id`).toBeTruthy();
		expect(entry?.status, `UNREACHED names "${id}", which the registry does not record "confirmed" — it suppresses nothing`).toBe("confirmed");
		expect(SEEDABLE_FIXTURES.has(String(entry?.fixture)), `UNREACHED names "${id}", whose fixture "${entry?.fixture}" is not seedable — it suppresses nothing`).toBe(true);
	}

	const owed = owedIds(CONTROLS, SEEDABLE_FIXTURES, UNREACHED);
	expect(owed, "the floor must owe something, or it is a floor at zero").not.toEqual([]);

	// Direction A — everything owed measured, everything declared withheld: silent, by design.
	const honest = [...owed.map(measuredVerdict), ...declared.map(withheldVerdict)];
	expect(owedFindings(CONTROLS, honest, SEEDABLE_FIXTURES, UNREACHED)).toEqual([]);

	// Direction B — a declared entry the run MEASURED: loud, and it says to delete the line.
	const flipped = [...owed.map(measuredVerdict), measuredVerdict(declared[0]), ...declared.slice(1).map(withheldVerdict)];
	const findings = owedFindings(CONTROLS, flipped, SEEDABLE_FIXTURES, UNREACHED);
	expect(findings.join("\n")).toContain("delete the line");
	expect(findings.join("\n")).toContain(declared[0]);

	// Direction C — an owed control withheld: the #4646 defect, on the real registry.
	const dishonest = [...owed.slice(1).map(measuredVerdict), withheldVerdict(owed[0]), ...declared.map(withheldVerdict)];
	const owedFail = owedFindings(CONTROLS, dishonest, SEEDABLE_FIXTURES, UNREACHED);
	expect(owedFail.join("\n")).toContain("owed a measurement");
	expect(owedFail.join("\n")).toContain(owed[0]);
});

/**
 * The agent components the assistant MODAL imports and the docked PANEL does not, as registry
 * `surface` paths — the controls that exist only after the panel's expand step.
 *
 * Read from the two chrome files rather than listed, so a component moved into or out of the panel
 * changes the answer without anyone editing this file. ⚠ BOUNDARY: DIRECT `@/components/agent/…`
 * imports only. A control one import deeper (`widget-card.tsx`, inside `widget-grid.tsx`) or one
 * handed to the modal as a prop (the artifact gallery, the knowledge panel) is not in this set.
 * Those four entries (`agent.widget.remove`, `agent.artifact.delete`, `agent.artifact.unshare`,
 * `agent.knowledge.delete`) take the step since #5659, and nothing HERE would notice one dropping
 * it: what would is direction 1 of `owedFindings` on the gate run, which fails an owed entry that
 * withholds — loud, but only live.
 */
function modalOnlySurfaces(modalSrc: string, panelSrc: string): Set<string> {
	const imports = (src: string): Set<string> =>
		new Set([...src.matchAll(/from "@\/components\/agent\/([^"]+)"/g)].map((m) => `apps/console/components/agent/${m[1]}.tsx`));
	const inPanel = imports(panelSrc);
	return new Set([...imports(modalSrc)].filter((s) => !inPanel.has(s)));
}

test("self-test — a control mounted only by the assistant MODAL reaches through the panel's expand step", async () => {
	// #5640: `agent.thread.delete` reached with `[{open: "Ask AI"}]` alone, which opens the PANEL.
	// The rail that renders "Delete chat …" is imported only by `elench-modal.tsx`, so every run
	// withheld "not rendered" — an entry one click short of its control, for as long as it existed.
	const agentDir = path.resolve(__dirname, "..", "..", "components", "agent", "elench");
	const modalSrc = readFileSync(path.join(agentDir, "elench-modal.tsx"), "utf8");
	const panelSrc = readFileSync(path.join(agentDir, "elench-panel.tsx"), "utf8");

	// The step's NAME is read off the button that calls `maximize`, so a relabel fails here rather
	// than turning every entry below back into a silent withhold.
	// Either form: the literal, or `aria-label={t("key")}` resolved through the panel's namespace in the
	// ENGLISH catalogue (the audit runs in English), so translating the panel does not blind this.
	const expand = englishAriaLabelBefore(panelSrc, "onClick=\\{maximize\\}");
	expect(
		expand,
		"elench-panel.tsx has no `aria-label` (literal, or a translator key the English catalogue holds) on a button whose onClick is `maximize` — the reach step cannot be named",
	).toBeTruthy();

	const modalOnly = modalOnlySurfaces(modalSrc, panelSrc);
	expect(modalOnly.has("apps/console/components/agent/thread-rail.tsx"), "the thread rail is no longer modal-only — re-read #5640 before trusting this test").toBe(true);

	const subjects = CONTROLS.filter((c) => modalOnly.has(c.surface) && !UNREACHED.has(c.id));
	expect(subjects.map((c) => c.id), "no measured entry sits on a modal-only surface, so this test asserts nothing").toContain("agent.thread.delete");
	for (const c of subjects) {
		expect(
			(c.reach ?? []).some((step) => step.open === expand),
			`${c.id} lives on ${c.surface}, which only elench-modal.tsx mounts; its reach must take {open: "${expand}"} or it is withheld "not rendered" on every run`,
		).toBe(true);
	}

	// The modal shows the rail only at `lg` and wider (`hidden … lg:flex`). Below that, no reach
	// step can render it — so the project this suite runs in must be at least that wide.
	if (/\bhidden\b[^"]*\blg:flex\b/.test(modalSrc)) {
		// No fallback width: a project with no declared viewport is a finding here, not a 1280 assumed.
		const width = test.info().project.use.viewport?.width;
		expect(width, "the project declares no viewport, so whether the `lg:flex` rail can render is unknown").toBeDefined();
		expect(width ?? 0, "the thread rail is `hidden … lg:flex`; a viewport under 1024px cannot render it").toBeGreaterThanOrEqual(1024);
	}
});

test("self-test — SEEDABLE_FIXTURES cannot be EMPTIED to silence the floor", async () => {
	// The escape route a floor like this invites: drop a fixture from the seedable set and every
	// finding about it disappears. Direction 3 closes it — a control the run reached whose fixture
	// the set does not name is itself a failure, so the set can only understate reality loudly.
	//
	// ⚠ THE FIXTURE NAME IS SYNTHETIC, AND IT HAS TO BE. This read `"fleet-pool"` — a real fixture
	// that was genuinely unseeded when the test was written — and #4458 wrote a seeder for it, which
	// put it in `SEEDABLE_FIXTURES` and made direction 3 stop firing. The test then failed for a
	// reason that had nothing to do with the rule it guards. A name no seeder will ever hold is the
	// only input that keeps this assertion about the RULE rather than about today's coverage.
	const controls = [floorEntry("a.delete", "confirmed", "a-fixture-no-seeder-writes")];
	const findings = owedFindings(controls, [measuredVerdict("a.delete")], SEEDABLE_FIXTURES, NO_LEDGER);
	expect(findings.join("\n")).toContain("understates what this");
	expect(findings.join("\n")).toContain("a-fixture-no-seeder-writes");
});

test("self-test — a control that recorded NO verdict at all is a finding, not an absence", async () => {
	const controls = [floorEntry("a.delete", "confirmed", "project")];
	const findings = owedFindings(controls, [], SEEDABLE_FIXTURES, NO_LEDGER);
	expect(findings.join("\n")).toContain("recorded no verdict at all");
});

// ── the fixture ledger's own test ───────────────────────────────────────────────────────────────
//
// `destructive-actions.yaml` declares a `fixture:` on every entry — "what must exist for this
// control to render" — and until #4458 NOTHING read that column. Not this spec, not `context.ts`,
// not `scripts/check-destructive-actions.mjs`. A column no instrument reads cannot be wrong, which
// is how 35 distinct fixtures came to be declared against the two `seedRouteFixtures` writes, and
// why 42 of the 47 controls could only ever be withheld. (42, measured — #4458's title says ~40 of
// 46, which was one control out of date and did not count `active-job`, whose seeded job is a
// FINISHED deploy and so is not the fixture `jobs.cancel` declares.)
//
// The test below is the reader. It is PURE — registry in, findings out, no page and no database —
// so it reports the gap on a laptop, before an environment exists, which is the half of this unit
// that could be established without one.
//
// ⚠ IT IS NOT A SUBSTITUTE FOR A RUN. It asks whether every declared fixture has a SEEDER, not
// whether that seeder's rows make the control render. Those are different questions and the second
// needs a browser and a database. The bound is stated here because a green fixture ledger over a
// suite that still withholds 40 controls is exactly the "true assertion about the wrong thing" this
// file's header calls the repo's most expensive defect — the run's own `not-measured` reasons, which
// now NAME the fixture, are what answers the second question.

test("every fixture the registry declares is seeded, or declared unseedable with its reason", async () => {
	const coverage = fixtureCoverage(CONTROLS, FIXTURE_SEEDERS, UNSEEDABLE);
	const controls = controlsByCoverage(CONTROLS, coverage);
	// Printed on every run, pass or fail. The CONTROL counts, not the fixture counts: "33 of 35
	// fixtures unseeded" and "40 of 47 controls unmeasurable" are the same fact, and the second is
	// the one the gate reports and the one a reader acts on.
	console.log(
		`destructive fixtures: ${coverage.seedable.length} seeded, ${coverage.declaredUnseedable.length} declared unseedable, ` +
			`${coverage.unaccounted.length} unaccounted of ${declaredFixtures(CONTROLS).length} declared ` +
			`— covering ${controls.seedable}, ${controls.declaredUnseedable} and ${controls.unaccounted} of ${CONTROLS.length} controls.`,
	);
	// The lists are PRINTED, not counted. A boolean assertion about a structure that does not show
	// the structure when it fails sends the reader back to the run log to reconstruct it.
	expect(
		coverage.unaccounted,
		`${coverage.unaccounted.length} declared fixtures have neither a seeder nor a declared reason, so ` +
			`${controls.unaccounted} controls can only ever be withheld:\n` +
			coverage.unaccounted.map((f) => `  · ${f}`).join("\n") +
			"\n\nWrite the seeder in e2e/audit/fixtures-destructive.ts, or add the fixture to UNSEEDABLE with what blocks it.",
	).toEqual([]);
	expect(
		coverage.problems,
		`the fixture ledgers no longer describe the registry:\n${coverage.problems.map((p) => `  · ${p}`).join("\n")}`,
	).toEqual([]);
});

// ── the ledger arithmetic, driven in every direction ────────────────────────────────────────────
//
// `fixtureCoverage` is what decides whether an unseeded fixture is a FINDING or a recorded decision,
// so a defect in it is invisible by construction: it does not make the suite red, it makes the suite
// call a gap a decision. It takes both ledgers as PARAMETERS for exactly this reason — a version
// reading the module's own maps could only be driven against whatever they happen to hold, and those
// are the things under test.
//
// Six directions, and the last three are the ones that matter. Under-coverage is loud on its own; an
// exception that OUTLIVES its subject is silent, and would suppress a real finding forever.

/** A registry-shaped entry for the fixture ledger's self-tests. */
function fixtureEntry(id: string, fixture?: string): ControlEntry {
	return { id, route: "/self-test", surface: "apps/console/e2e/audit/destructive.spec.ts", mutation: "", fixture };
}

/** A seeder that writes nothing — these tests assert the ARITHMETIC, never a row. */
const NO_OP_SEEDER: FixtureSeeder = { writes: "nothing", seed: async () => {} };

test("self-test — SEEDABLE_FIXTURES is DERIVED, so a fixture with a seeder is never excluded from the floor", async () => {
	// THE SEAM BETWEEN #4646 AND #4458, ASSERTED. The floor asks "can this spec seed what that claim
	// needs?" and `SEEDABLE_FIXTURES` is the answer; while that answer was a hand-written literal,
	// writing a seeder bought nothing until somebody also remembered to edit the set — and
	// forgetting was silent in the direction that matters, because an unlisted fixture keeps its
	// controls OUT of the floor and therefore green.
	//
	// This is the test that fails if the literal ever comes back. It is close to tautological
	// against the one-line derivation, and that is the point: the mutation it exists to kill is a
	// one-line edit.
	for (const fixture of FIXTURE_SEEDERS.keys()) {
		expect(SEEDABLE_FIXTURES.has(fixture), `"${fixture}" has a seeder but the floor does not count it as seedable`).toBe(true);
	}
	expect(SEEDABLE_FIXTURES.size, "the floor's seedable set and the seeder map must be the same list, not two").toBe(FIXTURE_SEEDERS.size);
});

test("self-test — a declared fixture with a seeder is SEEDABLE, and one with a reason is a DECISION", async () => {
	const controls = [fixtureEntry("a", "alpha"), fixtureEntry("b", "beta")];
	const coverage = fixtureCoverage(controls, new Map([["alpha", NO_OP_SEEDER]]), new Map([["beta", "it is a Stripe object"]]));
	expect(coverage.seedable).toEqual(["alpha"]);
	expect(coverage.declaredUnseedable).toEqual(["beta"]);
	expect(coverage.unaccounted).toEqual([]);
	expect(coverage.problems).toEqual([]);
});

test("self-test — a declared fixture with NEITHER is UNACCOUNTED, which is the finding #4458 records", async () => {
	const controls = [fixtureEntry("a", "alpha"), fixtureEntry("b", "beta")];
	const coverage = fixtureCoverage(controls, new Map([["alpha", NO_OP_SEEDER]]), new Map());
	expect(coverage.unaccounted).toEqual(["beta"]);
	// Distinguishable from a decision: "nobody wrote it" and "we decided not to" have different
	// fixes, and a shared silence is how 33 unwritten fixtures read as a settled state for a month.
	expect(coverage.declaredUnseedable).toEqual([]);
});

test("self-test — an entry with NO fixture contributes nothing, rather than a fixture named undefined", async () => {
	const coverage = fixtureCoverage([fixtureEntry("a"), fixtureEntry("b", "  ")], new Map(), new Map());
	expect(declaredFixtures([fixtureEntry("a"), fixtureEntry("b", "  ")])).toEqual([]);
	expect(coverage.unaccounted).toEqual([]);
	expect(coverage.problems).toEqual([]);
});

test("self-test — an UNSEEDABLE line that outlived its subject is a PROBLEM, not a silent no-op", async () => {
	// The direction that matters. An undeclared gap is loud; a ledger line whose fixture the
	// registry no longer declares suppresses nothing today and would suppress a real finding the
	// moment the name came back. So it must only ever be able to shrink.
	const coverage = fixtureCoverage([fixtureEntry("a", "alpha")], new Map([["alpha", NO_OP_SEEDER]]), new Map([["gone", "a reason"]]));
	expect(coverage.problems.join("\n")).toContain('UNSEEDABLE names "gone"');
	expect(coverage.problems.join("\n")).toContain("outlived its subject");
});

test("self-test — a SEEDER for a fixture nothing declares is a PROBLEM too", async () => {
	const coverage = fixtureCoverage([fixtureEntry("a", "alpha")], new Map([["alpha", NO_OP_SEEDER], ["gone", NO_OP_SEEDER]]), new Map());
	expect(coverage.problems.join("\n")).toContain('FIXTURE_SEEDERS writes "gone"');
	expect(coverage.unaccounted).toEqual([]);
});

test("self-test — a fixture claimed by BOTH ledgers is a PROBLEM, and is counted as seeded", async () => {
	// Without this the cheapest way past a failing seeder would be to add an UNSEEDABLE line beside
	// it and leave both — a guard whose cheapest escape route deepens the defect is worse than none.
	const coverage = fixtureCoverage([fixtureEntry("a", "alpha")], new Map([["alpha", NO_OP_SEEDER]]), new Map([["alpha", "a reason"]]));
	expect(coverage.problems.join("\n")).toContain("BOTH seeded and declared unseedable");
	expect(coverage.seedable).toEqual(["alpha"]);
	expect(coverage.declaredUnseedable).toEqual([]);
});

test("self-test — the control counts are over CONTROLS, so one fixture serving three is counted three times", async () => {
	// `connected-cloud-identity` is one fixture and five controls. A report in fixtures understates
	// the gap by a factor of five on that row alone, which is why the control count is what is
	// printed.
	//
	// ⚠ EVERY CLASS CARRIES A SHARED FIXTURE, and that is the whole test. The first version of it
	// put all four controls in ONE class, and a mutation that made `controlsByCoverage` count
	// distinct fixtures instead of controls SURVIVED it — the assertion was true and was about the
	// wrong thing. A class whose fixtures are all distinct cannot tell the two counts apart.
	const controls = [
		fixtureEntry("a", "seeded-shared"),
		fixtureEntry("b", "seeded-shared"),
		fixtureEntry("c", "seeded-shared"),
		fixtureEntry("d", "declined-shared"),
		fixtureEntry("e", "declined-shared"),
		fixtureEntry("f", "missing-shared"),
		fixtureEntry("g", "missing-shared"),
		fixtureEntry("h"),
	];
	const coverage = fixtureCoverage(
		controls,
		new Map([["seeded-shared", NO_OP_SEEDER]]),
		new Map([["declined-shared", "a reason"]]),
	);
	expect(coverage.seedable).toEqual(["seeded-shared"]);
	expect(coverage.declaredUnseedable).toEqual(["declined-shared"]);
	expect(coverage.unaccounted).toEqual(["missing-shared"]);
	// Three fixtures, SEVEN controls. Counting fixtures would give 1/1/1 in every class, and the
	// entry with no fixture at all contributes to none of them.
	expect(controlsByCoverage(controls, coverage)).toEqual({ seedable: 3, declaredUnseedable: 2, unaccounted: 2 });
});

test("self-test — `fixtureSeedFailureReason` tells the three fixture failures apart", async () => {
	const seeders = new Map([["alpha", NO_OP_SEEDER]]);
	const unseedable = new Map([["beta", "it is a Stripe object"]]);
	const report: FixtureSeedReport = { seeded: ["alpha"], failed: new Map([["gamma", "column \"nope\" does not exist"]]), entitlement: "granted" };

	// 1. seeded and fine → no fixture reason at all, so the page-level observation stands alone.
	expect(fixtureSeedFailureReason(fixtureEntry("a", "alpha"), report, seeders, unseedable)).toBeNull();
	// 2. a declared decision → says so, and quotes the decision.
	expect(fixtureSeedFailureReason(fixtureEntry("b", "beta"), report, seeders, unseedable)).toContain("by decision: it is a Stripe object");
	// 3. nobody wrote a seeder → names the file the seeder belongs in.
	expect(fixtureSeedFailureReason(fixtureEntry("c", "delta"), report, seeders, unseedable)).toContain("has no seeder in e2e/audit/fixtures-destructive.ts");
	// 4. a seeder RAN and threw → quotes the database's own words, which is the only thing that
	//    tells a renamed column from a missing persona.
	expect(fixtureSeedFailureReason(fixtureEntry("d", "gamma"), { ...report, seeded: [] }, new Map([["gamma", NO_OP_SEEDER]]), unseedable)).toContain(
		'could not be seeded: column "nope" does not exist',
	);
	// 5. the pass never ran at all → distinguishable from all four above.
	expect(fixtureSeedFailureReason(fixtureEntry("a", "alpha"), null, seeders, unseedable)).toContain("the fixture pass did not run");
});
