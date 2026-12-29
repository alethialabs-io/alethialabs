// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { z } from "zod";
import { authorize, currentActor } from "@/lib/authz/guard";
import { shownReceipt } from "@/components/evidence/evidence-derive";
import { verifyReceiptSignature } from "@/lib/evidence/receipt-verify";
import { readTrustedSigningKeys, type TrustedSigningKey } from "@/lib/evidence/trusted-keys";
import { viewableProjectIds } from "@/lib/jobs/visibility";
import { type EvidenceWaiversPage, queryEvidenceWaiversPage, queryOrgEvidence } from "@/lib/queries/evidence";
import { type EvidenceFindings, queryEnvironmentFindings } from "@/lib/queries/evidence-findings";
import { getPdp } from "@/lib/authz";
import { getServiceDb, withActorScope } from "@/lib/db";
import { user } from "@/lib/db/schema";
import { type PendingRenewal, readExceptionPolicy, readPendingRenewal } from "@/lib/evidence/pending-exception";
import { eq } from "drizzle-orm";
import {
	environmentVisible,
	type EvidenceDriftCheck,
	visibleEnvironmentProject,
	type EvidenceHistoryPage,
	queryEvidenceDriftChecks,
	queryEvidenceHistoryPage,
} from "@/lib/queries/evidence-history";
import { type EvidenceListRow, type EvidencePosturePage, listRows, queryEvidencePosturePage } from "@/lib/queries/evidence-posture";
import {
	KEYSET_DEFAULT_LIMIT,
	type KeysetTextPageRequest,
	keysetPageInput,
	keysetTextPageInput,
} from "@/lib/queries/keyset";
import { query } from "@/lib/rpc/base";

// The Evidence surface's reads (day-2 "keep proving it"): the posture table — the verification +
// drift + security roll-up, filtered, grouped and PAGED on the server so the client only renders —
// and the recorded-waivers log. Moved here from the `getOrgEvidence` server action (#6126, ADR 0005
// D1): GET procedures under `/{org}/~/rpc`, so the tenant is the org the ADDRESS names — never the
// session's — and the reads no longer queue behind other server actions.

/** A filter list as it travels: short strings, a bounded count. Unknown values are dropped later. */
const filterList = z.array(z.string().max(64)).max(32).optional();

/**
 * The posture table's input: its filters (the normalized query, `normalizeEvidenceQuery`) and the
 * paging half — an opaque keyset text cursor over `(row sort text, environment id)` and a limit that
 * counts environments (lib/queries/evidence-posture.ts). Every filter is optional — omitted means
 * "no filter". Values are plain strings because they are whatever a link carried; the builder narrows
 * them to the known keys, so input cannot widen a filter.
 */
const evidencePageInput = z.object({
	/** Case-insensitive match over project / environment / region / cloud. */
	search: z.string().max(200).optional(),
	/** Restrict to these states (stopped / drift / exception / never / matches; OR semantics). */
	state: filterList,
	/** Restrict to these project ids. */
	project: filterList,
	/** Restrict to these cloud facet keys (cloud slugs or "other"). */
	cloud: filterList,
	...keysetTextPageInput("uuid"),
});

/** Filters describing the current Evidence view (the paging half excluded). */
export type EvidenceQuery = Omit<z.output<typeof evidencePageInput>, "cursor" | "limit">;

/**
 * One page of the addressed org's posture table, over the projects the reader may view. Evidence
 * rows follow project visibility: a member denied `view` on a project sees none of its environments,
 * posture or waivers. The project set is the one job visibility follows (`viewableProjectIds`,
 * lib/jobs/visibility.ts), memoized per render; the roll-up intersects it with the addressed org's
 * own projects (lib/queries/evidence.ts). The personal scope is an org like any other here: its
 * projects carry `org_id = user_id`, so a person's own environments show up rather than "No
 * environments yet".
 */
export async function readOrgEvidence(
	input: EvidenceQuery & Partial<KeysetTextPageRequest> = {},
): Promise<EvidencePosturePage> {
	const { cursor, limit = KEYSET_DEFAULT_LIMIT, ...filters } = input;
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	const page = await queryEvidencePosturePage(actor.orgId, projectIds, filters, { cursor, limit });
	return withSignatureVerdicts(page);
}

/**
 * Decides, on the server, whether each receipt on the page is signed, whether its signature matches,
 * and whose key it is bound to (S6): `verifyReceiptSignature` over the trusted-key set, the same pair
 * `alethia verify receipt` and the MCP `get_evidence` tool use, so the page can say "Signed with
 * Alethia's runner key … the signature matches" only when that is true. The set is read once per
 * page under the CLI route's own gate (`view` on the organization); a set that cannot be read is not
 * a refusal of the page — every verdict degrades to `self` and says why, never to "trusted".
 *
 * `readTrusted` reads that set. The default asks under the session's actor; the CLI route
 * (app/api/cli/evidence) passes its own already-authorized actor's read.
 */
