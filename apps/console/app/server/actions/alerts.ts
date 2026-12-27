"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Server actions for the Alerts page (dataroom/spec/mvp/25-alerting-notifications.md). A "policy"
// (table `alert_rules`) binds a SET of event-key patterns to channels + shared routing.
// Every mutation is PDP-guarded on the `alert` resource and gated on the `alerting` entitlement.
// Channel secrets are AES-encrypted at rest and never returned. `authz.*` patterns are gated on
// the advancedAlerting entitlement. Policy mutations invalidate the emit cache.
//
// WRITES ONLY (ADR 0005 D1/D4, #6125). The hub's reads moved to `lib/rpc/procedures/alerts.ts` and
// are served over GET; every export here is a `defineAction` returning `ActionResult<T>`, called from
// the client through `useActionMutation`, which invalidates the keys that show the change. Other tabs
// and other members hear it on the `alerts` topic (the alert tables' triggers, programmables.sql).
//
// THE ORG BINDING. Every write that names a row by id matches it under `org_id = actor.orgId` as
// well — the PDP's `manage_alerts` is a decision about the org, not about the row — and a write that
// matched nothing is NOT_FOUND, the same answer for a row that never existed and one of another org.

import { and, count, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult, FieldRefusal } from "@/lib/actions/result";
import { getChannelSender } from "@/lib/alerts/channels";
import { eventMatches, isSecurityKey } from "@/lib/alerts/catalog";
import { catchUpRules } from "@/lib/alerts/catch-up";
import {
	acknowledgeAlert,
	type AlertChange,
	reopenAlert,
	resolveAlertByPerson,
	resolveAlertsForRule,
	snoozeAlert,
} from "@/lib/alerts/lifecycle";
import { isRetiredChannelType, RETIRED_TYPE_MESSAGE } from "@/lib/alerts/destination-types";
import {
	destinationRefusal,
	editedDestinationSecret,
	newDestinationSecret,
	overlapEndedSecret,
	rotatedDestinationSecret,
} from "@/lib/alerts/destination-write";
import { missingRecommendedRules, OWNERS_AND_ADMINS_DESTINATION, RECOMMENDED_RULES } from "@/lib/alerts/recommended";
import { invalidateOrgRules } from "@/lib/alerts/rule-cache";
import { ALERT_SNOOZE_MAX_MS, ALERT_TRIAGE_MAX } from "@/lib/alerts/triage";
import { SsrfError, UNREACHABLE_DESTINATION } from "@/lib/net/ssrf-guard";
import { checkRateLimit } from "@/lib/rate-limit";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorize } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import { isCredEncryptionConfigured } from "@/lib/crypto/secrets";
import { getServiceDb, type Tx } from "@/lib/db";
import { alertChannels, alertDeliveries, alertRuleChannels, alertRules } from "@/lib/db/schema";
import { dispatchDeliveries } from "@/lib/alerts/dispatch";
import { ALERT_CHANNELS_MAX, ALERT_POLICIES_MAX } from "@/lib/queries/alerts-lists";
import type {
	AlertChannelType,
	AlertDeliveryStatus,
	AlertSeverity,
} from "@/lib/db/schema/enums";
import type { AlertChannelConfig, AlertChannelRetiredReason, AlertRuleMatch, WebhookFormat } from "@/types/jsonb.types";
import {
	type ChannelInput,
	channelInputSchema,
	NOTICE_ONLY_NEEDS_DESTINATION,
	policyInputSchema,
} from "@/lib/validations/alerts";
import { isNotice } from "@/lib/alerts/signals";
import { log } from "@/lib/observability/log";

// ── DTOs (client-safe; never carry the encrypted secret envelope) ───────────────
// Declared here because the list builders (lib/queries/alerts-lists.ts) and the components both
// import them; the imports are type-only, so they are erased.

export interface ChannelDTO {
	id: string;
	type: AlertChannelType;
	name: string;
	enabled: boolean;
	is_verified: boolean;
	recipients: string[];
	/** Set for a destination whose recipients are resolved at each send ("Owners and admins"). */
	audience?: "owners_and_admins" | null;
	has_secret: boolean;
	last_verified_at: string | null;
	/** Set when Alethia switched this destination off (a retired type, or a retired Teams URL). */
	retired_reason: AlertChannelRetiredReason | null;
	/** A webhook's body (`standard` unless set); null for every other type. */
	format?: WebhookFormat | null;
	/** A webhook's previous signing secret still signs until this time (ISO 8601); null when it does not. */
	signing_overlap_until?: string | null;
}

export interface PolicyDTO {
	id: string;
	name: string;
	description: string | null;
	event_patterns: string[];
	is_security: boolean;
	severity: AlertSeverity;
	/** Field-equality narrowing (min_severity + scope filters). */
	match: AlertRuleMatch;
	throttle_seconds: number;
	escalate: boolean;
	recipient: string | null;
	enabled: boolean;
	/** Bound channels with their per-channel severity floor (null = all severities). */
	channels: { id: string; minSeverity: AlertSeverity | null }[];
	/** Flat list of bound channel ids (derived from `channels`) for quick reads. */
	channelIds: string[];
}

export interface DeliveryDTO {
	id: string;
	event_key: string;
	status: AlertDeliveryStatus;
	title: string;
	attempts: number;
	last_error: string | null;
	created_at: string;
	sent_at: string | null;
}

