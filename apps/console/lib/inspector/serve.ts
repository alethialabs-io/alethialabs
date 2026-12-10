// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How every inspector read view is served (#9136), in one order that no route can rearrange:
//
//   1. admission   the bearer, the verified inspector, a grant open NOW (lib/inspector/guard.ts);
//   2. the query   validated by zod — a malformed period or cursor is a 400, never "page one";
//   3. the read    a SELECT through lib/inspector/views.ts;
//   4. the log     one append-only read-log row naming the grant, the view, the period and the count;
//   5. the answer  only once the row is written. A log write that fails refuses the read (503).
//
// The clock and the log writer are parameters so the tests can fix the one and record the other.

import { NextResponse } from "next/server";
import type { z } from "zod";
import { type Db, getServiceDb } from "@/lib/db";
import type { InspectorView } from "@/lib/db/schema";
import type { KeysetIdKind } from "@/lib/queries/keyset";
import { log } from "@/lib/observability/log";
import { inspectorReader } from "./guard";
import { appendInspectorRead, type InspectorRead, type ReadLogWriter } from "./read-log";
import { type PeriodQuery, periodQuerySchema, searchParamsOf, type ViewPage } from "./views";

/** What a served read may be given instead of the real clock, database and log. */
export interface ServeDeps {
	now?: () => Date;
	db?: () => Db;
	appendRead?: ReadLogWriter;
}

/** A JSON answer that is never cached: an inspector's records are read, not reused. */
export function noStore(body: unknown, status = 200): NextResponse {
	return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** A 400 naming the first validation issue. */
export function badQuery(error: z.ZodError): NextResponse {
	const issue = error.issues[0];
	return noStore({ error: issue ? `${issue.path.join(".") || "query"}: ${issue.message}` : "invalid query" }, 400);
}

/** What one read produced: the body to answer with and the log row's view-specific half. */
export interface ReadOutcome {
	body: unknown;
	status?: number;
	rowCount: number;
	periodFrom: string | null;
	periodTo: string | null;
	subject: string | null;
}

/**
 * Serves one inspector read: admission, the read itself (`read`, which validates its own query and
 * may answer a refusal instead), the read-log row, then the answer. See the header for the order.
 */
export async function serveInspectorRead(
	req: Request,
	view: InspectorView,
	read: (db: Db) => Promise<ReadOutcome | NextResponse>,
	deps: ServeDeps = {},
): Promise<Response> {
	const now = (deps.now ?? (() => new Date()))();
	const caller = await inspectorReader(req, now);
	if (caller.refused) return caller.refused;
	let outcome: ReadOutcome | NextResponse;
	try {
		outcome = await read((deps.db ?? getServiceDb)());
	} catch (err) {
		log.error("[inspector] a read view failed", { err, view });
		return noStore({ error: "The records could not be read; the console log has the cause." }, 500);
	}
	if (outcome instanceof NextResponse) return outcome;
	const row: InspectorRead = {
		grantId: caller.grant.id,
		inspectorEmail: caller.email,
		view,
		periodFrom: outcome.periodFrom,
		periodTo: outcome.periodTo,
		subject: outcome.subject,
		rowCount: outcome.rowCount,
	};
	try {
		await (deps.appendRead ?? appendInspectorRead)(row);
	} catch (err) {
		log.error("[inspector] the read log could not be written; the read is refused", { err, view });
		return noStore({ error: "The read could not be recorded, so it is not answered. Try again." }, 503);
	}
	if (outcome.body instanceof Response) return outcome.body;
	return noStore(outcome.body, outcome.status ?? 200);
}

/**
 * Serves a paged, period-filtered view: `?from=YYYY-MM-DD&to=YYYY-MM-DD[&cursor=…][&limit=…]`.
 */
export function servePeriodView<Row>(
	req: Request,
	view: InspectorView,
	kind: KeysetIdKind,
	readPage: (db: Db, q: PeriodQuery) => Promise<ViewPage<Row>>,
	deps: ServeDeps = {},
): Promise<Response> {
	return serveInspectorRead(
		req,
		view,
		async (db) => {
			const raw = searchParamsOf(req.url);
			const parsed = periodQuerySchema(kind).safeParse(raw);
			if (!parsed.success) return badQuery(parsed.error);
			const page = await readPage(db, parsed.data);
			return {
				body: { from: parsed.data.from, to: parsed.data.to, rows: page.rows, nextCursor: page.nextCursor },
				rowCount: page.rows.length,
				periodFrom: parsed.data.from,
				periodTo: parsed.data.to,
				subject: raw.cursor ?? null,
			};
		},
		deps,
	);
}
