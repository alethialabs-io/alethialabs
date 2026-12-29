// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { LucideIcon } from "lucide-react";
import { ClipboardCheck, Flag, Inbox, Sparkles } from "lucide-react";
import { SupportBrowseTopics } from "@/components/support/support-topics";
import { SupportCard } from "@/components/support/support-card";
import { SupportWhatsNew } from "@/components/support/support-whats-new";
import { globalHref } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { getTranslations } from "next-intl/server";

/** The page's tab title and description, in the viewer's language. */
export async function generateMetadata() {
	const t = await getTranslations("support.metadata");
	return pageMetadata({ title: t("hubTitle"), description: t("hubDescription") });
}

/**
 * The four ways into support, in the order a person needs them: the cases they already have,
 * a new one, the assistant, and the abuse channel. Every one of them is a surface that exists
 * — there is no fifth card standing in for something unbuilt. `copy` names the card's title and
 * description in the `support.hub` catalogue (`<copy>Title`, `<copy>Description`).
 */
const ENTRY_POINTS: {
	icon: LucideIcon;
	copy: "myCases" | "submit" | "ask" | "abuse";
	/** Appended to the support base path for this org. */
	segment: string;
}[] = [
	{ icon: Inbox, copy: "myCases", segment: "my-cases" },
	{ icon: ClipboardCheck, copy: "submit", segment: "submit" },
	{ icon: Sparkles, copy: "ask", segment: "ask" },
	{ icon: Flag, copy: "abuse", segment: "abuse" },
];

/**
 * The support landing hub. It opens with the question — "What can we help you with?" — over the
 * four entry-point cards, then the "See what's new" band and the knowledge-base topic grid. The
 * width is the shell's ({@link SupportShell}, 1200px) and the page adds none of its own.
 */
export default async function SupportPage({
	params,
}: {
	params: Promise<{ org: string }>;
}) {
	const { org } = await params;
	const base = globalHref(org, "support");
	const t = await getTranslations("support.hub");

	return (
		<div className="pb-4">
			<div className="pt-12 pb-14">
				{/* Not a page title: the breadcrumb above already says "Support". This asks the
				    reader something instead of repeating it — a recorded decision in
				    apps/console/shared-surface-allowlist.yaml. */}
				<h1 className="mb-10 text-center text-3xl font-semibold tracking-display">
					{t("question")}
				</h1>

				<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
					{ENTRY_POINTS.map((entry) => (
						<SupportCard
							key={entry.segment}
							icon={entry.icon}
							title={t(`${entry.copy}Title`)}
							description={t(`${entry.copy}Description`)}
							href={`${base}/${entry.segment}`}
						/>
					))}
				</div>
			</div>

			<SupportWhatsNew />
			<SupportBrowseTopics />
		</div>
	);
}