/**
 * What adding a channel came to. A destination that did not verify is an ANSWER the sheet renders
 * inline beside the field the user is editing, not a failure — nothing was persisted, and the user's
 * next move is to fix the URL, so a toast that disappears would be the wrong place for it.
 */
export type AddChannelOutcome =
	| {
			added: true;
			id: string;
			/** A new webhook's signing secret (`whsec_…`): shown once, here, and never returned again. */
			signingSecret?: string;
	  }
	| { added: false; error: string };

/** What a verification attempt came to — rendered inline by the verify control. */
export type VerifyChannelOutcome = { verified: true } | { verified: false; error: string };

/** The one argument the per-row actions take. */
const idInput = z.object({ id: z.string().uuid() });

/** Guards that the org's plan unlocks alerting at all (team+); refuses otherwise. */
function assertAlertingEntitled(actor: Actor): void {
	if (!getEntitlements(actor).alerting) {
		throw new ActionRefusal("entitlement", "Alerts require a Pro plan or higher.", "alerting");
	}
}

/** `respond_alerts` (recording) + the plan gate: the preamble of acting on a raised alert (SPEC D4). */
async function respondingActor(): Promise<Actor> {
	const actor = await authorize("respond_alerts", { type: "alert" });
	assertAlertingEntitled(actor);
	return actor;
}

/** `manage_alerts` (recording) + the plan gate: the preamble of every configuration write here. */
async function managingActor(): Promise<Actor> {
	const actor = await authorize("manage_alerts", { type: "alert" });
	assertAlertingEntitled(actor);
	return actor;
}

/**
 * Refuses a create once the org holds the most channels or policies it may configure
 * ({@link ALERT_CHANNELS_MAX} / {@link ALERT_POLICIES_MAX}). Those caps are the server-side bounds
 * the Alerts hub's two unpaged lists are recorded against (`apps/console/list-standard/`, #7489):
 * configuration is capped HERE, at the write, so the read can return every row without paging and
 * without ever cutting one off.
 *
 * Takes a per-org, per-kind transaction lock before counting, so two creates racing at the cap
 * cannot both see room — the second waits for the first to commit and then counts its row.
 */
