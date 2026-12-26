// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/approvals — the approval requests a CLI bearer may see, one keyset page at a time:
// what `alethia approvals list` prints. READ-ONLY. Deciding a request stays a person's act in the
// console (the decision is a server action only a browser session reaches); nothing under this path
// approves or rejects.
//
// ONE READ, THE CONSOLE'S. Rows, filters and cursor are `queryApprovalsPage` (lib/queries/approvals.ts)
// — the builder the approvals page lists through (lib/rpc/procedures/approvals.ts `list`) — so the
// CLI cannot list a request the page would not, or filter one differently. Its visibility is the
// page's: the request's project is one the caller may `view` (the PDP's deny-aware answer,
// `cliViewableProjectIds`), inside the caller's org (named in the query, and RLS on the scoped
// transaction). A caller who may view no project lists nothing.
//
// The cursor is the console keyset cursor (lib/queries/keyset.ts), returned as `next_cursor` and
// passed back as `?cursor=`. It carries no scope: the scope is re-applied on every page, so a cursor
// read in one org lists nothing another org's caller could not already see.

import { NextResponse } from "next/server";
import { z } from "zod";
import { approvePath, orgSlugOf } from "@/lib/approvals/http";
import { approvalsPath } from "@/lib/approvals/paths";
import { APPROVAL_STATUSES } from "@/lib/approvals/types";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { withActorScope } from "@/lib/db";
import { actorCredential, approvalOperation } from "@/lib/db/schema/enums";
import { queryApprovalsPage } from "@/lib/queries/approvals";
import { KEYSET_DEFAULT_LIMIT, KEYSET_MAX_LIMIT, keysetCursorSchema } from "@/lib/queries/keyset";

/**
 * The list's query, validated: the approvals page's filters plus the keyset page. Stricter than the
 * page's own input on one point, on purpose: a value outside a filter's closed set is REFUSED rather
 * than dropped. The page only ever sends values its own facets offered; a CLI flag is typed by a
 * person, and dropping `--status pendng` would widen the list to every status without a word.
 */
const approvalsListQuery = z.object({
	status: z.array(z.enum(APPROVAL_STATUSES)).max(20),
	operation: z.array(z.enum(approvalOperation.enumValues)).max(20),
	credential: z.array(z.enum(actorCredential.enumValues)).max(20),
	environment: z.array(z.uuid()).max(20),
	search: z.string().max(200).optional(),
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
function parseApprovalsListQuery(raw: unknown) {
	return approvalsListQuery.safeParse(raw);
}

/** Lists one page of the approval requests the caller may see, newest first. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "project" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const parsed = parseApprovalsListQuery({
		status: many(searchParams.getAll("status")),
		operation: many(searchParams.getAll("operation")),
		credential: many(searchParams.getAll("credential")),
		environment: many(searchParams.getAll("environment")),
		search: one(searchParams.get("search")),
		cursor: one(searchParams.get("cursor")),
		limit: one(searchParams.get("limit")),
	});
	if (!parsed.success) {
		return NextResponse.json(
			{
				error: `Invalid query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}. limit is 1 to ${KEYSET_MAX_LIMIT}; cursor is the next_cursor of the previous page.`,
			},
			{ status: 400 },
		);
	}
	const q = parsed.data;

	const projectIds = await cliViewableProjectIds(actor);
	const page = await withActorScope(actor, (tx) =>
		queryApprovalsPage(
			tx,
			actor.orgId,
			projectIds,
			{
				status: q.status.length ? q.status : undefined,
				operation: q.operation.length ? q.operation : undefined,
				credential: q.credential.length ? q.credential : undefined,
				environment: q.environment.length ? q.environment : undefined,
				search: q.search,
			},
			{ cursor: q.cursor, limit: q.limit },
		),
	);

	// One slug read for the page, not one per row: every row is in the caller's org.
	const slug = page.rows.length ? await orgSlugOf(actor.orgId) : null;
	const approvals = page.rows.map((row) => ({
		...row,
		// The org's path, or the legacy one (which redirects) when the org has no slug — as POST /api/approvals answers.
		approve_path: slug ? approvalsPath(slug, row.id) : approvePath(row.id),
	}));
	return NextResponse.json({ approvals, next_cursor: page.nextCursor });
}
