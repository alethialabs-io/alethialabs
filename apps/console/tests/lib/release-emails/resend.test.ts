// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Resend calls behind the account dialog's "Release emails" switch (lib/release-emails/resend.ts).
// What must hold: the switch reads ON only for a contact that exists, has not unsubscribed, and is in
// the release segment; turning it on creates the contact or brings back one who unsubscribed; turning
// it off removes the contact from the segment and nothing else; and the calls address the contact by
// its encoded email with the key only in the Authorization header.

import { describe, expect, it, vi } from "vitest";
import {
	createReleaseContactsClient,
	readReleaseSubscription,
	type ReleaseContact,
	type ReleaseContactsClient,
	ResendRequestError,
	writeReleaseSubscription,
} from "@/lib/release-emails/resend";

const SEGMENT = "seg_releases";
const ADA = "ada@acme.test";

/** A client whose contact is `contact` in `segments`; every method is a spy. */
function fakeClient(contact: ReleaseContact | null, segments: string[] = []): ReleaseContactsClient {
	return {
		getContact: vi.fn(async () => contact),
		segmentIds: vi.fn(async () => segments),
		createContact: vi.fn(async () => undefined),
		setUnsubscribed: vi.fn(async () => undefined),
		addToSegment: vi.fn(async () => undefined),
		removeFromSegment: vi.fn(async () => undefined),
	};
}

describe("readReleaseSubscription", () => {
	it("is off for an address Resend does not know", async () => {
		expect(await readReleaseSubscription(fakeClient(null), SEGMENT, ADA)).toBe(false);
	});

	it("is off for a contact that unsubscribed, even while still in the segment", async () => {
		expect(await readReleaseSubscription(fakeClient({ email: ADA, unsubscribed: true }, [SEGMENT]), SEGMENT, ADA)).toBe(false);
	});

	it("is off for a subscribed contact outside the release segment", async () => {
		expect(await readReleaseSubscription(fakeClient({ email: ADA, unsubscribed: false }, ["seg_other"]), SEGMENT, ADA)).toBe(false);
	});

	it("is on for a subscribed contact in the release segment", async () => {
		expect(await readReleaseSubscription(fakeClient({ email: ADA, unsubscribed: false }, [SEGMENT]), SEGMENT, ADA)).toBe(true);
	});
});

describe("writeReleaseSubscription", () => {
	it("creates a new address as a subscribed contact in the segment", async () => {
		const client = fakeClient(null);
		await writeReleaseSubscription(client, SEGMENT, ADA, true);
		expect(client.createContact).toHaveBeenCalledWith(ADA, SEGMENT);
		expect(client.addToSegment).not.toHaveBeenCalled();
	});

	it("brings back a contact that unsubscribed, and adds it to the segment", async () => {
		const client = fakeClient({ email: ADA, unsubscribed: true });
		await writeReleaseSubscription(client, SEGMENT, ADA, true);
		expect(client.setUnsubscribed).toHaveBeenCalledWith(ADA, false);
		expect(client.addToSegment).toHaveBeenCalledWith(ADA, SEGMENT);
	});

	it("turning off removes the contact from the segment and touches nothing else", async () => {
		const client = fakeClient({ email: ADA, unsubscribed: false }, [SEGMENT]);
		await writeReleaseSubscription(client, SEGMENT, ADA, false);
		expect(client.removeFromSegment).toHaveBeenCalledWith(ADA, SEGMENT);
		expect(client.setUnsubscribed).not.toHaveBeenCalled();
		expect(client.createContact).not.toHaveBeenCalled();
	});

	it("turning off an address Resend does not know does nothing", async () => {
		const client = fakeClient(null);
		await writeReleaseSubscription(client, SEGMENT, ADA, false);
		expect(client.removeFromSegment).not.toHaveBeenCalled();
	});
});

describe("createReleaseContactsClient", () => {
	/** A fetch stub answering each call with the next of `answers`. */
	function answering(...answers: { status: number; body: unknown }[]) {
		let i = 0;
		return vi.fn<typeof fetch>(async () => {
			const a = answers[i++] ?? { status: 500, body: { message: "no more answers" } };
			return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
		});
	}

	it("addresses a contact by its encoded email and sends the key only in the header", async () => {
		const fetchStub = answering({ status: 200, body: { object: "contact", id: "c_1" } });
		await createReleaseContactsClient("re_test", fetchStub).addToSegment("ada+x@acme.test", SEGMENT);
		const [url, init] = fetchStub.mock.calls[0] ?? [];
		expect(String(url)).toBe("https://api.resend.com/contacts/ada%2Bx%40acme.test/segments/seg_releases");
		expect(init?.method).toBe("POST");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer re_test");
		expect(String(url)).not.toContain("re_test");
	});

	it("reads a missing contact as null and a missing segment list as empty", async () => {
		const client = createReleaseContactsClient(
			"re_test",
			answering({ status: 404, body: { message: "Contact not found" } }, { status: 404, body: { message: "Contact not found" } }),
		);
		expect(await client.getContact(ADA)).toBeNull();
		expect(await client.segmentIds(ADA)).toEqual([]);
	});

	it("reads a contact's unsubscribed flag and its segments", async () => {
		const client = createReleaseContactsClient(
			"re_test",
			answering(
				{ status: 200, body: { object: "contact", id: "c_1", email: ADA, unsubscribed: true } },
				{ status: 200, body: { object: "list", has_more: false, data: [{ id: SEGMENT, name: "Releases" }] } },
			),
		);
		expect(await client.getContact(ADA)).toEqual({ email: ADA, unsubscribed: true });
		expect(await client.segmentIds(ADA)).toEqual([SEGMENT]);
	});

	it("throws Resend's refusal with its status", async () => {
		const client = createReleaseContactsClient("re_test", answering({ status: 401, body: { message: "API key is invalid" } }));
		await expect(client.getContact(ADA)).rejects.toBeInstanceOf(ResendRequestError);
	});

	it("creates a contact subscribed, inside the segment", async () => {
		const fetchStub = answering({ status: 201, body: { object: "contact", id: "c_1" } });
		await createReleaseContactsClient("re_test", fetchStub).createContact(ADA, SEGMENT);
		expect(JSON.parse(String(fetchStub.mock.calls[0]?.[1]?.body))).toEqual({
			email: ADA,
			unsubscribed: false,
			segments: [{ id: SEGMENT }],
		});
	});
});
