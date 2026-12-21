// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A session length in English words, kept apart from `policy-copy.ts` on purpose. That module reads
// the message catalogues (`@/i18n/messages`, every namespace in both languages), and the step-up
// screens, which are English and sit on a tight first-load budget (R10), need only this sentence
// part. Importing it from here keeps the catalogues out of their bundle.

import { formatMinutes } from "@repo/format";

/**
 * A number of minutes in English words, as the presets say them: "45 minutes", "1 hour", "24 hours",
 * "7 days"; anything else in the shared format ("1h 30m"). Days only past one day, so 1440 reads
 * "24 hours".
 */
export function minutesInEnglishWords(minutes: number): string {
	if (minutes > 1440 && minutes % 1440 === 0) {
		const days = minutes / 1440;
		return `${days} day${days === 1 ? "" : "s"}`;
	}
	if (minutes > 0 && minutes % 60 === 0) {
		const hours = minutes / 60;
		return `${hours} hour${hours === 1 ? "" : "s"}`;
	}
	if (minutes > 0 && minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	return formatMinutes(minutes);
}
