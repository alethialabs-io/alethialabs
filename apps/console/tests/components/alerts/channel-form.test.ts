// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	channelCreateSchema,
	channelEditSchema,
	channelFieldOf,
	type ChannelFormMessages,
	NEW_CHANNEL_FORM,
	toChannelInput,
} from "@/components/alerts/channel-form";

const M: ChannelFormMessages = {
	nameRequired: "name",
	recipientRequired: "recipient",
	routingKeyRequired: "routingKey",
	urlRequired: "url",
	urlInvalid: "urlInvalid",
	sourceRequired: "source",
	sourceInvalid: "sourceInvalid",
	tokenRequired: "token",
};

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const URL_OF = `https://api.incident.io/v2/alert_events/http/${ID}`;
const draft = (over: Partial<typeof NEW_CHANNEL_FORM>) => ({ ...NEW_CHANNEL_FORM, type: "incident_io" as const, name: "incident.io", ...over });

/** The messages a parse reports, by field. */
function issues(schema: ReturnType<typeof channelCreateSchema>, value: unknown): Record<string, string> {
	const r = schema.safeParse(value);
	return r.success ? {} : Object.fromEntries(r.error.issues.map((i) => [String(i.path[0]), i.message]));
}

describe("the incident.io destination form", () => {
	it("a new one needs the alert source and its token, each said under its own field", () => {
		expect(issues(channelCreateSchema(M), draft({}))).toEqual({ url: "source", token: "token" });
		expect(issues(channelCreateSchema(M), draft({ url: "https://example.com/hook", token: "t" }))).toEqual({ url: "sourceInvalid" });
		expect(issues(channelCreateSchema(M), draft({ url: URL_OF, token: "t" }))).toEqual({});
		expect(issues(channelCreateSchema(M), draft({ url: ID, token: "t" }))).toEqual({});
	});

	it("a token pasted inside the URL counts", () => {
		expect(issues(channelCreateSchema(M), draft({ url: `${URL_OF}?token=t` }))).toEqual({});
	});

	it("on an edit, blank fields keep what is stored", () => {
		expect(issues(channelEditSchema(M), draft({}))).toEqual({});
		expect(toChannelInput(draft({}), true).secret).toEqual({});
	});

	it("sends the source as its URL and the token apart; a config ID becomes the URL", () => {
		expect(toChannelInput(draft({ url: ID, token: " t " }), true).secret).toEqual({ url: URL_OF, token: "t" });
		expect(toChannelInput(draft({ url: `${URL_OF}?token=a b` }), true).secret).toEqual({ url: `${URL_OF}?token=a%20b` });
	});

	it("a server refusal about the token lands on the token field", () => {
		expect(channelFieldOf("secret.token")).toBe("token");
		expect(channelFieldOf("secret.url")).toBe("url");
	});
});
