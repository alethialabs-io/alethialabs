// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The named operator behind a billing script (#9137, Наредба Н-18 Прил. 29 т. 7: "еднозначна
// автентикация на потребителите (операторите)").
//
// The billing scripts (`factura:issue-manual`, `factura:export`) reach the database through the
// shared service credential, so the credential says nothing about WHO ran them. This module answers
// that with the identity the staff app already trusts, verified the same way:
//
//   1. A Cloudflare Access application token for the staff app, from ALETHIA_OPERATOR_ACCESS_TOKEN.
//      The operator gets it with `cloudflared access login <staff app URL>` and then
//      `cloudflared access token -app=<staff app URL>`; Access issues it only after its own sign-in
//      policy (including the second factor it requires) let the person through.
//   2. It is verified by the staff app's own verifier (@repo/platform/access-jwt): RS256 against the
//      team's keys, `iss` the team URL, `aud` the staff app's AUD (CF_ACCESS_TEAM_DOMAIN,
//      CF_ACCESS_AUD). There is NO development stand-in here, unlike the request path: a script run
//      against production is not NODE_ENV=production, so the stand-in would be reachable from it.
//   3. The verified email is authorized by the staff app's lists: an act that issues a document
//      needs PLATFORM_ADMIN_EMAILS; a run that only reads sales records also admits
//      SUPPORT_STAFF_EMAILS.
//   4. It must be one console account (`user.email` is unique), so the record names a person, not
//      an address.
//
// Every run is then recorded in `platform_audit`, the staff app's append-only operator log (its
// trigger refuses UPDATE, DELETE and TRUNCATE for every role): an `attempt` row before the script
// touches a sales record, a `result` row after. An issued manual document also gets a `result` row
// written INSIDE the transaction that takes its number (manual.ts), and programmables.sql refuses to
// commit a manual фактура without one, so no manual document can exist without its operator.

import { accessConfigFrom, verifyAccessToken } from "@repo/platform/access-jwt";
import type { PlatformAuditInput } from "@repo/platform/types";
import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { platformAudit, user } from "@/lib/db/schema";
import { isPlatformAdminEmail } from "@/lib/test-org/platform-admin";

/** The environment variable the operator's Access application token is read from. */
export const OPERATOR_TOKEN_ENV = "ALETHIA_OPERATOR_ACCESS_TOKEN";

/** What a run may do: `act` issues a document; `read` only reads sales records. */
export type OperatorNeed = "act" | "read";

/** A person verified as the operator of one run. */
export interface VerifiedOperator {
	/** The lowercased email the verified Access token names. */
	email: string;
	/** Their console account. */
	userId: string;
}

/** The outcome of resolving the operator. `detail` is a sentence for the person at the terminal. */
export type OperatorResolution =
	| { ok: true; operator: VerifiedOperator }
	| { ok: false; detail: string };

/** Everything the resolution reads from outside, replaceable in tests. */
export interface OperatorIdentityDeps {
	env: Readonly<Record<string, string | undefined>>;
	/** The verifier: the token's lowercased email, or null when it does not verify. */
	verify: typeof verifyAccessToken;
	/** The console account with this email, or null. */
	findUser: (email: string) => Promise<{ id: string } | null>;
}

/** The live dependencies: the process environment, the staff app's verifier, the `user` table. */
const liveDeps: OperatorIdentityDeps = {
	env: process.env,
	verify: verifyAccessToken,
	async findUser(email) {
		const [row] = await getServiceDb().select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
		return row ?? null;
	},
};