async function assertRoomFor(tx: Tx, kind: "channels" | "policies", orgId: string): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`alerts-cap:${kind}:${orgId}`}, 0))`);
	const [row] =
		kind === "channels"
			? await tx.select({ n: count() }).from(alertChannels).where(eq(alertChannels.org_id, orgId))
			: await tx.select({ n: count() }).from(alertRules).where(eq(alertRules.org_id, orgId));
	const max = kind === "channels" ? ALERT_CHANNELS_MAX : ALERT_POLICIES_MAX;
	if ((row?.n ?? 0) >= max) {
		const noun = kind === "channels" ? "alert channels" : "alert policies";
		throw new ActionRefusal(
			"conflict",
			`This organization already has ${max} ${noun}, the most it can configure. Delete one before adding another.`,
		);
	}
}

// ── Channels ────────────────────────────────────────────────────────────────────

/** Actionable error when a secret-bearing channel is configured without the key. */
const ENCRYPTION_KEY_ERROR =
	"Encryption is not configured, so destination URLs and keys can't be stored. " +
	"Set ALETHIA_CRED_ENCRYPTION_KEY (generate: openssl rand -base64 32) and restart. " +
	"Email channels work without it.";

/** What every id-addressed channel write says when the id does not resolve in the org. */
const CHANNEL_NOT_FOUND = "Channel not found.";

/**
 * Verifies the supplied endpoint, then creates the channel only if it works — a channel never
 * exists unverified. A destination that does not verify comes back as `{ added: false, error }`
 * (nothing is persisted) so the add-channel sheet can surface it inline.
 */
export async function addChannel(raw: z.input<typeof channelInputSchema>): Promise<ActionResult<AddChannelOutcome>> {
	return defineAction({ input: channelInputSchema, run: ({ input }) => createChannel(input) })(raw);
}

/** The body of {@link addChannel}, on already-validated input. */
async function createChannel(data: ChannelInput): Promise<AddChannelOutcome> {
	const actor = await managingActor();

	// Secret-bearing channels need the encryption key — fail with guidance, not an
	// opaque crypto throw from encryptSecret.
	if (data.type !== "email" && !isCredEncryptionConfigured()) {
		return { added: false, error: ENCRYPTION_KEY_ERROR };
	}
	if (!channelDestinationPresent(data)) {
		return {
			added: false,
			error:
				data.type === "pagerduty"
					? "PagerDuty needs an integration routing key."
					: "Email needs a recipient; the others need a destination URL.",
		};
	}

	// failOpen: this limit is a courtesy — it damps repeat test deliveries to an endpoint the org itself
	// configured, behind manage_alerts. During a database outage it admits the hit, so the person is told
	// the save failed (the insert below needs the database) rather than "too many attempts".
	const limit = await checkRateLimit(`verify:${actor.orgId}:new`, 5, 60_000, { failOpen: true });
	if (!limit.ok) {
		return { added: false, error: "Too many attempts — wait a minute and try again." };
	}

	// A retired Teams URL or an outside email address is an answer for the field, like a failed verify.
	const refusal = await destinationRefusal(actor.orgId, draftOf(data));
	if (refusal) return { added: false, error: refusal };

	// The cap is checked before the endpoint is sent a test delivery, so a full org is told so without
	// a wasted verification — and again under the lock at the insert, which is the check that binds.
	const db = getServiceDb();
	await db.transaction((tx) => assertRoomFor(tx, "channels", actor.orgId));

	const { secret, signingSecret } = newDestinationSecret(draftOf(data));
	const now = new Date();

	// Verify the endpoint BEFORE persisting against a transient (unsaved) channel.
	const preview: typeof alertChannels.$inferSelect = {
		id: "preview",
		org_id: actor.orgId,
		type: data.type,
		name: data.name,
		config: channelConfig(data),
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
		await getChannelSender(data.type).verify(preview);
	} catch (err) {
		return { added: false, error: friendlyVerifyError(err) };
	}

	const [row] = await db.transaction(async (tx) => {
		await assertRoomFor(tx, "channels", actor.orgId);
		return tx
			.insert(alertChannels)
			.values({
				org_id: actor.orgId,
				type: data.type,
				name: data.name,
				enabled: data.enabled,
				config: channelConfig(data),
				secret,
				is_verified: true,
				last_verified_at: now,
				created_by: actor.userId,
			})
			.returning({ id: alertChannels.id });
	});
	return { added: true, id: row.id, ...(signingSecret ? { signingSecret } : {}) };
}

/**
 * The non-secret config a create or an edit writes: the email recipients, and a webhook's body
 * format. An edit keeps what the form does not carry — a webhook's rotation overlap end.
 */
function channelConfig(data: Pick<ChannelInput, "type" | "recipients" | "format">, stored?: AlertChannelConfig): AlertChannelConfig {
	return {
		recipients: data.recipients ?? [],
		...(data.type === "webhook" ? { format: data.format ?? stored?.format ?? "standard" } : {}),
		...(stored?.signing_overlap_until ? { signing_overlap_until: stored.signing_overlap_until } : {}),
	};
}

const updateChannelInput = channelInputSchema.extend({ id: z.string().uuid() });

/** Updates a channel. A secret is only re-encrypted when new fields are supplied. */
export async function updateChannel(
	raw: z.input<typeof updateChannelInput>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({ input: updateChannelInput, run: ({ input }) => rewriteChannel(input) })(raw);
}

/**
 * The body of {@link updateChannel}. A destination of a retired type cannot be edited (only deleted).
 * A Teams destination retired for its connector URL can be given a Workflows URL, which brings it
 * back: the retirement is cleared, and it stays unverified until tested.
 */
async function rewriteChannel({ id, ...data }: z.output<typeof updateChannelInput>): Promise<{ id: string }> {
	const actor = await managingActor();
	// Only blocks when new secret fields are supplied (a blank URL keeps the old one).
	if (data.type !== "email" && Boolean(data.secret?.url || data.secret?.routingKey) && !isCredEncryptionConfigured()) {
		throw new ActionRefusal("conflict", ENCRYPTION_KEY_ERROR);
	}
	const db = getServiceDb();
	const [stored] = await db
		.select()
		.from(alertChannels)
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
		.limit(1);
	if (!stored) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
	if (isRetiredChannelType(stored.type) || stored.retired_reason === "type_removed") {
		throw new ActionRefusal("conflict", RETIRED_TYPE_MESSAGE);
	}
	if (stored.type !== data.type) {
		throw new ActionRefusal("conflict", "A destination's type cannot be changed. Create a new destination instead.");
	}
	// "Owners and admins" has no list to edit — its recipients are resolved at each send — so only
	// its name and whether it is on change.
	if (stored.config.audience) {
		const [kept] = await db
			.update(alertChannels)
			.set({ name: data.name, enabled: data.enabled, updated_at: new Date() })
			.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
			.returning({ id: alertChannels.id });
		if (!kept) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
		return kept;
	}
	const refusal = await destinationRefusal(actor.orgId, draftOf(data));
	if (refusal) {
		throw new FieldRefusal({ [data.type === "email" ? "recipients" : "secret.url"]: [refusal] }, refusal);
	}
	const secret = editedDestinationSecret(stored.secret, draftOf(data));
	// A retired Teams destination comes back only with a new URL (which destinationRefusal has checked).
	const revive = stored.retired_reason === "teams_connector_url" && Boolean(data.secret?.url);
	if (stored.retired_reason === "teams_connector_url" && !revive && data.enabled) {
		throw new ActionRefusal("conflict", "Paste the URL of a Teams Workflows webhook before turning this destination back on.");
	}

	const [row] = await db
		.update(alertChannels)
		.set({
			name: data.name,
			enabled: data.enabled,
			config: channelConfig(data, stored.config),
			is_verified: false,
			...(secret ? { secret } : {}),
			...(revive ? { retired_reason: null, retired_at: null, owners_notified_at: null } : {}),
			updated_at: new Date(),
		})
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
		.returning({ id: alertChannels.id });
	if (!row) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
	return row;
}

/** What rotating a webhook's signing secret returns: the new secret, shown once, and when the old one stops. */
export interface RotatedSecret {
	id: string;
	signingSecret: string;
	/** When the previous secret stops signing (ISO 8601); null when there was none to keep. */
	overlapUntil: string | null;
}

const rotateInput = idInput.extend({ window: z.enum(["1h", "24h", "7d"]).default("24h") });

/**
 * Generates a new signing secret for a webhook destination and returns it, once. The previous secret
 * keeps signing beside it for the chosen window (1 hour, 24 hours or 7 days;
 * lib/alerts/webhook-signing.ts), so a receiver can switch over without a failed delivery. Rotating a
 * webhook made before Alethia generated secrets moves it onto Standard Webhooks signing.
 */
export async function rotateChannelSecret(raw: z.input<typeof rotateInput>): Promise<ActionResult<RotatedSecret>> {
	return defineAction({
		input: rotateInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			if (!isCredEncryptionConfigured()) throw new ActionRefusal("conflict", ENCRYPTION_KEY_ERROR);
			const stored = await storedWebhook(actor.orgId, input.id);
			const { secret, signingSecret, overlapUntil } = rotatedDestinationSecret(stored.secret, new Date(), input.window);
			const { signing_overlap_until: _ended, ...config } = stored.config;
			const [row] = await getServiceDb()
				.update(alertChannels)
				.set({
					secret,
					config: overlapUntil ? { ...config, signing_overlap_until: overlapUntil } : config,
					updated_at: new Date(),
				})
				.where(and(eq(alertChannels.id, stored.id), eq(alertChannels.org_id, actor.orgId)))
				.returning({ id: alertChannels.id });
			if (!row) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
			return { id: row.id, signingSecret, overlapUntil };
		},
	})(raw);
}

/**
 * Ends a rotation's overlap early: the previous signing secret is dropped, so only the new one signs
 * from the next delivery on. For when the receiver already checks the new secret.
 */
export async function endSigningOverlap(raw: z.input<typeof idInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: idInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			if (!isCredEncryptionConfigured()) throw new ActionRefusal("conflict", ENCRYPTION_KEY_ERROR);
			const stored = await storedWebhook(actor.orgId, input.id);
			const secret = overlapEndedSecret(stored.secret);
			const { signing_overlap_until: _ended, ...config } = stored.config;
			const [row] = await getServiceDb()
				.update(alertChannels)
				.set({ ...(secret ? { secret } : {}), config, updated_at: new Date() })
				.where(and(eq(alertChannels.id, stored.id), eq(alertChannels.org_id, actor.orgId)))
				.returning({ id: alertChannels.id });
			if (!row) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
			return { id: row.id };
		},
	})(raw);
}

/** The org's webhook destination `id`, refused when it is missing or another type. */
async function storedWebhook(orgId: string, id: string): Promise<typeof alertChannels.$inferSelect> {
	const [stored] = await getServiceDb()
		.select()
		.from(alertChannels)
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, orgId)))
		.limit(1);
	if (!stored) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
	if (stored.type !== "webhook") {
		throw new ActionRefusal("conflict", "Only a webhook destination has a signing secret.");
	}
	return stored;
}

/** Deletes a channel (its policy bindings cascade; deliveries keep history via SET NULL). */
/** The refusal of a delete of the built-in "Owners and admins" destination. */
const BUILTIN_DESTINATION_MESSAGE = "Owners and admins is built in and cannot be deleted. Pause it instead.";

export async function deleteChannel(raw: z.input<typeof idInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: idInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			const db = getServiceDb();
			// "Owners and admins" is built in: the built-in rule and the recommended rules send to it,
			// so it is never deleted (the console offers no Delete for it; this holds for any caller).
			const [row] = await db
				.delete(alertChannels)
				.where(
					and(
						eq(alertChannels.id, input.id),
						eq(alertChannels.org_id, actor.orgId),
						sql`${alertChannels.config}->>'audience' is null`,
					),
				)
				.returning({ id: alertChannels.id });
			if (!row) {
				const [kept] = await db
					.select({ id: alertChannels.id })
					.from(alertChannels)
					.where(and(eq(alertChannels.id, input.id), eq(alertChannels.org_id, actor.orgId)))
					.limit(1);
				if (kept) throw new ActionRefusal("conflict", BUILTIN_DESTINATION_MESSAGE);
				throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
			}
			// A deleted channel can leave a policy with no destination; the emit cache holds rules.
			invalidateOrgRules(actor.orgId);
			return row;
		},
	})(raw);
}

const channelEnabledInput = z.object({ id: z.string().uuid(), enabled: z.boolean() });

/**
 * Toggles a channel's enabled flag only — unlike updateChannel this does NOT reset
 * verification (enabling/disabling shouldn't invalidate a proven endpoint).
 */
export async function setChannelEnabled(
	raw: z.input<typeof channelEnabledInput>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: channelEnabledInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			// A retired destination cannot be switched back on (pausing it is a no-op it already is):
			// the condition below matches only a row that is not retired, or a request to disable.
			const [row] = await getServiceDb()
				.update(alertChannels)
				.set({ enabled: input.enabled, updated_at: new Date() })
				.where(
					and(
						eq(alertChannels.id, input.id),
						eq(alertChannels.org_id, actor.orgId),
						input.enabled ? isNull(alertChannels.retired_reason) : undefined,
					),
				)
				.returning({ id: alertChannels.id });
			if (!row) {
				if (input.enabled && (await channelIsRetired(actor.orgId, input.id))) {
					throw new ActionRefusal("conflict", RETIRED_CHANNEL_MESSAGE);
				}
				throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);
			}
			return row;
		},
	})(raw);
}

/**
 * Sends a given-up delivery once more, now ("Retry now"). It goes back to pending with ONE more attempt
 * allowed, not a fresh set, so a destination that is still down is given up again after one try.
 * Org-bound, and only a `dead` delivery: a pending or sent one is not touched.
 */
export async function retryDelivery(raw: z.input<typeof idInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: idInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			const [row] = await getServiceDb()
				.update(alertDeliveries)
				.set({
					status: "pending",
					next_attempt_at: null,
					max_attempts: sql`${alertDeliveries.attempts} + 1`,
				})
				.where(
					and(
						eq(alertDeliveries.id, input.id),
						eq(alertDeliveries.org_id, actor.orgId),
						eq(alertDeliveries.status, "dead"),
						isNotNull(alertDeliveries.channel_id),
					),
				)
				.returning();
			if (!row) throw new ActionRefusal("conflict", DELIVERY_NOT_RETRYABLE);
			// Sent now rather than at the next minute's sweep; deliverOne claims the row, so a sweep
			// that reaches it at the same moment does not send it twice.
			await dispatchDeliveries([row]);
			return { id: row.id };
		},
	})(raw);
}

/** The refusal of a retry of a delivery that is not given up, or whose destination was deleted. */
const DELIVERY_NOT_RETRYABLE = "Only a given-up delivery to a destination that still exists can be retried.";

/** Sends a synthetic test event through the channel and records the result. */
export async function verifyChannel(raw: z.input<typeof idInput>): Promise<ActionResult<VerifyChannelOutcome>> {
	return defineAction({ input: idInput, run: ({ input }) => verifyOwnedChannel(input.id) })(raw);
}

/** The body of {@link verifyChannel}. */
async function verifyOwnedChannel(id: string): Promise<VerifyChannelOutcome> {
	const actor = await managingActor();

	// Verification sends a real delivery (email, chat, webhook, PagerDuty) — throttle repeats so the
	// button can't be used to spam an endpoint. Shared across replicas (lib/rate-limit.ts). failOpen for
	// addChannel's reason: a courtesy limit, and the channel read below needs the database anyway, so an
	// outage surfaces as that failure rather than as "too many attempts".
	const limit = await checkRateLimit(`verify:${actor.orgId}:${id}`, 3, 60_000, { failOpen: true });
	if (!limit.ok) {
		return { verified: false, error: "Too many verification attempts — wait a minute and try again." };
	}

	const db = getServiceDb();
	const [channel] = await db
		.select()
		.from(alertChannels)
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, actor.orgId)))
		.limit(1);
	if (!channel) throw new ActionRefusal("not-found", CHANNEL_NOT_FOUND);

	try {
		await getChannelSender(channel.type).verify(channel);
	} catch (err) {
		return { verified: false, error: friendlyVerifyError(err) };
	}
	await db
		.update(alertChannels)
		.set({ is_verified: true, last_verified_at: new Date() })
		.where(and(eq(alertChannels.id, channel.id), eq(alertChannels.org_id, actor.orgId)));
	return { verified: true };
}

/**
 * Maps a raw sender/network error to a friendly, actionable verification message.
 *
 * A refusal by the outbound-URL guard always reads as {@link UNREACHABLE_DESTINATION}: its own
 * message describes how the destination resolved, which is the server's business, so it is logged
 * here and never returned.
 */
function friendlyVerifyError(err: unknown): string {
	if (err instanceof SsrfError) {
		log.warn("[alerts] channel destination refused by the outbound guard", { err });
		return UNREACHABLE_DESTINATION;
	}
	const raw = err instanceof Error ? err.message : String(err);
	const low = raw.toLowerCase();
	if (
		low.includes("fetch failed") ||
		low.includes("network") ||
		low.includes("enotfound") ||
		low.includes("econnrefused") ||
		low.includes("eai_again") ||
		low.includes("certificate") ||
		low.includes("tls")
	)
		return "Couldn't reach the endpoint — check the URL is correct and publicly reachable.";
	if (low.includes("timed out") || low.includes("timeout") || low.includes("etimedout"))
		return "The endpoint timed out — it didn't respond in time.";
	if (/\b40[13]\b/.test(raw))
		return "The endpoint rejected the request (auth) — double-check the webhook URL or signing secret.";
	if (/\b404\b/.test(raw))
		return "Endpoint not found (404) — the URL looks wrong.";
	if (/\b5\d\d\b/.test(raw))
		return "The endpoint returned a server error — try again shortly.";
	if (low.includes("no recipients"))
		return "Add at least one recipient before verifying.";
	if (low.includes("no url") || low.includes("no webhook"))
		return "Configure the endpoint URL before verifying.";
	// Sender messages (e.g. "Microsoft Teams responded 429 Too Many Requests") are already clear.
	return raw;
}

/** The destination fields of a validated channel input. */
function draftOf(data: ChannelInput) {
	return {
		type: data.type,
		recipients: data.recipients,
		url: data.secret?.url,
		routingKey: data.secret?.routingKey,
	};
}

/** What re-enabling a retired destination is told. */
const RETIRED_CHANNEL_MESSAGE =
	"Alethia switched this destination off because it can no longer deliver. Delete it, or for Microsoft Teams paste a Workflows webhook URL to bring it back.";

/** Whether the org's channel `id` exists and is retired. */
async function channelIsRetired(orgId: string, id: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ retired: alertChannels.retired_reason })
		.from(alertChannels)
		.where(and(eq(alertChannels.id, id), eq(alertChannels.org_id, orgId)))
		.limit(1);
	return Boolean(row?.retired);
}

/** Whether the input carries a usable destination for its transport. */
function channelDestinationPresent(data: ChannelInput): boolean {
	if (data.type === "email") return (data.recipients?.length ?? 0) > 0;
	if (data.type === "pagerduty") return Boolean(data.secret?.routingKey);
	return Boolean(data.secret?.url);
}

// ── Recommended rules ───────────────────────────────────────────────────────────

/** Which recommended rules to turn on, and where else they go. */
const recommendedInput = z.object({
	ids: z
		.array(z.string().refine((id) => RECOMMENDED_RULES.some((r) => r.id === id), "Unknown recommended rule."))
		.min(1)
		.max(RECOMMENDED_RULES.length)
		.optional(),
	alsoTo: z.array(z.uuid()).max(ALERT_CHANNELS_MAX).optional(),
});

/** What turning on the recommended rules did. */
export interface RecommendedRulesOutcome {
	/** The rules created now (a recommended rule the org already has, by name, is left alone). */
	created: string[];
	/** The "Owners and admins" destination they send to. */
	destinationId: string;
}

/**
 * Turns on the recommended rules (lib/alerts/recommended.ts) with one click: finds or creates the
 * "Owners and admins" email destination, then creates each recommended rule the org does not have
 * yet, bound to it. All or nothing: when the org has no room for every missing rule, nothing is
 * created. Each rule is an ordinary rule afterwards.
 *
 * The dialog (`?recommended=1`) narrows it: `ids` picks which of the six (absent = all), and
 * `alsoTo` adds the org's own destinations beside Owners and admins. Every `alsoTo` id must be the
 * org's, as for any rule binding.
 */
export async function turnOnRecommendedRules(
	raw: z.input<typeof recommendedInput> = {},
): Promise<ActionResult<RecommendedRulesOutcome>> {
	return defineAction({
		input: recommendedInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			const alsoTo = [...new Set(input.alsoTo ?? [])];
			await assertChannelsOwned(actor.orgId, alsoTo);
			const picked = input.ids ? new Set(input.ids) : null;
			const outcome = await getServiceDb().transaction(async (tx) => {
				const existing = await tx
					.select({ name: alertRules.name })
					.from(alertRules)
					.where(eq(alertRules.org_id, actor.orgId));
				const missing = missingRecommendedRules(existing.map((r) => r.name)).filter(
					(r) => picked === null || picked.has(r.id),
				);

				const [found] = await tx
					.select({ id: alertChannels.id })
					.from(alertChannels)
					.where(
						and(
							eq(alertChannels.org_id, actor.orgId),
							eq(alertChannels.type, "email"),
							sql`${alertChannels.config}->>'audience' = 'owners_and_admins'`,
							isNull(alertChannels.retired_reason),
						),
					)
					.limit(1);
				let destinationId = found?.id;
				if (!destinationId) {
					await assertRoomFor(tx, "channels", actor.orgId);
					const [made] = await tx
						.insert(alertChannels)
						.values({
							org_id: actor.orgId,
							type: "email",
							name: OWNERS_AND_ADMINS_DESTINATION,
							config: { audience: "owners_and_admins" },
							is_verified: true,
							created_by: actor.userId,
						})
						.returning({ id: alertChannels.id });
					destinationId = made.id;
				}
				if (missing.length === 0) return { created: [], destinationId, rules: [] };

				await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`alerts-cap:policies:${actor.orgId}`}, 0))`);
				if (existing.length + missing.length > ALERT_POLICIES_MAX) {
					throw new ActionRefusal(
						"conflict",
						`Turning on the recommended rules needs room for ${missing.length} more, and this organization can configure at most ${ALERT_POLICIES_MAX} rules. Delete ${existing.length + missing.length - ALERT_POLICIES_MAX} first.`,
					);
				}
				const rules = await tx
					.insert(alertRules)
					.values(
						missing.map((r) => ({
							org_id: actor.orgId,
							name: r.name,
							description: r.description,
							event_patterns: r.event_patterns,
							match: r.match,
							severity: r.severity,
							created_by: actor.userId,
						})),
					)
					.returning({
						id: alertRules.id,
						name: alertRules.name,
						enabled: alertRules.enabled,
						event_patterns: alertRules.event_patterns,
					});
				const to = [destinationId, ...alsoTo.filter((id) => id !== destinationId)];
				await tx
					.insert(alertRuleChannels)
					.values(rules.flatMap((r) => to.map((channel_id) => ({ rule_id: r.id, channel_id }))));
				return { created: rules.map((r) => r.name), destinationId, rules };
			});
			invalidateOrgRules(actor.orgId);
			// What is already true opens now, not at its next event (lib/alerts/catch-up.ts).
			await catchUpRules(actor.orgId, outcome.rules);
			return { created: outcome.created, destinationId: outcome.destinationId };
		},
	})(raw);
}

