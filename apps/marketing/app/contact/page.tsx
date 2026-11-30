// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { redirect } from "next/navigation";
import { CONTACT_METADATA, ContactPage } from "@/components/contact/contact-page";
import { parseContactTopic } from "@/lib/validations/contact.schema";

export const metadata = CONTACT_METADATA;

/**
 * The general contact page. `?topic=demo|services|other` presets the topic field;
 * anything else opens on a product demo. `?topic=enterprise`, which older links
 * carry, goes to the contact-sales form, the one Enterprise form (#8257).
 */
export default async function ContactRoute({
	searchParams,
}: {
	searchParams: Promise<{ topic?: string | string[] }>;
}) {
	const { topic } = await searchParams;
	if ((Array.isArray(topic) ? topic[0] : topic) === "enterprise") redirect("/contact/sales");
	return <ContactPage topic={parseContactTopic(topic)} />;
}
