// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The store behind the identity MCP tools' change requests (EDN-P1, #8737): `deps.requestChange` of
// lib/ai/mcp/identity/served.ts, over the engine in this directory. The request is recorded in the
// actor's tenancy scope (RLS, org-bounded); a NEW request is announced to the org's owners through the
// owner notice channel (`emailOrgOwners`, lib/enterprise.ts); a refusal reaches the agent as a tool
// refusal carrying the engine's code.

import "server-only";
import { eq } from "drizzle-orm";
import type { AccessHandlerDeps, AccessChangeView as McpAccessChangeView } from "@/lib/ai/mcp/identity/served";
import { McpToolRefusal } from "@/lib/ai/mcp/served";
import type { Actor } from "@/lib/authz/types";
import { getServiceDb, withActorScope } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import type { AccessChangeRow } from "@/lib/db/schema/access-change";
import { log } from "@/lib/observability/log";
import { digestPrefix } from "./change";
import type { AccessChangeFamilies } from "./family";
import { registeredFamilies } from "./families";
import { effectiveStatus } from "./read";
import { requestAccessChange, unavailable } from "./request";
import { AccessChangeError } from "./refusal";
import { ACCESS_FEATURE_LABEL, type AccessChangeRequestStatus, accessChangePath } from "./vocabulary";

/**
 * A stored status as the MCP contract's lifecycle names it (`ACCESS_CHANGE_STATUSES`, contract.ts):
 * `applied` is the contract's `consumed` (the change was made); `failed` reads `rejected`, because to
 * the agent both mean the same thing — the change was not made, and asking again is a new request.
 */
export function mcpStatusOf(status: AccessChangeRequestStatus): McpAccessChangeView["status"] {
	switch (status) {
		case "applied":
			return "consumed";
		case "failed":
			return "rejected";
		default:
			return status;
	}
}

/** The path a person opens to decide `row`: its org's approvals list with the request's sheet open. */
async function decidePathOf(row: AccessChangeRow): Promise<string> {
	const [org] = await getServiceDb()
		.select({ slug: organization.slug })
		.from(organization)
		.where(eq(organization.id, row.org_id))
		.limit(1);
	return accessChangePath(org?.slug ?? row.org_id, row.id);
}

/**
 * Tells the org's owners a request is waiting, best effort: a notice that cannot be sent is logged and
 * the request stands. The notice names the setting and the recorded summary, never the requester's
 * note (untrusted text) and never a value the change carries beyond its summary.
 */
async function notifyOwners(row: AccessChangeRow, link: string): Promise<void> {
	try {
		const { emailOrgOwners } = await import("@/lib/enterprise");
		await emailOrgOwners(row.org_id, {
			title: "An agent asked to change access settings",
			summary: `${ACCESS_FEATURE_LABEL[row.feature]}: ${row.summary} Nothing changes until a person approves it, and the request expires in 7 days.`,
			link,
		});
	} catch (err) {
		log.error("[access-change] could not notify the owners of a new request", { err, org_id: row.org_id, request_id: row.id });
	}
}

/** The identity tools' store over `families` (the registered ones by default). */
export function createAccessChangeStore(families: AccessChangeFamilies = registeredFamilies): AccessHandlerDeps {
	return {
		requestChange: async (actor: Actor, request, appOrigin) => {
			try {
				// Asked before a transaction is opened: a setting with no write path is refused without
				// touching the database (requestAccessChange asks again, for its other callers).
				if (!families(request.feature)) throw unavailable();
				const { request: row, created } = await withActorScope(actor, (tx) =>
					requestAccessChange(tx, actor, request, families),
				);
				const path = await decidePathOf(row);
				if (created) await notifyOwners(row, new URL(path, appOrigin).toString());
				return {
					id: row.id,
					status: mcpStatusOf(effectiveStatus(row)),
					digest_prefix: digestPrefix(row.change_sha256),
					expires_at: row.expires_at.toISOString(),
					approve_path: path,
					summary: row.summary,
				};
			} catch (err) {
				if (err instanceof AccessChangeError) throw new McpToolRefusal(err.code, err.message);
				throw err;
			}
		},
	};
}