// ── Policies ────────────────────────────────────────────────────────────────────

/** What every id-addressed policy write says when the id does not resolve in the org. */
const POLICY_NOT_FOUND = "Alert policy not found.";

/** Security patterns (authz.*) need advancedAlerting; ops/system patterns are free. */
function assertPatternsAllowed(patterns: string[], advancedAlerting: boolean): void {
	if (patterns.some(isSecurityKey) && !advancedAlerting) {
		throw new ActionRefusal(
			"entitlement",
			"Security events (PDP activity) require an Enterprise plan.",
			"advancedAlerting",
		);
	}
}

/**
 * Refuses a rule whose every pattern is a notice and that tells nobody: a notice never reaches
 * in-app, so such a rule would send nothing. Any rule with an alert signal reaches in-app.
 */
function assertSendsSomewhere(patterns: readonly string[], channels: readonly unknown[]): void {
	if (channels.length > 0) return;
	if (patterns.length > 0 && patterns.every((p) => isNotice(p))) {
		throw new FieldRefusal({ channels: [NOTICE_ONLY_NEEDS_DESTINATION] }, NOTICE_ONLY_NEEDS_DESTINATION);
	}
}

/** Creates a policy and binds its channels. */
export async function createPolicy(raw: z.input<typeof policyInputSchema>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: policyInputSchema,
		run: async ({ input: data }) => {
			const actor = await managingActor();
			assertPatternsAllowed(data.event_patterns, getEntitlements(actor).advancedAlerting);
			assertSendsSomewhere(data.event_patterns, data.channels);

			const db = getServiceDb();
			await assertChannelsOwned(
				actor.orgId,
				data.channels.map((c) => c.id),
			);

			const rule = await db.transaction(async (tx) => {
				await assertRoomFor(tx, "policies", actor.orgId);
				const [created] = await tx
					.insert(alertRules)
					.values({
						org_id: actor.orgId,
						name: data.name,
						description: data.description ?? null,
						event_patterns: data.event_patterns,
						match: data.match,
						severity: data.severity,
						throttle_seconds: data.throttle_seconds,
						escalate: data.escalate,
						recipient: data.recipient ?? null,
						enabled: data.enabled,
						created_by: actor.userId,
					})
					.returning({ id: alertRules.id });

				if (data.channels.length > 0)
					await tx.insert(alertRuleChannels).values(
					data.channels.map((c) => ({
						rule_id: created.id,
						channel_id: c.id,
						min_severity: c.min_severity ?? null,
					})),
				);
				return created;
			});
			invalidateOrgRules(actor.orgId);
			await catchUpRules(actor.orgId, [{ id: rule.id, enabled: data.enabled, event_patterns: data.event_patterns }]);
			return rule;
		},
	})(raw);
}

