// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeCli } from "@/lib/authz/guard";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { queryEvidenceWaiversPage } from "@/lib/queries/evidence";
import { KEYSET_DEFAULT_LIMIT, KEYSET_MAX_LIMIT, keysetCursorSchema } from "@/lib/queries/keyset";

/** One keyset page: the list has no filter bar, on the page or here. */
const exceptionsQuery = z.object({
	cursor: keysetCursorSchema("uuid").optional(),
	limit: z.coerce.number().int().min(1).max(KEYSET_MAX_LIMIT).default(KEYSET_DEFAULT_LIMIT),
});

/**
 * Validates the query. Outside the handler on purpose: the OpenAPI drift test reads a `safeParse`
 * inside a handler as its BODY validator, and this route has no body.
 */
function parseExceptionsQuery(raw: unknown) {
	return exceptionsQuery.safeParse(raw);
}

/** A single parameter; empty means absent. */
function one(value: string | null): string | undefined {
	return value === null || value === "" ? undefined : value;
}

/**
 * GET /api/cli/evidence/exceptions — every verification exception (waiver) of the org the caller may
 * see, in force or not, newest first, for `alethia verify exceptions`. The Evidence page's own list
 * (`queryEvidenceWaiversPage`) over the projects the caller may view; org-level ones are org-wide.
 *
 * READ-ONLY by design. Recording, renewing or ending an exception stays in the console, where it is
 * a person's decision with its own confirmation. `reason`, `by` and an ending note are text someone
 * typed: the CLI prints them as data.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { searchParams } = new URL(req.url);
	const parsed = parseExceptionsQuery({ cursor: one(searchParams.get("cursor")), limit: one(searchParams.get("limit")) });
	if (!parsed.success) {
		return NextResponse.json(
			{
				error: `Invalid query: ${parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ")}. limit is 1 to ${KEYSET_MAX_LIMIT}; cursor is the next_cursor of the previous page.`,
			},
			{ status: 400 },
		);
	}
	const projectIds = await cliViewableProjectIds(actor);
	const page = await queryEvidenceWaiversPage(actor.orgId, projectIds, parsed.data);
	const exceptions = page.rows.map((w) => ({
		job_id: w.jobId,
		environment_id: w.environmentId,
		project_name: w.projectName,
		environment_name: w.environmentName,
		controls: w.controls,
		reason: w.reason,
		by: w.by,
		expiry: w.expiry,
		active: w.active,
		created_at: w.createdAt,
		ended: w.ended ? { at: w.ended.at, by: w.ended.by, note: w.ended.note } : null,
	}));
	return NextResponse.json({ exceptions, next_cursor: page.nextCursor });
}