export async function withSignatureVerdicts<P extends { rows: EvidenceListRow[] }>(
	page: P,
	readTrusted: () => Promise<TrustedSigningKey[]> = async () => readTrustedSigningKeys(await authorize("view", { type: "org" })),
): Promise<P> {
	if (!page.rows.some((r) => shownReceipt(r))) return page;
	const trusted = await readTrusted().catch((err: unknown) =>
		err instanceof Error ? err : new Error("the trusted-key set could not be read"),
	);
	return {
		...page,
		rows: page.rows.map((row) => {
			// The receipt the page shows: the apply in force, else the latest verdict's (a plan's).
			const shown = shownReceipt(row);
			if (!shown) return row;
			const v = verifyReceiptSignature(shown.receipt, trusted);
			return { ...row, signature: { ok: v.ok, verified: v.verified, trust: v.trust, keyId: v.key_id } };
		}),
	};
}

/**
 * The recorded-waivers list's input: the paging half only (an opaque cursor, a limit). The list has
 * no filter bar, so there are no filter fields beside it.
 */
const evidenceWaiversInput = z.object({ ...keysetPageInput("uuid") });

/**
 * One page of the addressed org's recorded waivers — in force and expired, newest first — over the
 * projects the reader may view (the same visibility as {@link readOrgEvidence}; org-level waivers are
 * org-wide). Keyset-paged (#7488): every waiver is reachable, none is cut at a cap.
 */
export async function readOrgEvidenceWaivers(
	input: z.infer<typeof evidenceWaiversInput>,
): Promise<EvidenceWaiversPage> {
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	return queryEvidenceWaiversPage(actor.orgId, projectIds, { cursor: input.cursor, limit: input.limit });
}

/** At most this many environments in one "as of" read — the export's own limit (EXPORT_LIMITS). */
const AS_OF_CAP = 100;

/** An "as of" read: the end of the day asked about (an instant), and optionally one environment. */
const evidenceAsOfInput = z.object({
	at: z.string().datetime({ offset: true }),
	environmentId: z.string().uuid().optional(),
});

/** The environments as they stood at `at`, and whether there were more than the cap. */
export interface EvidenceAsOf {
	at: string;
	rows: EvidenceListRow[];
	truncated: boolean;
}

/**
 * The environments the reader may view as they stood at `at` (SPEC §2.6): the apply in force then, the
 * drift check and scan that were latest then, the exceptions in force then — what the as-of chain and
 * the export's summary sheet show. The same visibility as {@link readOrgEvidence}; a time after now
 * reads now. With `environmentId`, only that environment (none when it is not the reader's to see).
 */
export async function readEvidenceAsOf(input: z.infer<typeof evidenceAsOfInput>): Promise<EvidenceAsOf> {
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	const at = new Date(Math.min(Date.parse(input.at), Date.now()));
	const all = listRows(await queryOrgEvidence(actor.orgId, projectIds, at), at.getTime());
	const scoped = input.environmentId ? all.filter((r) => r.environmentId === input.environmentId) : all;
	const page = await withSignatureVerdicts({ rows: scoped.slice(0, AS_OF_CAP) });
	return { at: at.toISOString(), rows: page.rows, truncated: scoped.length > AS_OF_CAP };
}

/** The findings read's input: one environment, by id. */
const evidenceFindingsInput = z.object({ environmentId: z.string().uuid() });

/**
 * One environment's vulnerability findings (S11), for the checks window — null when it is not an
 * environment of a project the reader may view in the addressed org (the list's visibility).
 */
export async function readEnvironmentFindings(
	input: z.infer<typeof evidenceFindingsInput>,
): Promise<EvidenceFindings | null> {
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	return queryEnvironmentFindings(actor.orgId, projectIds, input.environmentId);
}

/** One environment's history: the environment, and the paging half over its applies. */
const evidenceHistoryInput = z.object({ environmentId: z.string().uuid(), ...keysetPageInput("uuid") });

/**
 * One page of an environment's earlier applies, newest first (S8, lib/queries/evidence-history.ts), over the projects the reader may view — the same
 * visibility as {@link readOrgEvidence}. Each apply carries the server's signature verdict (S6),
 * decided against the trusted-key set read once for the page.
 */
export async function readEnvironmentHistory(input: z.infer<typeof evidenceHistoryInput>): Promise<EvidenceHistoryPage> {
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	const page = await queryEvidenceHistoryPage(actor.orgId, projectIds, input.environmentId, {
		cursor: input.cursor,
		limit: input.limit,
	});
	if (page.rows.length === 0) return page;
	const trusted = await authorize("view", { type: "org" })
		.then((a) => readTrustedSigningKeys(a))
		.catch((err: unknown) => (err instanceof Error ? err : new Error("the trusted-key set could not be read")));
	return {
		...page,
		rows: page.rows.map((row) => {
			const v = verifyReceiptSignature(row.receipt, trusted);
			return { ...row, signature: { ok: v.ok, verified: v.verified, trust: v.trust, keyId: v.key_id } };
		}),
	};
}

/** The environment a drift-check read is about. */
const driftChecksInput = z.object({ environmentId: z.string().uuid() });

