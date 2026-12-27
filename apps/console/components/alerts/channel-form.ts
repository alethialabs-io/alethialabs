// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ONE form shape of an alert channel, shared by the destination dialog's add and edit forms
// (destination-dialogs.tsx). Both are react-hook-form over the same fields and the same
// destination rules, said inline under the field they are about. The two differ in exactly one
// rule, stated here rather than in the dialog: creating a channel needs a destination, and
// editing one does not, because a blank credential on an edit keeps the stored one.

import type { Path } from "react-hook-form";
import { z } from "zod";
import type { ChannelDTO } from "@/app/server/actions/alerts";
import { CHANNEL_TYPE_META } from "@/components/alerts/channel-meta";
import { isCreatableChannelType } from "@/lib/alerts/destination-types";
import { parseIncidentIoSource } from "@/lib/alerts/incident-io-source";
import { alertChannelType } from "@/lib/db/schema/enums";
import type { ChannelInput } from "@/lib/validations/alerts";

/** The channel form's validation messages, in the interface language (`useChannelFormMessages`). */
export interface ChannelFormMessages {
	nameRequired: string;
	recipientRequired: string;
	routingKeyRequired: string;
	urlRequired: string;
	urlInvalid: string;
	sourceRequired: string;
	sourceInvalid: string;
	tokenRequired: string;
}

/** The fields of an alert channel form, before the destination rules. */
function channelFields(m: ChannelFormMessages) {
	return z.object({
		type: z.enum(alertChannelType.enumValues),
		name: z.string().trim().min(1, m.nameRequired).max(120),
		recipients: z.array(z.string().email()),
		url: z.string(),
		routingKey: z.string(),
		/** incident.io: the alert source's secret token. */
		token: z.string(),
		format: z.enum(["standard", "alertmanager"]),
	});
}

/** The values of an alert channel form. */
export type ChannelFormValues = z.infer<ReturnType<typeof channelFields>>;

/**
 * The destination rules. With `required`, every transport needs its destination (a recipient, a
 * routing key, an alert source and its token, or a URL); without it, a blank credential means "keep the stored one". A URL that is
 * given must parse either way, and an email channel always needs at least one recipient — the
 * recipients are not a secret, so an edit replaces them rather than keeping them.
 */
function destinationRules(required: boolean, m: ChannelFormMessages) {
	return (v: ChannelFormValues, ctx: z.RefinementCtx) => {
		const cred = CHANNEL_TYPE_META[v.type].credential;
		if (cred === "email") {
			if (v.recipients.length === 0)
				ctx.addIssue({
					code: "custom",
					path: ["recipients"],
					message: m.recipientRequired,
				});
			return;
		}
		if (cred === "routingKey") {
			if (required && !v.routingKey.trim())
				ctx.addIssue({
					code: "custom",
					path: ["routingKey"],
					message: m.routingKeyRequired,
				});
			return;
		}
		if (cred === "alertSource") {
			const source = v.url.trim() ? parseIncidentIoSource(v.url) : null;
			if (!v.url.trim()) {
				if (required) ctx.addIssue({ code: "custom", path: ["url"], message: m.sourceRequired });
			} else if (!source) {
				ctx.addIssue({ code: "custom", path: ["url"], message: m.sourceInvalid });
			}
			// A token inside a pasted URL (`?token=`) counts; on an edit, blank keeps the stored one.
			if (required && !v.token.trim() && !source?.token)
				ctx.addIssue({ code: "custom", path: ["token"], message: m.tokenRequired });
			return;
		}
		if (!v.url.trim()) {
			if (required)
				ctx.addIssue({
					code: "custom",
					path: ["url"],
					message: m.urlRequired,
				});
			return;
		}
		try {
			new URL(v.url.trim());
		} catch {
			ctx.addIssue({ code: "custom", path: ["url"], message: m.urlInvalid });
		}
	};
}

/** Validation for adding a channel: the destination is required. */
export function channelCreateSchema(m: ChannelFormMessages) {
	return channelFields(m).superRefine(destinationRules(true, m));
}

/** Validation for editing a channel: a blank credential keeps the stored one. */
export function channelEditSchema(m: ChannelFormMessages) {
	return channelFields(m).superRefine(destinationRules(false, m));
}

/** The add sheet's starting values. */
export const NEW_CHANNEL_FORM: ChannelFormValues = {
	type: "email",
	name: CHANNEL_TYPE_META.email.name,
	recipients: [],
	url: "",
	routingKey: "",
	token: "",
	format: "standard",
};

/** The form field a server validation path is about (`secret.url` → `url`), or null. */
export function channelFieldOf(path: string): Path<ChannelFormValues> | null {
	const [head, sub] = path.split(".");
	if (head === "name" || head === "recipients") return head;
	if (head === "secret" && (sub === "url" || sub === "routingKey" || sub === "token"))
		return sub;
	return null;
}

/**
 * The edit form's values for a saved channel. The credential fields start blank: the stored
 * secret never leaves the server, and blank means "keep it".
 */
export function channelFormFrom(c: ChannelDTO): ChannelFormValues {
	return {
		type: c.type,
		name: c.name,
		recipients: c.recipients,
		url: "",
		routingKey: "",
		token: "",
		format: c.format ?? "standard",
	};
}

/**
 * The server action's channel input for validated form values. A webhook's signing secret is not an
 * input: Alethia generates it. A retired type is never submitted — its editor is read-only — so one
 * here is a programming error.
 */
export function toChannelInput(values: ChannelFormValues, enabled: boolean): ChannelInput {
	const type = values.type;
	if (!isCreatableChannelType(type)) throw new Error(`a ${type} destination can no longer be saved`);
	const cred = CHANNEL_TYPE_META[type].credential;
	return {
		type,
		name: values.name.trim(),
		enabled,
		recipients: cred === "email" ? values.recipients : undefined,
		secret:
			cred === "url"
				? { url: values.url.trim() || undefined }
				: cred === "routingKey"
					? { routingKey: values.routingKey.trim() || undefined }
					: cred === "alertSource"
						? alertSourceSecret(values)
						: undefined,
		...(type === "webhook" ? { format: values.format } : {}),
	};
}

/**
 * An incident.io form's secret: the source as the URL the server stores (a bare config ID becomes
 * its URL) and the token, each left out when blank so an edit keeps what is stored.
 */
function alertSourceSecret(values: ChannelFormValues): { url?: string; token?: string } {
	const source = values.url.trim() ? parseIncidentIoSource(values.url) : null;
	const token = values.token.trim();
	return {
		...(source ? { url: source.token ? `${source.url}?token=${encodeURIComponent(source.token)}` : source.url } : {}),
		...(token ? { token } : {}),
	};
}
