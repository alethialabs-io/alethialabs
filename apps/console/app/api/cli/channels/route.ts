// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { getChannelSender } from "@/lib/alerts/channels";
import { authorizeCli } from "@/lib/authz/guard";
import { getEntitlements } from "@/lib/authz/entitlements";
import { isCredEncryptionConfigured } from "@/lib/crypto/secrets";
import { destinationRefusal, newDestinationSecret } from "@/lib/alerts/destination-write";
import { getServiceDb } from "@/lib/db";
import { alertChannels } from "@/lib/db/schema";
import { NextResponse } from "next/server";
import { cliJson } from "@/lib/cli/respond";
import {
	cliChannelResponse,
	cliChannelsResponse,
} from "@/lib/validations/cli-contract";
import { createChannelBody } from "@/lib/validations/cli-request-bodies";
import { withCliIdempotency } from "@/lib/cli/idempotency";

type CreateChannelBody = z.infer<typeof createChannelBody>;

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

/** The destination fields of a validated body, as every destination write takes them. */
function draftOf(body: CreateChannelBody) {
	return {
		type: body.type,
		recipients: body.config.recipients,
		url: body.config.url,
		routingKey: body.config.routing_key,
	};
}

/** True if the input carries a usable destination for its transport. */
function destinationPresent(body: CreateChannelBody): boolean {
	if (body.type === "email") return (body.config.recipients?.length ?? 0) > 0;
	if (body.type === "pagerduty") return Boolean(body.config.routing_key);
	return Boolean(body.config.url);
}


/** Lists the active org's notification channels, newest first. */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	try {
		const rows = await getServiceDb()
			.select()
			.from(alertChannels)
			.where(eq(alertChannels.org_id, actor.orgId))
			.orderBy(desc(alertChannels.created_at));

		return cliJson(cliChannelsResponse, { channels: rows.map(toChannelWire) });
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

/** Creates a notification channel after verifying its endpoint (a channel never
 * exists unverified). Mirrors the console addChannel server action. */
async function handlePost(req: Request) {
	const auth = await authorizeCli(req, "manage_alerts", { type: "alert" });
	if ("error" in auth) return auth.error;
	const { actor } = auth;

	if (!getEntitlements(actor).alerting) {
		return NextResponse.json(
			{ error: "Alerts require a Pro plan or higher." },
			{ status: 402 },
		);
	}

	const parsed = createChannelBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		// A retired type is the one refusal worth naming: the caller is told what to use instead.
		const typeIssue = parsed.error.issues.find((i) => i.path[0] === "type");
		return NextResponse.json({ error: typeIssue ? typeIssue.message : "Invalid request body" }, { status: 400 });
	}
	const body = parsed.data;

	if (body.type !== "email" && !isCredEncryptionConfigured()) {
		return NextResponse.json(
			{
				error:
					"Encryption is not configured, so destination URLs and keys can't be stored. " +
					"Set ALETHIA_CRED_ENCRYPTION_KEY and restart. Email channels work without it.",
			},
			{ status: 400 },
		);
	}
	if (!destinationPresent(body)) {
		return NextResponse.json(
			{ error: "Add a recipient (email) or a destination URL/routing key." },
			{ status: 400 },
		);
	}

	const refusal = await destinationRefusal(actor.orgId, draftOf(body));
	if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });

	const { secret, signingSecret } = newDestinationSecret(draftOf(body));
	const now = new Date();
	const recipients = body.config.recipients ?? [];

	// Verify the endpoint BEFORE persisting, against a transient (unsaved) channel.
	const preview: typeof alertChannels.$inferSelect = {
		id: "preview",
		org_id: actor.orgId,
		type: body.type,
		name: body.name,
		config: { recipients },
		secret,
		enabled: true,
		is_verified: false,
		last_verified_at: null,
		retired_reason: null,
		retired_at: null,
		owners_notified_at: null,
		created_by: actor.userId,
		created_at: now,
		updated_at: now,
	};
	try {
		await getChannelSender(body.type).verify(preview);
	} catch (err) {
		const message = err instanceof Error ? err.message : "Verification failed.";
		return NextResponse.json({ error: message }, { status: 400 });
	}

	try {
		const [row] = await getServiceDb()
			.insert(alertChannels)
			.values({
				org_id: actor.orgId,
				type: body.type,
				name: body.name,
				enabled: true,
				config: { recipients },
				secret,
				is_verified: true,
				last_verified_at: now,
				created_by: actor.userId,
			})
			.returning();

		// A new webhook's signing secret is returned here, once; no read ever carries it again.
		return cliJson(
			cliChannelResponse,
			{ channel: toChannelWire(row), ...(signingSecret ? { signing_secret: signingSecret } : {}) },
			{ status: 201 },
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : "Internal Server Error";
		return NextResponse.json({ error: message }, { status: 500 });
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