const updatePolicyInput = policyInputSchema.extend({ id: z.string().uuid() });

/** Updates a policy and replaces its channel bindings. */
export async function updatePolicy(raw: z.input<typeof updatePolicyInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: updatePolicyInput,
		run: async ({ input: { id, ...data } }) => {
			const actor = await managingActor();
			assertPatternsAllowed(data.event_patterns, getEntitlements(actor).advancedAlerting);
			assertSendsSomewhere(data.event_patterns, data.channels);

			const db = getServiceDb();
			await assertChannelsOwned(
				actor.orgId,
				data.channels.map((c) => c.id),
			);

			// The alerts of signals the edited rule no longer watches end (reason `rule_changed`) before the
			// edit, while the old bindings still exist; a rule saved disabled keeps none open.
			await resolveAlertsForRule(actor.orgId, id, (signal) =>
				data.enabled && data.event_patterns.some((p) => eventMatches(p, signal)),
			);

			// One transaction, and the channel rewrite keys on the rule the ORG-BOUND update matched — never
			// on the caller's `id`. A policy of another organization matches no row here, so it is refused
			// as not found before any binding is touched.
			const updated = await db.transaction(async (tx) => {
				const [rule] = await tx
					.update(alertRules)
					.set({
						name: data.name,
						description: data.description ?? null,
						event_patterns: data.event_patterns,
						match: data.match,
						severity: data.severity,
						throttle_seconds: data.throttle_seconds,
						escalate: data.escalate,
						recipient: data.recipient ?? null,
						enabled: data.enabled,
						updated_at: new Date(),
					})
					.where(and(eq(alertRules.id, id), eq(alertRules.org_id, actor.orgId)))
					.returning({ id: alertRules.id });
				if (!rule) throw new ActionRefusal("not-found", POLICY_NOT_FOUND);

				await tx.delete(alertRuleChannels).where(eq(alertRuleChannels.rule_id, rule.id));
				if (data.channels.length > 0)
					await tx.insert(alertRuleChannels).values(
					data.channels.map((c) => ({
						rule_id: rule.id,
						channel_id: c.id,
						min_severity: c.min_severity ?? null,
					})),
				);
				return rule;
			});
			invalidateOrgRules(actor.orgId);
			// An edit that adds a signal, or saves the rule on, catches up what is already true; a condition
			// the rule already has open is left as it is.
			await catchUpRules(actor.orgId, [{ id: updated.id, enabled: data.enabled, event_patterns: data.event_patterns }]);
			return updated;
		},
	})(raw);
}

