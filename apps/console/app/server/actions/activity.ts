"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Activity log's one WRITE-SHAPED action, plus the feed's types (ADR 0005 D1/D4, #6129). The
// feed's reads — the log page and the caller's permissions — moved to `lib/rpc/procedures/
// activity.ts` and are served over GET. The CSV export stays an action: it is not a page read, and
// an allowed `export_activity` is RECORDED in the log (it is not READ_ONLY), so it is a write to the
// log as much as a read of it. It is a `defineAction` returning `ActionResult<string>`. Building the
// export is the paid capability, so it is performed by the ee/ activity export port; the log, its
// query, the permission check and this action stay core.

import type { ActivityLogReader } from "@alethia/enterprise-api";
import { and, desc, eq, gte } from "drizzle-orm";
import type { RangePresetId } from "@/lib/query/range-filter";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { getEntitlements } from "@/lib/authz/entitlements";
import { getPdp } from "@/lib/authz";
import { currentActor } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { authzActivityLog, user } from "@/lib/db/schema";
import { getActivityExportPort } from "@/lib/enterprise";
import { type ActivityFacets, type ActivityReadScope, activityReadScopeOf, activityRetentionFloor, activitySelect } from "@/lib/queries/activity";
import type { KeysetListPage } from "@/lib/queries/keyset";
import type { ActivityDetails } from "@/types/jsonb.types";

export interface ActivityRow {
	id: string;
	actorId: string;
	actorName: string | null;
	actorEmail: string | null;
	actorImage: string | null;
	actorUsername: string | null;
	action: string;
	resourceType: string;
	resourceId: string | null;
	/** The resource's display name as recorded with the event (#6735); null on older rows, on
	 *  org-wide resources, and on people. The feed falls back to a live lookup only when null. */
	resourceName: string | null;
	decision: boolean;
	reason: string | null;
	/** The structured record some actions carry (a release's, #6927); absent or null on the rest. */
	details?: ActivityDetails | null;
	/** The catalogued event name (#10665); null on a row written before the event contract. */
	event?: string | null;
	/** The typed actor's kind and surface (lib/events/actor.ts); null on older rows. */
	actorKind?: string | null;
	via?: string | null;
	/** The program that acted (an agent client, a token's name); never a person's name. */
	client?: string | null;
	/** Where it happened and what it links to (#10665); null where the row names none. */
	projectId?: string | null;
	environmentId?: string | null;
	jobId?: string | null;
	approvalId?: string | null;
	ts: string;
}

/**
 * One page of the Activity log: the shared keyset page (`lib/queries/keyset.ts`, epic #7481) —
 * the rows, the opaque cursor for the next page (null on the last), and on the FIRST page only
 * the User / Project / Events facet counts over the scope's UNFILTERED log and whether that log
 * is empty at all (`universeEmpty`); both are null on a later page, which walks the same universe.
 */
export type ActivityPage = KeysetListPage<ActivityRow, ActivityFacets>;

/**
 * The filters of the `activity.page` read; all fields optional (omitted = no filter). This is the
 * whole of the feed's query key: the cursor and the page size are the paging half of the read's
 * input (`keysetPageInput`), never part of the key.
 */
export interface ActivityQuery {
	/** SCOPE, not a filter: a project's own Activity page pins the feed to this project id. The
	 *  facet counts see it; they never see any of the filters below. */
	projectId?: string;
	/**
	 * A relative window ("the last 30 days") by its quick-range preset id, resolved against the
	 * clock when the page is READ (`activityTimeBounds`), so a shared link stays relative (#6740).
	 * Wins over `from`/`to`.
	 */
	within?: RangePresetId;
	/** ISO timestamps bounding `ts` (inclusive). */
	from?: string;
	to?: string;
	/** Restrict to these actor user-ids. */
	actorIds?: string[];
	/** Restrict to these resource types (from the event-type "type:" tokens). */
	resourceTypes?: string[];
	/** Restrict to allow (`true`) or deny (`false`); omit/null for both. */
	decision?: boolean | null;
	/** Restrict to these resource ids (the Project facet's selected project ids). */
	resourceIds?: string[];
	/** Case-insensitive match over actor name/email, action, and resource type. */
	search?: string;
}

/** The refusal an org without the `activityExport` entitlement is given, and the one with no port. */
const EXPORT_UPSELL = "Activity export requires an Enterprise license.";

/** The export takes no arguments; the org is the request's address. */
const exportInput = z.object({});

/**
 * The reader the export port is handed for `scope`: up to `limit` entries of the org's Activity log,
 * newest first, no older than the plan's retention (A-39, #10688). The log is core's, so its query
 * stays here. An organization other than the caller's answers nothing — the port is handed the org
 * it decided is entitled, and this never reads across orgs on its say-so.
 */
function activityEntriesReader(scope: ActivityReadScope, now: Date = new Date()): ActivityLogReader {
	return async ({ organizationId, limit }) => {
		if (organizationId !== scope.orgId) return [];
		return getServiceDb()
			.select(activitySelect())
			.from(authzActivityLog)
			.leftJoin(user, eq(authzActivityLog.actor_id, user.id))
			.where(
				and(
					eq(authzActivityLog.org_id, scope.orgId),
					gte(authzActivityLog.ts, activityRetentionFloor(scope.retentionDays, now)),
				),
			)
			.orderBy(desc(authzActivityLog.id))
			.limit(limit);
	};
}

/**
 * Exports the addressed org's Activity log as CSV. The export itself is performed by the activity
 * export capability port (`ActivityExportPort`, reached through `getActivityExportPort` in
 * lib/enterprise.ts), whose operation decides the `activityExport` entitlement inside the ee/
 * engine. The entitlement check here is defence in depth and answers the upsell early; with no ee/
 * loaded there is no port, and the export answers that same `entitlement` refusal. The
 * `activity:export_activity` permission (#3932), which the entitlement alone never checked, is
 * enforced here too (a `forbidden` result).
 *
 * The entitlement and the port are checked FIRST so an unlicensed call is refused without touching
 * the PDP: an allowed `export_activity` is recorded in the Activity log (it is not READ_ONLY), and a
 * row saying "exported the activity log" must not be written for an export that was then refused.
 */
export async function getActivityExportCsv(raw: z.input<typeof exportInput> = {}): Promise<ActionResult<string>> {
	return defineAction({
		input: exportInput,
		run: async () => {
			const actor = await currentActor();
			if (!getEntitlements(actor).activityExport) {
				throw new ActionRefusal("entitlement", EXPORT_UPSELL, "activityExport");
			}
			const port = getActivityExportPort();
			if (!port) throw new ActionRefusal("entitlement", EXPORT_UPSELL, "activityExport");
			await getPdp().enforce(actor, "export_activity", { type: "activity" });
			const result = await port.exportCsv(
				{ organizationId: actor.orgId },
				{ readEntries: activityEntriesReader(await activityReadScopeOf(actor)) },
			);
			if (!result.ok) {
				const { refusal } = result;
				throw new ActionRefusal(
					refusal.reason === "not-found" ? "not-found" : "entitlement",
					refusal.message,
					refusal.capability,
				);
			}
			return result.value;
		},
	})(raw);
}
