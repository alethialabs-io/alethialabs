// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Resend contact calls behind the account dialog's "Release emails" switch, over plain fetch.
//
// Release emails are Resend Broadcasts sent to one segment (the marketing site's public sign-up box
// adds to the same segment; alethialabs-io/web sends them). Resend is the only record of who is on
// the list, so the switch reads its state from here and writes it here; the console stores nothing.
// Checked against https://resend.com/docs/api-reference on 2026-12-03 (Audiences are now Segments;
// contacts are account-wide; `unsubscribed` is account-wide and is what a broadcast's one-click
// unsubscribe link sets):
//
//   GET    /contacts/{email}                          404 when Resend has no such contact
//   POST   /contacts                                  { email, unsubscribed, segments: [{ id }] }
//   PATCH  /contacts/{email}                          { unsubscribed }
//   GET    /contacts/{email}/segments                 { data: [{ id }], has_more }
//   POST   /contacts/{email}/segments/{segment_id}    add to a segment
//   DELETE /contacts/{email}/segments/{segment_id}    remove from a segment
//
// The API key is a parameter; nothing in this file reads the environment or logs a value.

import { z } from "zod";

/** Resend's API origin. */
const RESEND_API = "https://api.resend.com";

/** What the switch shows: hidden where release emails are not offered, else on or off. */
export type ReleaseEmailsState = { available: false } | { available: true; subscribed: boolean };

/** A contact, as far as the switch cares. */
export interface ReleaseContact {
	email: string;
	unsubscribed: boolean;
}

/** A call Resend refused. The message is Resend's, which carries no secret. */
export class ResendRequestError extends Error {
	/** Wraps Resend's answer to `what`. */
	constructor(
		what: string,
		readonly status: number,
		message: string,
	) {
		super(`Resend ${what} failed (${status}): ${message}`);
		this.name = "ResendRequestError";
	}
}

/** The contact calls the switch makes. Each throws {@link ResendRequestError} on a refusal. */
export interface ReleaseContactsClient {
	/** The contact with this address, or null when Resend has none. */
	getContact(email: string): Promise<ReleaseContact | null>;
	/** The ids of the segments the contact is in. */
	segmentIds(email: string): Promise<string[]>;
	/** Creates a subscribed contact inside `segmentId`. */
	createContact(email: string, segmentId: string): Promise<void>;
	/** Sets the contact's account-wide unsubscribed flag. */
	setUnsubscribed(email: string, unsubscribed: boolean): Promise<void>;
	/** Adds the contact to `segmentId`. */
	addToSegment(email: string, segmentId: string): Promise<void>;
	/** Removes the contact from `segmentId`. Not being in it is not an error. */
	removeFromSegment(email: string, segmentId: string): Promise<void>;
}

const contactAnswer = z.object({ email: z.string(), unsubscribed: z.boolean().optional() });
const segmentList = z.object({ data: z.array(z.object({ id: z.string() })), has_more: z.boolean().optional() });
const errorAnswer = z.object({ message: z.string() });

/** A client for Resend's contact API, authenticated with `apiKey`. `fetchImpl` is for tests. */
export function createReleaseContactsClient(
	apiKey: string,
	fetchImpl: typeof fetch = fetch,
): ReleaseContactsClient {
	/** One call. Answers the JSON body, or null for a 404 when `allow404` is set. */
	async function call(
		what: string,
		method: string,
		path: string,
		body?: object,
		allow404 = false,
	): Promise<unknown> {
		const res = await fetchImpl(`${RESEND_API}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
				"user-agent": "alethia-console",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const answer: unknown = await res.json().catch(() => null);
		if (res.status === 404 && allow404) return null;
		if (!res.ok) {
			const parsed = errorAnswer.safeParse(answer);
			throw new ResendRequestError(
				what,
				res.status,
				parsed.success ? parsed.data.message : res.statusText || "no message",
			);
		}
		return answer;
	}

	/** The path of a contact named by its address. */
	const contactPath = (email: string) => `/contacts/${encodeURIComponent(email)}`;
	/** The path of a contact's membership of a segment. */
	const membershipPath = (email: string, segmentId: string) =>
		`${contactPath(email)}/segments/${encodeURIComponent(segmentId)}`;

	return {
		async getContact(email) {
			const answer = await call("contact lookup", "GET", contactPath(email), undefined, true);
			if (answer === null) return null;
			const parsed = contactAnswer.parse(answer);
			return { email: parsed.email, unsubscribed: parsed.unsubscribed ?? false };
		},
		async segmentIds(email) {
			const answer = await call("segment list", "GET", `${contactPath(email)}/segments?limit=100`, undefined, true);
			if (answer === null) return [];
			return segmentList.parse(answer).data.map((s) => s.id);
		},
		async createContact(email, segmentId) {
			await call("contact create", "POST", "/contacts", {
				email,
				unsubscribed: false,
				segments: [{ id: segmentId }],
			});
		},
		async setUnsubscribed(email, unsubscribed) {
			await call("contact update", "PATCH", contactPath(email), { unsubscribed });
		},
		async addToSegment(email, segmentId) {
			await call("segment add", "POST", membershipPath(email, segmentId));
		},
		async removeFromSegment(email, segmentId) {
			await call("segment remove", "DELETE", membershipPath(email, segmentId), undefined, true);
		},
	};
}

/**
 * Whether `email` gets release emails: Resend knows the contact, it has not unsubscribed, and it is in
 * the release segment. Anything less reads as off, which is the opt-in default.
 */
export async function readReleaseSubscription(
	client: ReleaseContactsClient,
	segmentId: string,
	email: string,
): Promise<boolean> {
	const contact = await client.getContact(email);
	if (!contact || contact.unsubscribed) return false;
	return (await client.segmentIds(email)).includes(segmentId);
}

/**
 * Turns release emails on or off for `email`. ON creates the contact in the segment, or clears an
 * earlier unsubscribe and adds it to the segment: the person has just asked for these emails while
 * signed in. OFF removes it from the segment and leaves the rest of the contact alone.
 */
export async function writeReleaseSubscription(
	client: ReleaseContactsClient,
	segmentId: string,
	email: string,
	subscribed: boolean,
): Promise<void> {
	const contact = await client.getContact(email);
	if (!subscribed) {
		if (contact) await client.removeFromSegment(email, segmentId);
		return;
	}
	if (!contact) {
		await client.createContact(email, segmentId);
		return;
	}
	if (contact.unsubscribed) await client.setUnsubscribed(email, false);
	await client.addToSegment(email, segmentId);
}