/** An environment's drift checks, and which environment they are for (null when not the reader's to see). */
export interface EvidenceDriftChecksRead {
	environmentId: string | null;
	checks: EvidenceDriftCheck[];
}

/** An environment's recent drift checks, oldest first, for the tick strip (S7); same visibility. */
export async function readEnvironmentDriftChecks(input: z.infer<typeof driftChecksInput>): Promise<EvidenceDriftChecksRead> {
	const actor = await currentActor();
	const projectIds = await viewableProjectIds(actor);
	if (!(await environmentVisible(actor.orgId, projectIds, input.environmentId))) return { environmentId: null, checks: [] };
	return {
		environmentId: input.environmentId,
		checks: await queryEvidenceDriftChecks(actor.orgId, projectIds, input.environmentId),
	};
}

/** What the exception windows need beyond the page row: the org's limit and a waiting renewal. */
export interface ExceptionContext {
	/** The environment this answered for: set only when it is the reader's to see. */
	environmentId: string | null;
	/** The longest an exception may run in this organization, in hours (S4: the owner's setting, else 168). */
	capHours: number;
	/**
	 * The reader holds `deploy` on the environment's project: granting, renewing and ending its
	 * exceptions are theirs. Asked quietly; false when no environment was named or it is not visible.
	 */
	canDeploy: boolean;
	/** The renewal the environment's next deploy will carry, with its author's name; null when none waits. */
	renewal: (PendingRenewal & { byName: string | null }) | null;
}

/** The environment an exception window is about; omitted for the org's limit alone. */
const exceptionContextInput = z.object({ environmentId: z.string().uuid().optional() });

/**
 * The exception windows' read: the org's limit, and the renewal waiting on `environmentId` — only when
 * that environment is one the reader may view (the page's visibility); otherwise no renewal.
 */
export async function readExceptionContext(input: z.infer<typeof exceptionContextInput>): Promise<ExceptionContext> {
	const actor = await currentActor();
	const projectId = input.environmentId
		? await visibleEnvironmentProject(actor.orgId, await viewableProjectIds(actor), input.environmentId)
		: null;
	const visible = projectId !== null;
	const canDeploy = projectId ? (await getPdp().can(actor, "deploy", { type: "project", id: projectId })).allowed : false;
	const { policy, renewal } = await withActorScope(actor, async (tx) => ({
		policy: await readExceptionPolicy(tx, actor.orgId),
		renewal: visible && input.environmentId ? await readPendingRenewal(tx, input.environmentId) : null,
	}));
	let byName: string | null = null;
	if (renewal) {
		const [person] = await getServiceDb().select({ name: user.name }).from(user).where(eq(user.id, renewal.by)).limit(1);
		byName = person?.name ?? null;
	}
	return {
		environmentId: visible && input.environmentId ? input.environmentId : null,
		capHours: policy.capHours,
		canDeploy,
		renewal: renewal ? { ...renewal, byName } : null,
	};
}

/** The settings card's answer: the stored limit, the one in force, and whether the viewer may change it. */
export interface ExceptionPolicyRead {
	/** The owner's choice; null when none was made (the default applies). */
	maxHours: number | null;
	capHours: number;
	updatedAt: string | null;
	/** The viewer holds `org:manage_exceptions`. Asked quietly, recorded nowhere. */
	canManage: boolean;
}

/** The organization's exception limit for the settings card. Needs `org:view`. */
export async function readExceptionPolicySettings(): Promise<ExceptionPolicyRead> {
	const actor = await authorize("view", { type: "org" });
	const [policy, can] = await Promise.all([
		withActorScope(actor, (tx) => readExceptionPolicy(tx, actor.orgId)),
		getPdp().can(actor, "manage_exceptions", { type: "org" }),
	]);
	return { ...policy, canManage: can.allowed };
}

/**
 * The evidence domain's reads (ADR 0005 D1, #6126). `page` backs `/{org}/~/evidence`'s posture
 * table, keyset-paged (#7755): the route prefetches its first page in-process for the link's filters
 * and the client walks the same infinite key (`useKeysetList`). `waivers` is the page's
 * recorded-waivers list, read page by page the same way.
 */
export const evidenceRouter = {
	page: query.input(evidencePageInput).handler(({ input }) => readOrgEvidence(input)),
	waivers: query.input(evidenceWaiversInput).handler(({ input }) => readOrgEvidenceWaivers(input)),
	findings: query.input(evidenceFindingsInput).handler(({ input }) => readEnvironmentFindings(input)),
	history: query.input(evidenceHistoryInput).handler(({ input }) => readEnvironmentHistory(input)),
	driftChecks: query.input(driftChecksInput).handler(({ input }) => readEnvironmentDriftChecks(input)),
	asOf: query.input(evidenceAsOfInput).handler(({ input }) => readEvidenceAsOf(input)),
	exceptionContext: query.input(exceptionContextInput).handler(({ input }) => readExceptionContext(input)),
	exceptionPolicy: query.handler(() => readExceptionPolicySettings()),
};
