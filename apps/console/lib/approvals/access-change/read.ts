// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Reading access change requests as the approvals surface shows them (EDN-P1, #8737): the effective
// status (a waiting row past its expiry reads `expired`), the digest prefix both sides are shown, and
// the names of the people and the agent involved. Every read takes a transaction the caller opened in
// the viewer's tenancy scope and names the org as well; whether the viewer may see access changes at
// all is the caller's question (`mayDecideAccessChanges`, ./decide.ts).

import { and, asc, count, desc, eq, gt, ilike, inArray, isNotNull, ne, not, or, type SQL, sql } from "drizzle-orm";
import type { CredentialKind } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { likeTerm } from "@/lib/db/like";
import { accessChangeRequests, cliServiceTokens, oauthClient, user } from "@/lib/db/schema";
import type { AccessChangeJson, AccessChangeRow } from "@/lib/db/schema/access-change";
import {
	type KeysetPosition,
	keysetAfter,
	keysetAscAfter,
	keysetAscOrderBy,
	keysetOrderBy,
	keysetSortKey,
} from "@/lib/queries/keyset";
import type { Executor } from "../binding";
import { digestPrefix } from "./change";
import { ACCESS_CHANGE_PENDING_MAX, ACCESS_CHANGE_TTL_DAYS } from "./request";
import { ACCESS_FEATURE_LABEL, type AccessChangeRequestStatus } from "./vocabulary";

/** One access change as the approvals surface shows it. Never carries a secret: the row holds none. */
export interface AccessChangeItem {
	id: string;
	feature: AccessChangeRow["feature"];
	/** The setting's name. */
	feature_label: string;
	tool: string;
	summary: string;
	/** The change the approver is asked to make, as the setting's write takes it. */
	change: AccessChangeJson;
	digest_prefix: string;
	status: AccessChangeRequestStatus;
	/** The requester's note. UNTRUSTED text, rendered as data. */
	note: string | null;
	requester_user_id: string;
	requester_name: string | null;
	requester_credential: CredentialKind;
	requester_credential_ref: string | null;
	/** The OAuth client's or service token's name, when the credential names one. */
	requester_credential_name: string | null;
	/** The icon an OAuth client registered, for a connected agent. */
	requester_credential_icon: string | null;
	approver_name: string | null;
	created_at: string;
	expires_at: string;
	decided_at: string | null;
	/** The decider's reason for rejecting. UNTRUSTED text. */
	decision_reason: string | null;
	/** Why the write failed, when it did. */
	outcome: string | null;
	applied_at: string | null;
}

/** `row`'s status as it stands at `now`: a waiting row past its expiry is expired. */
export function effectiveStatus(row: Pick<AccessChangeRow, "status" | "expires_at">, now: Date = new Date()): AccessChangeRequestStatus {
	return row.status === "pending" && row.expires_at.getTime() <= now.getTime() ? "expired" : row.status;
}

/** Names for the people and credentials `rows` name, read for exactly those ids. */
interface Names {
	users: Map<string, string | null>;
	tokens: Map<string, string>;
	clients: Map<string, { name: string | null; icon: string | null }>;
}

/**
 * The display names `rows` need. Read on the service role for exactly the ids of rows the scoped read
 * already returned, and the token lookup is bound to the org as well.
 */
async function namesFor(orgId: string, rows: readonly AccessChangeRow[]): Promise<Names> {
	const userIds = [
		...new Set(rows.flatMap((r) => [r.requester_user_id, r.approver_user_id]).filter((id): id is string => id !== null)),
	];
	const refsOf = (kind: CredentialKind) => [
		...new Set(
			rows
				.filter((r) => r.requester_credential === kind)
				.map((r) => r.requester_credential_ref)
				.filter((ref): ref is string => ref !== null),
		),
	];
	const tokenIds = refsOf("service_token").filter((id) => /^[0-9a-f-]{36}$/i.test(id));
	const clientIds = refsOf("agent_oauth");
	const db = getServiceDb();
	const [users, tokens, clients] = await Promise.all([
		userIds.length ? db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, userIds)) : [],
		tokenIds.length
			? db
					.select({ id: cliServiceTokens.id, name: cliServiceTokens.name })
					.from(cliServiceTokens)
					.where(and(inArray(cliServiceTokens.id, tokenIds), eq(cliServiceTokens.organization_id, orgId)))
			: [],
		clientIds.length
			? db
					.select({ id: oauthClient.clientId, name: oauthClient.name, icon: oauthClient.icon })
					.from(oauthClient)
					.where(inArray(oauthClient.clientId, clientIds))
			: [],
	]);
	return {
		users: new Map(users.map((u) => [u.id, u.name])),
		tokens: new Map(tokens.map((t) => [t.id, t.name])),
		clients: new Map(clients.map((c) => [c.id, { name: c.name, icon: c.icon }])),
	};
}