const policyEnabledInput = z.object({ id: z.string().uuid(), enabled: z.boolean() });

/** Enables/disables a policy without opening the editor. */
export async function togglePolicy(raw: z.input<typeof policyEnabledInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: policyEnabledInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			// A rule turned off stops watching: its open alerts end with it.
			if (!input.enabled) await resolveAlertsForRule(actor.orgId, input.id);
			const [row] = await getServiceDb()
				.update(alertRules)
				.set({ enabled: input.enabled, updated_at: new Date() })
				.where(and(eq(alertRules.id, input.id), eq(alertRules.org_id, actor.orgId)))
				.returning({ id: alertRules.id, enabled: alertRules.enabled, event_patterns: alertRules.event_patterns });
			if (!row) throw new ActionRefusal("not-found", POLICY_NOT_FOUND);
			invalidateOrgRules(actor.orgId);
			await catchUpRules(actor.orgId, [row]);
			return { id: row.id };
		},
	})(raw);
}

/** Deletes a policy (its bindings cascade). */
export async function deletePolicy(raw: z.input<typeof idInput>): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: idInput,
		run: async ({ input }) => {
			const actor = await managingActor();
			// Its open alerts end first, while its bindings still exist, so on-call destinations hear the
			// resolve (lib/alerts/lifecycle.ts). Org-bound: another org's id resolves nothing.
			await resolveAlertsForRule(actor.orgId, input.id);
			const [row] = await getServiceDb()
				.delete(alertRules)
				.where(and(eq(alertRules.id, input.id), eq(alertRules.org_id, actor.orgId)))
				.returning({ id: alertRules.id });
			if (!row) throw new ActionRefusal("not-found", POLICY_NOT_FOUND);
			invalidateOrgRules(actor.orgId);
			return row;
		},
	})(raw);
}

