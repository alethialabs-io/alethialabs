// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Validation for the in-app feedback widget (hosted-only). Feedback is emailed to
// Alethia Labs, never stored — so this is a plain zod input contract, shared by the
// feedback dialog (client) and the submitFeedback server action (re-validates).

import { z } from "zod";

/** The feedback categories offered in the dialog's topic select. */
export const FEEDBACK_TOPICS = ["bug", "idea", "question", "other"] as const;

/** Human labels for each topic, used by the dialog's select + the email subject. */
export const FEEDBACK_TOPIC_LABELS: Record<
	(typeof FEEDBACK_TOPICS)[number],
	string
> = {
	bug: "Bug",
	idea: "Idea",
	question: "Question",
	other: "Other",
};

/** A single feedback submission: a topic, a 1–5 satisfaction rating, and a message. */
export const feedbackSchema = z.object({
	topic: z.enum(FEEDBACK_TOPICS),
	rating: z.number().int().min(1).max(5),
	message: z.string().min(1, "Tell us a little more").max(2000),
});

export type FeedbackInput = z.infer<typeof feedbackSchema>;
export type FeedbackTopic = (typeof FEEDBACK_TOPICS)[number];

/**
 * The clouds the Connectors page's "Request a cloud" offers by name (redesign 2026-12-26). They are
 * the ones people ask for that Alethia does not connect yet; anything else goes in `note`.
 */
export const REQUESTABLE_CLOUDS = ["ovhcloud", "civo", "digitalocean", "scaleway"] as const;

/** Each requestable cloud's name, used by the dialog and the email. */
export const REQUESTABLE_CLOUD_NAMES: Record<(typeof REQUESTABLE_CLOUDS)[number], string> = {
	ovhcloud: "OVHcloud",
	civo: "Civo",
	digitalocean: "DigitalOcean",
	scaleway: "Scaleway",
};

/** A request for a cloud Alethia does not connect yet: a named cloud, or a note saying which. */
export const cloudRequestSchema = z
	.object({
		cloud: z.enum(REQUESTABLE_CLOUDS).nullable(),
		note: z.string().trim().max(500),
	})
	.refine((value) => value.cloud !== null || value.note.length > 0, {
		message: "Pick a cloud, or say which one you need",
		path: ["note"],
	});

export type CloudRequestInput = z.infer<typeof cloudRequestSchema>;
export type RequestableCloud = (typeof REQUESTABLE_CLOUDS)[number];