/** `rows` as items, with their names and effective statuses. */
async function itemsOf(orgId: string, rows: readonly AccessChangeRow[], now: Date): Promise<AccessChangeItem[]> {
	if (rows.length === 0) return [];
	const names = await namesFor(orgId, rows);
	return rows.map((r) => {
		const ref = r.requester_credential_ref;
		const client = ref !== null && r.requester_credential === "agent_oauth" ? names.clients.get(ref) : undefined;
		const token = ref !== null && r.requester_credential === "service_token" ? names.tokens.get(ref) : undefined;
		return {
			id: r.id,
			feature: r.feature,
			feature_label: ACCESS_FEATURE_LABEL[r.feature],
			tool: r.tool,
			summary: r.summary,
			change: r.change,
			digest_prefix: digestPrefix(r.change_sha256),
			status: effectiveStatus(r, now),
			note: r.reason,
			requester_user_id: r.requester_user_id,
			requester_name: names.users.get(r.requester_user_id) ?? null,
			requester_credential: r.requester_credential,
			requester_credential_ref: ref,
			requester_credential_name: client?.name ?? token ?? null,
			requester_credential_icon: client?.icon ?? null,
			approver_name: r.approver_user_id ? (names.users.get(r.approver_user_id) ?? null) : null,
			created_at: r.created_at.toISOString(),
			expires_at: r.expires_at.toISOString(),
			decided_at: r.decided_at?.toISOString() ?? null,
			decision_reason: r.decision_reason,
			outcome: r.outcome,
			applied_at: r.applied_at?.toISOString() ?? null,
		};
	});
}

/**
 * Every access change waiting for a decision in `orgId`, oldest first. Unpaged on purpose: an org
 * holds at most `ACCESS_CHANGE_PENDING_MAX` waiting requests (./request.ts), which the request path
 * enforces, and the read is capped at that bound as well.
 */
export async function listPendingAccessChanges(db: Executor, orgId: string, now: Date = new Date()): Promise<AccessChangeItem[]> {
	const rows = await db
		.select()
		.from(accessChangeRequests)
		.where(
			and(
				eq(accessChangeRequests.org_id, orgId),
				eq(accessChangeRequests.status, "pending"),
				gt(accessChangeRequests.expires_at, now),
			),
		)
		.orderBy(asc(accessChangeRequests.created_at), asc(accessChangeRequests.id))
		.limit(ACCESS_CHANGE_PENDING_MAX);
	return itemsOf(orgId, rows, now);
}

/**
 * The access changes `requesterId` asked for (an agent acting for them, or themselves) that someone
 * ELSE decided after `since`, newest decision first, at most `limit`: the decisions the notifications
 * bell tells the requester about (feedback-system SPEC §5.5 item 3). A request waits at most
 * `ACCESS_CHANGE_TTL_DAYS` for its decision, so `created_at` is bounded too and the org's
 * `(org_id, status, created_at)` index carries the read. Whether the viewer may see access changes is
 * the caller's question.
 */
export async function listDecidedAccessChangesFor(
	db: Executor,
	orgId: string,
	requesterId: string,
	since: Date,
	limit: number,
	now: Date = new Date(),
): Promise<AccessChangeItem[]> {
	const rows = await db
		.select()
		.from(accessChangeRequests)
		.where(
			and(
				eq(accessChangeRequests.org_id, orgId),
				inArray(accessChangeRequests.status, ["approved", "applied", "failed", "rejected"]),
				// The longest an access change waits for its decision (./request.ts), read at call time so
				// a test that mocks ./request without it can still import this module.
				gt(accessChangeRequests.created_at, new Date(since.getTime() - ACCESS_CHANGE_TTL_DAYS * 24 * 60 * 60 * 1000)),
				eq(accessChangeRequests.requester_user_id, requesterId),
				isNotNull(accessChangeRequests.approver_user_id),
				ne(accessChangeRequests.approver_user_id, requesterId),
				gt(accessChangeRequests.decided_at, since),
			),
		)
		.orderBy(desc(accessChangeRequests.decided_at), desc(accessChangeRequests.id))
		.limit(limit);
	return itemsOf(orgId, rows, now);
}


