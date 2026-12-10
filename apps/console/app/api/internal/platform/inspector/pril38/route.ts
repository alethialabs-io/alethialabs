// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector read view (#9136; Наредба Н-18, чл. 52с, ал. 3): the Приложение № 38 package of a month,
// `?month=YYYY-MM`. The console's half of the audit file — audit-orders-M.json, built by the same
// function `factura:export` uses — with its SHA-256; 422 with the problems when the month's documents
// cannot form one. GET only. One read-log row per read (lib/inspector/serve.ts).

import { monthWindow } from "@/lib/billing/factura/export";
import { badQuery, serveInspectorRead } from "@/lib/inspector/serve";
import { monthQuerySchema, readPril38, searchParamsOf } from "@/lib/inspector/views";

export const dynamic = "force-dynamic";

/** The month's Прил. 38 audit-orders file. */
export async function GET(req: Request): Promise<Response> {
	return serveInspectorRead(req, "pril38", async (db) => {
		const parsed = monthQuerySchema.safeParse(searchParamsOf(req.url));
		if (!parsed.success) return badQuery(parsed.error);
		const pril38 = await readPril38(db, parsed.data.month);
		const window = monthWindow(parsed.data.month);
		return {
			body: pril38,
			status: pril38.ok ? 200 : 422,
			rowCount: pril38.ok ? pril38.orders : 0,
			periodFrom: window.firstDay,
			periodTo: window.lastDay,
			subject: null,
		};
	});
}
