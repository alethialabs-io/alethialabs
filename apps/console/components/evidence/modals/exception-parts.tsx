"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The pieces the exception steps share, drawn as the approved mockup draws them: a callout (a status
// dot, one line in primary ink, one line of detail) for what the step is about, a field label in
// sentence case, the Owner line, and the "Ends after" segmented choice of 24 hours / 3 days / 7 days.

import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useViewer } from "@/components/providers/viewer-provider";

/** A callout: what the step is about, before the fields. */
export function Callout({ tier, title, children }: { tier: StatusTier; title: ReactNode; children?: ReactNode }) {
	return (
		<div className="flex gap-3 rounded-md border border-border bg-surface-sunken px-3.5 py-3">
			<StatusBadge status={tier} tier={tier} showLabel={false} className="mt-1.5 shrink-0" aria-hidden />
			<div className="min-w-0">
				<p className="text-ui-md font-medium text-text-primary">{title}</p>
				{children ? <p className="mt-0.5 text-ui-sm leading-relaxed text-text-secondary">{children}</p> : null}
			</div>
		</div>
	);
}

/** A field's label in sentence case (the mockup's `.field > .lab`). */
export const FIELD_LABEL = "text-ui-sm font-medium text-text-primary";

/** The Owner line: who the exception is recorded as — the signed-in person. */
export function OwnerField() {
	const t = useTranslations("evidence.exceptionWindow");
	const { viewer } = useViewer();
	return (
		<div className="space-y-1.5">
			<p className={FIELD_LABEL}>{t("owner")}</p>
			<p className="text-ui-md text-text-primary">{viewer?.name ? t("ownerYou", { name: viewer.name }) : t("ownerYouUnnamed")}</p>
		</div>
	);
}

/** A sentence's first letter in upper case: a finding the runner wrote mid-sentence, opening a line. */
export function sentenceCase(text: string, locale: string): string {
	return text ? text.charAt(0).toLocaleUpperCase(locale) + text.slice(1) : text;
}
