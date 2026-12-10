// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inspector read view (#9136; Наредба Н-18, чл. 52с, ал. 3): the operator log (platform_audit) of the period.
// GET only — a read view has no write. Served by lib/inspector/serve.ts: an open inspector grant, a
// validated `?from=YYYY-MM-DD&to=YYYY-MM-DD[&cursor=…][&limit=…]`, one read-log row, then the page.

import { servePeriodView } from "@/lib/inspector/serve";
import { readOperatorLog } from "@/lib/inspector/views";

export const dynamic = "force-dynamic";

/** The operator log (platform_audit) of the period, one keyset page. */
export async function GET(req: Request): Promise<Response> {
	return servePeriodView(req, "operator_log", "integer", readOperatorLog);
}