/** Access change `id` in `orgId` as the decision sheet reads it, or null when it is not in that org. */
export async function readAccessChangeItem(
	db: Executor,
	orgId: string,
	id: string,
	now: Date = new Date(),
): Promise<AccessChangeItem | null> {
	const [row] = await db
		.select()
		.from(accessChangeRequests)
		.where(and(eq(accessChangeRequests.id, id), eq(accessChangeRequests.org_id, orgId)))
		.limit(1);
	if (!row) return null;
	const [item] = await itemsOf(orgId, [row], now);
	return item ?? null;
}

/** What the approvals inbox asks of the access changes (lib/queries/approvals-inbox.ts). */
export interface AccessChangeInboxQuery {
	/** The waiting tabs (pending and inside their window, soonest expiry first) or Decided (newest first). */
	waiting: boolean;
	/** The previous page's last row, in this read's own order. */
	cursor?: KeysetPosition;
	limit: number;
	/** Requested through: credential kinds. Empty or absent is every kind. */
	credential?: readonly CredentialKind[];
	/** Free text over the summary, the tool and the digest prefix (already trimmed). */
	search?: string;
}

/** A waiting access change: pending, and inside its window at `now`. */
function waitingAt(now: Date): SQL | undefined {
	return and(eq(accessChangeRequests.status, "pending"), gt(accessChangeRequests.expires_at, now));
}

/**
 * The access changes of `orgId` as rows of the approvals inbox (approvals final design §9 item 3): the
 * waiting ones ordered by `(expires_at, id)` ascending, or the rest by `(created_at, id)` descending, each
 * after the cursor, at most `limit` — so the inbox merges them with the plan approvals under the same
 * keyset. Whether the viewer may see access changes at all is the caller's question, as for every read
 * here; a waiting org holds at most `ACCESS_CHANGE_PENDING_MAX` of them.
 */
export async function listAccessChangesForInbox(
	db: Executor,
	orgId: string,
	query: AccessChangeInboxQuery,
	now: Date = new Date(),
): Promise<AccessChangeItem[]> {
	const like = query.search ? likeTerm(query.search) : undefined;
	const expiresKey = keysetSortKey(accessChangeRequests.expires_at);
	const createdKey = keysetSortKey(accessChangeRequests.created_at);
	const waiting = waitingAt(now);
	const rows = await db
		.select()
		.from(accessChangeRequests)
		.where(
			and(
				eq(accessChangeRequests.org_id, orgId),
				query.waiting ? waiting : waiting ? not(waiting) : undefined,
				query.credential?.length ? inArray(accessChangeRequests.requester_credential, [...query.credential]) : undefined,
				like
					? or(
							ilike(accessChangeRequests.summary, like),
							ilike(accessChangeRequests.tool, like),
							sql`left(${accessChangeRequests.change_sha256}, 8) ilike ${like}`,
						)
					: undefined,
				query.waiting
					? keysetAscAfter(expiresKey, accessChangeRequests.id, query.cursor)
					: keysetAfter(createdKey, accessChangeRequests.id, query.cursor),
			),
		)
		.orderBy(
			...(query.waiting
				? keysetAscOrderBy(expiresKey, accessChangeRequests.id)
				: keysetOrderBy(createdKey, accessChangeRequests.id)),
		)
		.limit(query.limit);
	return itemsOf(orgId, rows, now);
}

/** The access changes' share of the inbox's facet pass: how many there are, by credential kind. */
export async function accessChangeFacetCounts(db: Executor, orgId: string): Promise<Map<CredentialKind, number>> {
	const groups = await db
		.select({ credential: accessChangeRequests.requester_credential, n: count() })
		.from(accessChangeRequests)
		.where(eq(accessChangeRequests.org_id, orgId))
		.groupBy(accessChangeRequests.requester_credential);
	return new Map(groups.map((g) => [g.credential, Number(g.n)]));
}
