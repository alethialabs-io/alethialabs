"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO LINKING A TEAM WOULD MOVE (#8651 Q11): the link-team preview's two lists, "Put on the team"
// then "Taken off the team", in the console's words (the CLI prints the same). Shared by the Link a
// team dialog and the approval sheet of an agent's `link_team` request (Q12), so an approver sees
// exactly what the person linking it by hand would have seen.
//
// A long list shows its first PREVIEW_LIST_SHOWN people and "and N more", expandable in place. A
// person new to a list since the last preview (a stale confirm re-previewed) carries a "New" mark.

import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { PreviewPerson } from "@/lib/rpc/procedures/sso-group-mapping";
import { PREVIEW_LIST_SHOWN } from "./group-mapping-copy";

/** The props of {@link LinkPreviewLists}. */
export interface LinkPreviewListsProps {
	wouldAdd: readonly PreviewPerson[];
	wouldRemove: readonly PreviewPerson[];
	/** The people the previous preview named, to mark who is new; omit on a first preview. */
	previousRemovals?: ReadonlySet<string>;
	/** Shown under the removals: what being taken off costs, and how to avoid it. */
	removalNote?: string;
}

/** The two lists of a link-team preview. */
export function LinkPreviewLists({ wouldAdd, wouldRemove, previousRemovals, removalNote }: LinkPreviewListsProps) {
	const t = useTranslations("access.groupMapping.lists");
	return (
		<div className="space-y-3" data-slot="link-preview-lists">
			<PeopleList
				title={t("putOn", { count: wouldAdd.length })}
				hint={t("putOnHint")}
				people={wouldAdd}
			/>
			{wouldRemove.length > 0 ? (
				<div className="rounded-md border border-border p-3" data-slot="link-preview-removals">
					<PeopleList
						title={t("takenOff", { count: wouldRemove.length })}
						hint={t("takenOffHint")}
						people={wouldRemove}
						previous={previousRemovals}
					/>
					{removalNote ? <p className="mt-2 text-ui-sm text-text-secondary">{removalNote}</p> : null}
				</div>
			) : null}
		</div>
	);
}

/** One list: a heading, a hint, and the people, collapsed past PREVIEW_LIST_SHOWN. */
function PeopleList({
	title,
	hint,
	people,
	previous,
}: {
	title: string;
	hint: string;
	people: readonly PreviewPerson[];
	previous?: ReadonlySet<string>;
}) {
	const t = useTranslations("access.groupMapping.lists");
	const [expanded, setExpanded] = useState(false);
	const shown = expanded ? people : people.slice(0, PREVIEW_LIST_SHOWN);
	const hidden = people.length - shown.length;
	return (
		<section aria-label={title} className="space-y-1.5">
			<SectionHeading level={4} title={title} description={hint} />
			{people.length === 0 ? (
				<p className="text-ui-sm text-text-secondary">{t("nobody")}</p>
			) : (
				<ul className="divide-y divide-border rounded-md border border-border">
					{shown.map((p) => (
						<li key={p.userId} className="flex items-center justify-between gap-3 px-3 py-1.5 text-ui-sm">
							<span className="min-w-0 truncate text-text-primary">
								{p.name ?? p.email}
								{previous && !previous.has(p.userId) ? (
									<span className="ml-2 font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">{t("new")}</span>
								) : null}
							</span>
							<span className="shrink-0 truncate font-mono text-ui-xs text-text-secondary">{p.email}</span>
						</li>
					))}
				</ul>
			)}
			{hidden > 0 ? (
				<Button type="button" size="sm" variant="ghost" onClick={() => setExpanded(true)}>
					{t("showAll", { count: hidden })}
				</Button>
			) : null}
		</section>
	);
}
