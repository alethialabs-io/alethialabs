// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: the Postgres-derived funnel (REL-L12, #6913) for the staff app's `/funnel`
// page. The staff app reaches console data through these routes rather than importing console
// internals (alethialabs-io/web:apps/admin/lib/platform/console-client.ts), and the console owns the schema the query
// reads. The answer is aggregate counts only — see lib/queries/funnel.ts. Guarded by the dedicated
// PLATFORM_PROVISION_SECRET; fails closed (unset → 503, wrong bearer → 401).
//
// Outside organizations only by default; `?include_internal=1` counts staff and test ones too.
// `?format=v2` answers the full report (the scan/design and first-plan stages, the scope and the
// medians); without it the answer keeps the six-stage shape the staff app's strict parser reads
// today, so this route can ship before that parser follows.

import { NextResponse } from "next/server";
import { refusePlatformCaller } from "@/app/api/internal/platform/privacy/shared";
import { z } from "zod";
import { getServiceDb } from "@/lib/db";
import {
	FUNNEL_DEFAULT_DAYS,
	FUNNEL_MAX_DAYS,
	legacyFunnelReport,
	queryFunnel,
} from "@/lib/queries/funnel";

export const dynamic = "force-dynamic";

const query = z.object({
	days: z.coerce.number().int().min(1).max(FUNNEL_MAX_DAYS).default(FUNNEL_DEFAULT_DAYS),
	include_internal: z.enum(["0", "1"]).default("0"),
	format: z.enum(["v1", "v2"]).default("v1"),
});

/**
 * Answers the funnel report for the last `?days=` UTC days (1..90, default 30), outside
 * organizations only unless `?include_internal=1`, in the shape `?format=` names (v1 by default).
 */
export async function GET(req: Request): Promise<NextResponse> {
	const refused = await refusePlatformCaller(req);
	if (refused) return refused;

	const params = new URL(req.url).searchParams;
	const parsed = query.safeParse({
		days: params.get("days") ?? undefined,
		include_internal: params.get("include_internal") ?? undefined,
		format: params.get("format") ?? undefined,
	});
	if (!parsed.success) {
		const field = parsed.error.issues[0]?.path[0];
		const error =
			field === "include_internal"
				? "include_internal must be 0 or 1"
				: field === "format"
					? "format must be v1 or v2"
					: `days must be a whole number from 1 to ${FUNNEL_MAX_DAYS}`;
		return NextResponse.json({ error }, { status: 400 });
	}

	const report = await queryFunnel(getServiceDb(), {
		days: parsed.data.days,
		includeInternal: parsed.data.include_internal === "1",
	});
	const body = parsed.data.format === "v2" ? report : legacyFunnelReport(report);
	return NextResponse.json(body, { headers: { "cache-control": "no-store" } });
}