/** Guards that every bound channel belongs to the actor's org (no cross-org binding). */
async function assertChannelsOwned(orgId: string, channelIds: string[]): Promise<void> {
	if (channelIds.length === 0) return;
	const owned = await getServiceDb()
		.select({ id: alertChannels.id })
		.from(alertChannels)
		.where(and(eq(alertChannels.org_id, orgId), inArray(alertChannels.id, channelIds)));
	if (owned.length !== channelIds.length) {
		throw new ActionRefusal("not-found", "One or more channels are invalid.");
	}
}

// ── Triage: acknowledge, snooze, resolve, and their undo ─────────────────────────

const triageInput = z.object({ ids: z.array(z.uuid()).min(1).max(ALERT_TRIAGE_MAX) });

const snoozeInput = triageInput.extend({ until: z.iso.datetime({ offset: true }) });

/** What one triage call did: the alerts it changed, and the ones it left (gone or already resolved). */
export interface TriageOutcome {
	changed: string[];
	skipped: string[];
}

/**
 * Applies `change` to each alert in `ids` (deduplicated, in order) under the responding actor, and
 * reports which changed. Acting on a raised alert needs `respond_alerts` (SPEC D4), which operators
 * hold as well as admins; a member who may only view alerts sees them and acts on none.
 */
