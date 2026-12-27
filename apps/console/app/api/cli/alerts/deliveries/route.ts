// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/alerts/deliveries — the organization's delivery ledger, one keyset page at a time,
// newest first: every message an alert rule sent or tried to send, to which destination, and how it
// went. READ-ONLY: retrying a delivery stays a person's act in the console.
//
// ONE READ, THE CONSOLE'S: `queryAlertDeliveriesPage` (lib/queries/alerts-lists.ts), the read the
// Alerts page's delivery history goes through, under the same permission, `view_alerts` on the org. A
// filter value outside its closed set is refused, not dropped: dropping `--status daed` would widen
// the list to every status without a word.

import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { alertChannels } from "@/lib/db/schema";
import { alertDeliveryStatus } from "@/lib/db/schema/enums";
import { queryAlertDeliveriesPage } from "@/lib/queries/alerts-lists";
import { KEYSET_DEFAULT_LIMIT, KEYSET_MAX_LIMIT, keysetCursorSchema } from "@/lib/queries/keyset";

/** The list's query, validated. */
const deliveriesQuery = z.object({
	status: z.array(z.enum(alertDeliveryStatus.enumValues)).max(alertDeliveryStatus.enumValues.length),
	channel: z.uuid().optional(),
	cursor: keysetCursorSchema("uuid").optional(),
	limit: z.coerce.number().int().min(1).max(KEYSET_MAX_LIMIT).default(KEYSET_DEFAULT_LIMIT),
});

/** A repeated or comma-separated parameter's values, empties dropped. */
function many(values: readonly string[]): string[] {
	return values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
}

/** An optional single parameter: absent and empty both read as not given. */
function one(value: string | null): string | undefined {
	return value === null || value === "" ? undefined : value;
}

/**
 * Validates the list's query. Outside the handler on purpose: the OpenAPI drift test reads a
 * `safeParse` inside a handler as its BODY validator, and this route has no body.
 */
function parseDeliveriesQuery(raw: unknown) {
	return deliveriesQuery.safeParse(raw);
}

/** The names of the org's destinations among `ids`, by id. Org-bound: another org's id names nothing. */
async function destinationNames(orgId: string, ids: readonly string[]): Promise<Map<string, string>> {
	if (ids.length === 0) return new Map();
	const rows = await getServiceDb()
		.select({ id: alertChannels.id, name: alertChannels.name })
		.from(alertChannels)
		.where(and(eq(alertChannels.org_id, orgId), inArray(alertChannels.id, [...ids])));
	return new Map(rows.map((r) => [r.id, r.name]));
}

/** Lists one page of the organization's deliveries, newest first. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const parsed = parseDeliveriesQuery({
		status: many(searchParams.getAll("status")),
		channel: one(searchParams.get("channel")),
		cursor: one(searchParams.get("cursor")),
		limit: one(searchParams.get("limit")),
	});
	if (!parsed.success) {
		return NextResponse.json(
			{
				error: `Invalid query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}. status is ${alertDeliveryStatus.enumValues.join(", ")}; channel is a destination id; limit is 1 to ${KEYSET_MAX_LIMIT}; cursor is the next_cursor of the previous page.`,
			},
			{ status: 400 },
		);
	}
	const q = parsed.data;
	const page = await queryAlertDeliveriesPage(
		actor.orgId,
		{ status: q.status.length ? q.status : undefined, channel: q.channel },
		{ cursor: q.cursor, limit: q.limit },
	);
	const names = await destinationNames(
		actor.orgId,
		[...new Set(page.rows.flatMap((d) => (d.channel_id ? [d.channel_id] : [])))],
	);
	const deliveries = page.rows.map((d) => ({
		id: d.id,
		event: d.event_key,
		title: d.title,
		status: d.status,
		attempts: d.attempts,
		last_error: d.last_error,
		created_at: d.created_at,
		sent_at: d.sent_at,
		channel_id: d.channel_id,
		channel: d.channel_id ? (names.get(d.channel_id) ?? null) : null,
	}));
	return NextResponse.json({ deliveries, next_cursor: page.nextCursor });
}
