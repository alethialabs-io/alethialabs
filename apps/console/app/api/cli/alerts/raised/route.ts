// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/alerts/raised — the alerts the caller's organization has raised, one keyset page at a
// time, latest activity first. READ-ONLY: acknowledging, snoozing and resolving stay a person's act
// in the console. (`/api/cli/alerts` itself is the alert RULES; an alert is what a rule raised.)
//
// ONE READ, THE CONSOLE'S: `queryAlertsPage` (lib/queries/alerts-feed.ts), the read the remote MCP's
// `list_resources` kind alert goes through, under the same permission, `view_alerts` on the org. A
// filter value outside its closed set is refused, not dropped: dropping `--status opne` would widen
// the list to every status without a word.

import { NextResponse } from "next/server";
import { z } from "zod";
import { alertPath } from "@/lib/ai/mcp/read-deps";
import { orgSlugOf } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { alertStatus } from "@/lib/db/schema/enums";
import { queryAlertsPage } from "@/lib/queries/alerts-feed";
import { KEYSET_DEFAULT_LIMIT, KEYSET_MAX_LIMIT, keysetCursorSchema } from "@/lib/queries/keyset";

/** The list's query, validated. */
const raisedAlertsQuery = z.object({
	status: z.array(z.enum(alertStatus.enumValues)).max(4),
	project: z.uuid().optional(),
	environment: z.uuid().optional(),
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
function parseRaisedAlertsQuery(raw: unknown) {
	return raisedAlertsQuery.safeParse(raw);
}

/** Lists one page of the organization's alerts, latest activity first. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const parsed = parseRaisedAlertsQuery({
		status: many(searchParams.getAll("status")),
		project: one(searchParams.get("project")),
		environment: one(searchParams.get("environment")),
		cursor: one(searchParams.get("cursor")),
		limit: one(searchParams.get("limit")),
	});
	if (!parsed.success) {
		return NextResponse.json(
			{
				error: `Invalid query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}. status is open, acknowledged, snoozed or resolved; limit is 1 to ${KEYSET_MAX_LIMIT}; cursor is the next_cursor of the previous page.`,
			},
			{ status: 400 },
		);
	}
	const q = parsed.data;
	const page = await queryAlertsPage(
		actor.orgId,
		{ status: q.status.length ? q.status : undefined, projectId: q.project, environmentId: q.environment },
		{ cursor: q.cursor, limit: q.limit },
	);
	// One slug read for the page, not one per row: every row is in the caller's org.
	const slug = page.rows.length ? await orgSlugOf(actor.orgId) : null;
	const alerts = page.rows.map((row) => ({ ...row, console_path: alertPath(slug, row.id) }));
	return NextResponse.json({ alerts, next_cursor: page.nextCursor });
}
