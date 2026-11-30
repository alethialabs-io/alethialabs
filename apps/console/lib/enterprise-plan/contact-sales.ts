// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The contact-sales form's schema (#8079), in a module with no database behind it, so the console's
// Talk to sales sheet (components/enterprise/talk-to-sales-sheet.tsx) validates with the SAME schema
// the server action parses with (./leads.ts re-exports it). One schema: the sheet cannot accept what the
// server refuses, or the reverse.

import { z } from "zod";
import {
	ENTERPRISE_COMPANY_SIZES,
	ENTERPRISE_NEED_MAX,
	type EnterpriseCompanySize,
} from "@/lib/db/schema/enterprise";

/** Whether `value` holds a C0 control character or DEL (a line break among them). */
export function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** A one-line text answer: trimmed, non-empty, at most 200 characters. */
export const line = (label: string) =>
	z
		.string()
		.trim()
		.min(1, `${label} is required.`)
		.max(200, `${label} is at most 200 characters.`)
		// No control characters: the value is shown in staff's table and in an email's subject line.
		.refine((v) => !hasControlCharacter(v), `${label} has a character that cannot be used.`);

/** What the contact-sales form sends. The reply address is not part of it: it is the account's. */
export const contactSalesInput = z.object({
	name: line("Name"),
	company: line("Company"),
	companySize: z.enum(ENTERPRISE_COMPANY_SIZES, { error: "Choose your company size." }),
	need: z
		.string()
		.trim()
		.min(1, "Tell us what you need.")
		.max(ENTERPRISE_NEED_MAX, `At most ${ENTERPRISE_NEED_MAX} characters.`),
});

/** The form's company-size bands as a person reads them, smallest first. */
export const COMPANY_SIZE_LABEL: Record<EnterpriseCompanySize, string> = {
	"1_10": "1–10 people",
	"11_50": "11–50 people",
	"51_200": "51–200 people",
	"201_1000": "201–1,000 people",
	over_1000: "Over 1,000 people",
};

export { ENTERPRISE_COMPANY_SIZES, ENTERPRISE_NEED_MAX };
