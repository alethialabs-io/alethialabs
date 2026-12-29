"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's words that depend on the interface language: the destination form's validation
// words (which `channel-form.ts` takes as plain strings so it stays React- and i18n-free), what an
// alert is about, and how its times read.

import { formatDate, formatDuration, formatMinutes, formatRecentDate } from "@repo/format";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useCallback, useMemo } from "react";
import { useTranslations } from "next-intl";
import { useDisplayZone } from "@/components/time/relative-time";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import type { AlertSubject } from "@/lib/queries/alerts-open";
import type { ChannelFormMessages } from "@/components/alerts/channel-form";

/** The channel form's validation messages in the interface language. */
export function useChannelFormMessages(): ChannelFormMessages {
	const t = useTranslations("alerts.validation");
	return useMemo(
		() => ({
			nameRequired: t("channelName"),
			recipientRequired: t("recipient"),
			routingKeyRequired: t("routingKey"),
			urlRequired: t("urlRequired"),
			urlInvalid: t("urlInvalid"),
			sourceRequired: t("sourceRequired"),
			sourceInvalid: t("sourceInvalid"),
			tokenRequired: t("tokenRequired"),
		}),
		[t],
	);
}


/** The `alerts.open.resolvedReason` key that says why an alert resolved; a reason it does not know reads as on its own. */
export function resolvedReasonKey(reason: string | null): "auto" | "person" | "rule" | "expired" {
	if (reason === "person" || reason === "expired") return reason;
	return reason === "rule_changed" ? "rule" : "auto";
}

/** The first eight characters of an id: how a job reads in a sentence ("Job 7f3c1e2a"). */
export function shortId(id: string): string {
	return id.slice(0, 8);
}

/**
 * What an alert is about, in the interface language, beside its signal's name: "Job 7f3c1e2a",
 * "3 resources changed", a runner's name. Null when the alert names nothing more than its signal.
 */
export function useAlertSubjectText(): (subject: AlertSubject | null) => string | null {
	const t = useTranslations("alerts.detail.subject");
	return useCallback(
		(subject: AlertSubject | null) => {
			if (!subject) return null;
			switch (subject.kind) {
				case "job":
					return t("job", { id: shortId(subject.id) });
				case "resources":
					return t("resources", { n: subject.n });
				case "apps":
					return t("apps");
				case "runner":
					return subject.name;
			}
		},
		[t],
	);
}

/**
 * How long ago `at` was, short and mono-friendly ("24 min", "1h 38m", "2d 3h"; alerts final design:
 * the row's right-hand age). Read against the browser's clock only after hydration, so the server
 * render and the first client render agree; until then it is empty.
 */
export function useAlertAge(): (at: string | null) => string {
	const hydrated = useHydrated();
	const locale = useFormatLocale();
	return useCallback(
		(at: string | null) => {
			if (!hydrated || !at) return "";
			const ms = Date.now() - new Date(at).getTime();
			if (!Number.isFinite(ms)) return "";
			return ms < 24 * 60 * 60 * 1000 ? formatMinutes(ms / 60000, locale) : formatDuration(ms, locale);
		},
		[hydrated, locale],
	);
}

/**
 * A timeline instant, as short as the day allows (alerts final design: "07:58"): the clock alone for
 * today, otherwise the day and the clock with the year only when it is not this one ("21 Dec, 07:55").
 * Today is read against the browser's clock only after hydration, so the server render and the
 * first client render agree.
 */
export function useTimelineWhen(): (at: string | null) => string {
	const hydrated = useHydrated();
	const zone = useDisplayZone();
	const locale = useFormatLocale();
	return useCallback(
		(at: string | null) => {
			if (!at) return "";
			const d = new Date(at);
			const today = hydrated && d.toDateString() === new Date().toDateString();
			return today ? formatDate(d, "clock", zone, locale) : formatRecentDate(d, "datetime", undefined, zone, locale);
		},
		[hydrated, zone, locale],
	);
}

/**
 * What an alert's own title adds beside its name and its where line: the title without its
 * "<signal>: " lead ("Destination failing: Platform on-call webhook" → "Platform on-call webhook"),
 * or nothing when what remains is the name again or the project / environment the row already
 * prints (fidelity re-audit: "Approval waiting: payments-api / production" said the where twice).
 */
export function titleDetail(title: string, name: string, where: string | null): string | null {
	const colon = title.indexOf(": ");
	const rest = (colon > 0 ? title.slice(colon + 2) : title).trim();
	if (rest === "" || rest === name || rest === where) return null;
	return rest;
}
