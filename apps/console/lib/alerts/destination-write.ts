// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rules every write of a destination follows, whichever surface made it (the console actions in
// app/server/actions/alerts.ts, the CLI route app/api/cli/channels/route.ts):
//   * a retired type is refused (./destination-types.ts);
//   * a Teams destination on a retired Office 365 connector URL is refused, with what to create;
//   * an email destination may list only members of the organization (./recipients.ts);
//   * a webhook's signing secret is generated here and returned once — never accepted as input.

import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import type { AlertChannelType } from "@/lib/db/schema/enums";
import type { EncryptedSecret } from "@/types/jsonb.types";
import {
	isRetiredChannelType,
	isRetiredTeamsUrl,
	RETIRED_TEAMS_URL_MESSAGE,
	RETIRED_TYPE_MESSAGE,
} from "./destination-types";
import { INCIDENT_IO_TOKEN_MESSAGE, INCIDENT_IO_URL_MESSAGE, parseIncidentIoSource } from "./incident-io-source";
import { nonMemberMessage, nonMemberRecipients } from "./recipients";
import {
	generateSigningSecret,
	ROTATION_WINDOWS,
	rotateKeys,
	type RotationWindow,
	type WebhookSigningKeys,
} from "./webhook-signing";

/** The plaintext destination fields of one write. */
export interface DestinationDraft {
	type: AlertChannelType;
	recipients?: string[];
	url?: string;
	routingKey?: string;
	/** incident.io: the alert source's secret token, when it arrives apart from the URL. */
	token?: string;
}

/**
 * The destination fields a draft stores. An incident.io source URL is reduced to the source's own URL,
 * and a `?token=` inside it becomes the `token` field (lib/alerts/incident-io-source.ts) — a token given
 * on its own wins. Every other type stores what it was given.
 */
function storedFields(draft: DestinationDraft): Record<string, string> {
	const fields: Record<string, string> = {};
	if (draft.type === "incident_io") {
		const source = draft.url ? parseIncidentIoSource(draft.url) : null;
		if (source) fields.url = source.url;
		const token = draft.token?.trim() || source?.token;
		if (token) fields.token = token;
		return fields;
	}
	if (draft.url) fields.url = draft.url;
	if (draft.routingKey) fields.routingKey = draft.routingKey;
	return fields;
}

/**
 * Whether a NEW draft carries everything its type needs to send: recipients for email, a routing key
 * for PagerDuty, a URL and a token for incident.io, a URL for the rest.
 */
export function destinationPresent(draft: DestinationDraft): boolean {
	if (draft.type === "email") return (draft.recipients?.length ?? 0) > 0;
	if (draft.type === "pagerduty") return Boolean(draft.routingKey);
	if (draft.type === "incident_io") {
		const fields = storedFields(draft);
		return Boolean(draft.url) && Boolean(fields.token);
	}
	return Boolean(draft.url);
}

/** What a new draft missing its destination is told, in its type's own words. */
export function missingDestinationMessage(draft: DestinationDraft): string {
	if (draft.type === "pagerduty") return "PagerDuty needs an integration routing key.";
	if (draft.type === "incident_io") return draft.url ? INCIDENT_IO_TOKEN_MESSAGE : INCIDENT_IO_URL_MESSAGE;
	return "Email needs a recipient; the others need a destination URL.";
}

/**
 * Why this draft cannot be saved for `orgId`, or null when it can. Reads the organization's members
 * only for an email draft.
 */
export async function destinationRefusal(orgId: string, draft: DestinationDraft): Promise<string | null> {
	if (isRetiredChannelType(draft.type)) return RETIRED_TYPE_MESSAGE;
	if (draft.type === "teams" && draft.url && isRetiredTeamsUrl(draft.url)) return RETIRED_TEAMS_URL_MESSAGE;
	if (draft.type === "incident_io" && draft.url && !parseIncidentIoSource(draft.url)) return INCIDENT_IO_URL_MESSAGE;
	if (draft.type === "email") {
		const outside = await nonMemberRecipients(orgId, draft.recipients ?? []);
		if (outside.length > 0) return nonMemberMessage(outside);
	}
	return null;
}

/** The encrypted secret of a NEW destination, and the webhook signing secret to show once. */
export function newDestinationSecret(draft: DestinationDraft): {
	secret: EncryptedSecret | null;
	signingSecret?: string;
} {
	const fields = storedFields(draft);
	let signingSecret: string | undefined;
	if (draft.type === "webhook") {
		signingSecret = generateSigningSecret();
		fields.signingSecret = signingSecret;
	}
	return {
		secret: Object.keys(fields).length > 0 ? encryptSecret(fields) : null,
		...(signingSecret ? { signingSecret } : {}),
	};
}

/**
 * The encrypted secret after an edit that supplies a new URL, routing key or token: those fields
 * replace the stored ones, and everything else in the stored secret (a webhook's signing keys, an
 * incident.io token the edit did not change) is kept. Null when the edit supplies none of them,
 * meaning "keep the stored secret as it is".
 */
export function editedDestinationSecret(
	stored: EncryptedSecret | null,
	draft: DestinationDraft,
): EncryptedSecret | null {
	const changed = storedFields(draft);
	if (Object.keys(changed).length === 0) return null;
	const fields: Record<string, string> = stored ? { ...decryptSecret(stored) } : {};
	return encryptSecret({ ...fields, ...changed });
}

/**
 * A webhook's secret after its signing secret is rotated, the new secret to show once, and when the
 * previous secret stops signing (null when there was no previous secret, so nothing overlaps).
 */
export function rotatedDestinationSecret(
	stored: EncryptedSecret | null,
	now: Date = new Date(),
	window: RotationWindow = "24h",
): {
	secret: EncryptedSecret;
	signingSecret: string;
	overlapUntil: string | null;
} {
	const fields: Record<string, string> = stored ? { ...decryptSecret(stored) } : {};
	const current: WebhookSigningKeys = {
		signingSecret: fields.signingSecret,
		signingSecretPrev: fields.signingSecretPrev,
		signingSecretRotatedAt: fields.signingSecretRotatedAt,
	};
	const { keys, secret } = rotateKeys(current, now);
	delete fields.signingSecretPrev;
	delete fields.signingSecretRotatedAt;
	fields.signingSecret = secret;
	if (keys.signingSecretPrev) fields.signingSecretPrev = keys.signingSecretPrev;
	if (keys.signingSecretRotatedAt) fields.signingSecretRotatedAt = keys.signingSecretRotatedAt;
	const overlapUntil = keys.signingSecretPrev ? new Date(now.getTime() + ROTATION_WINDOWS[window]).toISOString() : null;
	return { secret: encryptSecret(fields), signingSecret: secret, overlapUntil };
}

/**
 * A webhook's secret with the overlap ended: the previous secret is dropped, so only the current one
 * signs from the next delivery on. Null when there was no previous secret to drop.
 */
export function overlapEndedSecret(stored: EncryptedSecret | null): EncryptedSecret | null {
	if (!stored) return null;
	const fields: Record<string, string> = { ...decryptSecret(stored) };
	if (!fields.signingSecretPrev) return null;
	delete fields.signingSecretPrev;
	delete fields.signingSecretRotatedAt;
	return encryptSecret(fields);
}