/** The lowercased emails of a comma-separated allowlist; empty when unset. */
function allowlist(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

/**
 * Resolves the operator of this run, or says why there is none. Never throws: a database error
 * looking up the account is a refusal like any other, because no identity means no run.
 */
export async function resolveOperator(
	need: OperatorNeed,
	deps: Partial<OperatorIdentityDeps> = {},
): Promise<OperatorResolution> {
	const d: OperatorIdentityDeps = { ...liveDeps, ...deps };
	const token = d.env[OPERATOR_TOKEN_ENV]?.trim();
	if (!token) {
		return {
			ok: false,
			detail:
				`no operator identity: set ${OPERATOR_TOKEN_ENV} to your Cloudflare Access token for the staff app ` +
				"(`cloudflared access login <staff app URL>`, then `cloudflared access token -app=<staff app URL>`)",
		};
	}
	const config = accessConfigFrom(d.env.CF_ACCESS_TEAM_DOMAIN, d.env.CF_ACCESS_AUD);
	if (!config) {
		return { ok: false, detail: "no operator identity: CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must name the staff app's Access application" };
	}
	const email = await d.verify(token, config);
	if (!email) {
		return { ok: false, detail: `no operator identity: ${OPERATOR_TOKEN_ENV} did not verify (expired, or not the staff app's token)` };
	}
	const admin = isPlatformAdminEmail(email, d.env);
	const staff = admin || allowlist(d.env.SUPPORT_STAFF_EMAILS).includes(email);
	if (need === "act" ? !admin : !staff) {
		return {
			ok: false,
			detail:
				need === "act"
					? `${email} is not a platform operator (PLATFORM_ADMIN_EMAILS); issuing a sales document is an operator act`
					: `${email} is not on the staff allowlist (SUPPORT_STAFF_EMAILS or PLATFORM_ADMIN_EMAILS)`,
		};
	}
	try {
		const account = await d.findUser(email);
		if (!account) return { ok: false, detail: `${email} has no console account; an operator is one named account` };
		return { ok: true, operator: { email, userId: account.id } };
	} catch (err) {
		return { ok: false, detail: `the operator's account could not be read: ${err instanceof Error ? err.message : String(err)}` };
	}
}

// ── The record ────────────────────────────────────────────────────────────────

/** The `platform_audit` actions the billing scripts record. */
export const OPERATOR_ACTIONS = {
	issueManualFactura: "issue_manual_factura",
	issueManualCreditNote: "issue_manual_credit_note",
	exportFacturi: "export_facturi",
} as const;

/** One of {@link OPERATOR_ACTIONS}. */
export type OperatorAction = (typeof OPERATOR_ACTIONS)[keyof typeof OPERATOR_ACTIONS];

/** One `platform_audit` row, as the billing scripts write it. */
export type OperatorAuditRow = typeof platformAudit.$inferInsert;

/** Inserts one `platform_audit` row on the service connection. */
export type OperatorAuditWrite = (row: OperatorAuditRow) => Promise<unknown>;

/** The live writer. */
export const writeOperatorAudit: OperatorAuditWrite = (row) => getServiceDb().insert(platformAudit).values(row);

/** What a run is recorded as. */
export interface OperatorRunEntry {
	action: OperatorAction;
	/** The organization the run is for, when it is for one. */
	orgId: string | null;
	/** What the operator asked for, e.g. `dry run of manual фактура key paddle-market:2026-12`. */
	reason: string;
	input?: PlatformAuditInput;
}

/** The text a row's `detail` names the operator with, so the record reads on its own. */
export function operatorDetail(operator: VerifiedOperator, what: string): string {
	return `${what}; operator ${operator.email} (console account ${operator.userId}, verified Cloudflare Access token)`;
}

/**
 * Runs `run` between an `attempt` row and a `result` row in `platform_audit`, the way every staff
 * act is recorded (@repo/platform/audit). The attempt is committed before `run` starts, so a run that
 * crashes is still on record; `run`'s answer decides the outcome, and an exception is recorded as
 * `error` and rethrown.
 */
export async function withOperatorRecord<T>(
	operator: VerifiedOperator,
	entry: OperatorRunEntry,
	run: () => Promise<{ value: T; ok: boolean; detail: string }>,
	write: OperatorAuditWrite = writeOperatorAudit,
): Promise<T> {
	const base = {
		actorEmail: operator.email,
		action: entry.action,
		targetOrgId: entry.orgId,
		input: entry.input ?? {},
		reason: entry.reason,
	};
	await write({ ...base, phase: "attempt", detail: operatorDetail(operator, "started") });
	try {
		const out = await run();
		await write({
			...base,
			phase: "result",
			outcome: out.ok ? "ok" : "error",
			detail: operatorDetail(operator, out.detail),
		});
		return out.value;
	} catch (err) {
		await write({
			...base,
			phase: "result",
			outcome: "error",
			detail: operatorDetail(operator, err instanceof Error ? err.message : String(err)),
		});
		throw err;
	}
}

/** The fields of an issued manual document the record names. */
export interface IssuedManualDocument {
	number: string;
	kind: "invoice" | "credit_note";
	organizationId: string | null;
	manualKey: string | null;
}

/**
 * The `platform_audit` row that names the operator of an issued manual document, written in the
 * transaction that took its number (manual.ts). `input.invoiceRef` is the document number: it is what
 * programmables.sql looks for at COMMIT, and what a reader traces the document to its operator by.
 */
export function issuedDocumentRecord(operator: VerifiedOperator, doc: IssuedManualDocument): OperatorAuditRow {
	const creditNote = doc.kind === "credit_note";
	return {
		actorEmail: operator.email,
		action: creditNote ? OPERATOR_ACTIONS.issueManualCreditNote : OPERATOR_ACTIONS.issueManualFactura,
		targetOrgId: doc.organizationId,
		input: { invoiceRef: doc.number },
		reason: `manual ${creditNote ? "credit note" : "фактура"} under key ${doc.manualKey ?? "(none)"}`,
		phase: "result",
		outcome: "ok",
		detail: operatorDetail(operator, `issued ${creditNote ? "credit note" : "фактура"} ${doc.number}`),
	};
}

/** What {@link runAsOperator} reaches outside itself, replaceable in tests. */
export interface RunAsOperatorDeps {
	resolve: (need: OperatorNeed) => Promise<OperatorResolution>;
	write: OperatorAuditWrite;
	err: (line: string) => void;
}

/**
 * A script's whole run as a named operator: resolves the operator for `need` and, without one,
 * prints why and returns exit code 1 before `body` runs (so no sales record is read); with one, runs
 * `body` between its `platform_audit` attempt and result rows. Returns `body`'s exit code.
 */
export async function runAsOperator(
	need: OperatorNeed,
	entry: OperatorRunEntry,
	body: () => Promise<number>,
	deps: Partial<RunAsOperatorDeps> = {},
): Promise<number> {
	const d: RunAsOperatorDeps = {
		resolve: (n) => resolveOperator(n),
		write: writeOperatorAudit,
		err: (line) => console.error(line),
		...deps,
	};
	const resolved = await d.resolve(need);
	if (!resolved.ok) {
		d.err(`refused: ${resolved.detail}`);
		return 1;
	}
	return withOperatorRecord(
		resolved.operator,
		entry,
		async () => {
			const code = await body();
			return { value: code, ok: code === 0, detail: `exit ${code}` };
		},
		d.write,
	);
}