async function triage(
	ids: readonly string[],
	change: (orgId: string, id: string, userId: string) => Promise<AlertChange | { ok: false; reason: string }>,
): Promise<TriageOutcome> {
	const actor = await respondingActor();
	const outcome: TriageOutcome = { changed: [], skipped: [] };
	for (const id of new Set(ids)) {
		const result = await change(actor.orgId, id, actor.userId);
		(result.ok ? outcome.changed : outcome.skipped).push(id);
	}
	return outcome;
}

/** Acknowledges the alerts: someone is on them, so repeats and reminders stop. */
export async function acknowledgeAlerts(raw: z.input<typeof triageInput>): Promise<ActionResult<TriageOutcome>> {
	return defineAction({
		input: triageInput,
		run: ({ input }) => triage(input.ids, acknowledgeAlert),
	})(raw);
}

/** Snoozes the alerts until `until` (in the future, at most a week away). */
export async function snoozeAlerts(raw: z.input<typeof snoozeInput>): Promise<ActionResult<TriageOutcome>> {
	return defineAction({
		input: snoozeInput,
		run: ({ input }) => {
			const until = new Date(input.until);
			const ahead = until.getTime() - Date.now();
			if (ahead <= 0) {
				const past = "Pick a time in the future to snooze until.";
				throw new FieldRefusal({ until: [past] }, past);
			}
			if (ahead > ALERT_SNOOZE_MAX_MS) {
				const long = "A snooze can last at most a week. To stop hearing about it for longer, change the rule.";
				throw new FieldRefusal({ until: [long] }, long);
			}
			return triage(input.ids, (orgId, id) => snoozeAlert(orgId, id, until));
		},
	})(raw);
}

/** Resolves the alerts as a person; on-call destinations are told, so their incidents close. */
export async function resolveAlerts(raw: z.input<typeof triageInput>): Promise<ActionResult<TriageOutcome>> {
	return defineAction({
		input: triageInput,
		run: ({ input }) => triage(input.ids, resolveAlertByPerson),
	})(raw);
}

/** Returns acknowledged or snoozed alerts to open: the Undo of an acknowledge or a snooze. */
export async function reopenAlerts(raw: z.input<typeof triageInput>): Promise<ActionResult<TriageOutcome>> {
	return defineAction({
		input: triageInput,
		run: ({ input }) => triage(input.ids, (orgId, id) => reopenAlert(orgId, id)),
	})(raw);
}
