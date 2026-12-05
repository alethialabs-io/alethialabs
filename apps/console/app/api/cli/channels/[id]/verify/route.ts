// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { and, eq } from "drizzle-orm";
import { getChannelSender } from "@/lib/alerts/channels";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { alertChannels } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import { SsrfError, UNREACHABLE_DESTINATION } from "@/lib/net/ssrf-guard";
import { cliChannelResponse } from "@/lib/validations/cli-contract";
import { log } from "@/lib/observability/log";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/** Maps a channel row to its client-safe CLI wire shape (never the secret envelope). */
function toChannelWire(row: typeof alertChannels.$inferSelect) {
	return {
		id: row.id,
		type: row.type,
		name: row.name,
		enabled: row.enabled,
		is_verified: row.is_verified,
		recipients: row.config.recipients ?? [],
		has_secret: Boolean(row.secret),
		last_verified_at: row.last_verified_at?.toISOString() ?? null,
		created_at: row.created_at.toISOString(),
	};
}

/** Sends a synthetic test event through the channel and records the result,
 * returning the (now verified) channel. Mirrors the console verifyChannel action. */
async function handlePost(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const auth = await authorizeCli(req, "manage_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;
	const { id } = await params;

	const db = getServiceDb();
	const [channel] = await db
		.select()
		.from(alertChannels)
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
		.limit(1);
	if (!channel) {
		return NextResponse.json({ error: "Channel not found" }, { status: 404 });
	}

	try {
		await getChannelSender(channel.type).verify(channel);
	} catch (err) {
		// The outbound guard's own message describes how the destination resolved: logged, never
		// returned. The CLI gets the same fixed sentence the console does.
		if (err instanceof SsrfError) {
			log.warn("[cli] channel destination refused by the outbound guard", { err });
			return NextResponse.json({ error: UNREACHABLE_DESTINATION }, { status: 400 });
		}
		const message = err instanceof Error ? err.message : "Verification failed.";
		return NextResponse.json({ error: message }, { status: 400 });
	}

	try {
		const now = new Date();
		const [row] = await db
			.update(alertChannels)
			.set({ is_verified: true, last_verified_at: now })
			.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
			.returning();
		return cliJson(cliChannelResponse, { channel: toChannelWire(row) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
