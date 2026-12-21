"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE WAITING ACCESS CHANGES (EDN-P1, #8737), above the approvals list: every identity-setting change
// an agent asked for that still waits for a person, oldest first, and the sheet a row opens
// (`?change=<id>`, access-change-sheet.tsx). Shown only to a viewer who may see them (the access
// settings' bar), and only while one waits: a viewer with nothing to decide sees the approvals list
// exactly as before.
//
// UNPAGED, AND BOUNDED ON THE SERVER: an org holds at most `ACCESS_CHANGE_PENDING_MAX` (25) waiting
// requests — the request path refuses the next one (lib/approvals/access-change/request.ts) — and the
// read is capped at the same number. A decided request leaves this list; its sheet stays reachable by
// its link.

import { formatRelative } from "@repo/format";
import { SectionHeading } from "@repo/ui/section-heading";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useApprovalWords } from "./approval-words";
import { useRef } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { ACCESS_CHANGE_PARAM } from "@/lib/approvals/access-change/vocabulary";
import { hrefWithParamPatch, selectionFromUrl, selectionPatch } from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import { AccessChangeSheet } from "./access-change-sheet";
import { RequesterMark } from "./approval-marks";
import { requesterName } from "./approval-vocabulary";

/** The waiting access changes and their decision sheet. Renders nothing while none waits. */
export function AccessChangePanel() {
	const t = useTranslations("approvals.access");
	const words = useApprovalWords();
	const formatLocale = useFormatLocale();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const pending = useQuery({ ...orpc.approvals.accessChanges.pending.queryOptions(), refetchOnWindowFocus: true });
	const openId = selectionFromUrl(searchParams, ACCESS_CHANGE_PARAM);
	const opener = useRef<HTMLElement | null>(null);

	/** Opens (or with null, closes) a request's sheet, leaving every other param alone. */
	const select = (id: string | null) => {
		router.replace(hrefWithParamPatch(pathname, searchParams.toString(), selectionPatch(id, ACCESS_CHANGE_PARAM)), {
			scroll: false,
		});
	};
	const rows = pending.data ?? [];

	return (
		<>
			{rows.length > 0 ? (
				<section aria-label={t("waitingTitle")} className="space-y-2" data-slot="access-changes">
					<SectionHeading
						title={t("waitingTitle")}
						description={t("waitingDescription")}
					/>
					<ul className="divide-y divide-border rounded-md border">
						{rows.map((row) => (
							<li key={row.id} data-list-item>
								<button
									type="button"
									className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted"
									aria-current={openId === row.id || undefined}
									onClick={(event) => {
										opener.current = event.currentTarget;
										select(row.id);
									}}
								>
									<RequesterMark approval={row} />
									<span className="min-w-0 flex-1">
										<span className="block truncate text-ui-md text-text-primary">
											{row.feature_label} · {row.summary}
										</span>
										<span className="block text-ui-sm text-text-secondary">
											{requesterName(row, words)} · {formatRelative(row.created_at, undefined, formatLocale)}
										</span>
									</span>
									<ChevronRight aria-hidden className="size-4 shrink-0 text-text-tertiary" />
								</button>
							</li>
						))}
					</ul>
				</section>
			) : null}
			<AccessChangeSheet changeId={openId} onClose={() => select(null)} returnFocus={opener} />
		</>
	);
}
