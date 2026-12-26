// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/cli/alerts/raised/:id — one alert the organization raised, with the console path where a
// person acknowledges, snoozes or resolves it. READ-ONLY (see ../route.ts). An alert that does not
// exist and one of another organization answer the same 404.

import { NextResponse } from "next/server";
import { z } from "zod";
import { alertPath } from "@/lib/ai/mcp/read-deps";
import { orgSlugOf } from "@/lib/approvals/http";
import { authorizeCli } from "@/lib/authz/guard";
import { alertWire, readAlert } from "@/lib/queries/alerts-feed";

/** Answers alert `id` of the caller's organization, or 404. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const auth = await authorizeCli(req, "view_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	const { id } = await params;
	// An id that is not a UUID names nothing, exactly like another organization's alert.
	if (!z.uuid().safeParse(id).success) {
		return NextResponse.json({ error: "Alert not found", code: "not_found" }, { status: 404 });
	}
	const alert = await readAlert(actor.orgId, id);
	if (!alert) return NextResponse.json({ error: "Alert not found", code: "not_found" }, { status: 404 });
	return NextResponse.json({ alert: alertWire(alert, alertPath(await orgSlugOf(actor.orgId), alert.id)) });
}
