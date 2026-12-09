// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Badge } from "@repo/ui/badge";
import { ArrowUpRight } from "lucide-react";
import { SectionHeading } from "@repo/ui/section-heading";
import { useTranslations } from "next-intl";
import type { Messages } from "@/i18n/messages";

/** A topic column's title in `support.topics.groups`. */
type TopicGroup = keyof Messages["support"]["topics"]["groups"];

/** A doc link's label in `support.topics.links`. */
type TopicLink = keyof Messages["support"]["topics"]["links"];

/**
 * "Browse by topic" — a curated map into the documentation site, grouped by area. Every href
 * points at a real page under the docs app (served at `/docs/…`), so nothing here dead-links.
 */
const TOPICS: { id: TopicGroup; items: { id: TopicLink; href: string }[] }[] = [
	{
		id: "gettingStarted",
		items: [
			{ id: "docsHome", href: "/docs" },
			{ id: "installCli", href: "/docs/get-started/install-the-cli" },
			{ id: "dashboard", href: "/docs/guides/dashboard" },
			{ id: "domainModel", href: "/docs/concepts/domain-model" },
			{ id: "cliReference", href: "/docs/reference/cli" },
		],
	},
	{
		id: "clouds",
		items: [
			{ id: "connectAws", href: "/docs/guides/connectors/aws" },
			{ id: "connectGcp", href: "/docs/guides/connectors/gcp" },
			{ id: "connectAzure", href: "/docs/guides/connectors/azure" },
			{ id: "cloudAbstraction", href: "/docs/concepts/cloud-abstraction" },
			{ id: "gitProviders", href: "/docs/guides/connectors/git-providers" },
		],
	},
	{
		id: "gitops",
		items: [
			{ id: "argocd", href: "/docs/concepts/gitops-argocd" },
			{ id: "pipeline", href: "/docs/concepts/provisioning-pipeline" },
			{ id: "state", href: "/docs/concepts/terraform-state" },
			{ id: "jobQueue", href: "/docs/concepts/job-queue" },
			{ id: "warmPool", href: "/docs/concepts/runner/scaling" },
		],
	},
	{
		id: "clusters",
		items: [
			{ id: "k8sClusters", href: "/docs/guides/clusters" },
			{ id: "clusterDesign", href: "/docs/guides/design-project/cluster" },
			{ id: "networking", href: "/docs/guides/design-project/network" },
			{ id: "dns", href: "/docs/guides/design-project/dns" },
			{ id: "observability", href: "/docs/guides/design-project/observability" },
		],
	},
	{
		id: "security",
		items: [
			{ id: "roles", href: "/docs/concepts/access-control/roles-and-permissions" },
			{ id: "sso", href: "/docs/guides/access/sso" },
			{ id: "members", href: "/docs/guides/access/members-and-invitations" },
			{ id: "activity", href: "/docs/guides/access/activity-log" },
			{ id: "platformSecurity", href: "/docs/concepts/security" },
		],
	},
	{
		id: "cli",
		items: [
			{ id: "cliCommands", href: "/docs/reference/cli" },
			{ id: "cliAuth", href: "/docs/reference/cli/authentication" },
			{ id: "cliConfig", href: "/docs/reference/cli/configuration" },
			{ id: "cliIdentity", href: "/docs/reference/cli/identity" },
			{ id: "api", href: "/docs/reference/api" },
		],
	},
];

/** The knowledge-base section of the support hub: a bordered grid of topic → doc-link columns. */
export function SupportBrowseTopics() {
	const t = useTranslations("support.topics");
	return (
		<section className="py-4">
			<div className="mb-8 space-y-2">
				<Badge variant="outline" className="font-mono text-ui-2xs uppercase tracking-wider">
					{t("badge")}
				</Badge>
				<SectionHeading
					level={2}
					title={t("title")}
					description={t("description")}
				/>
			</div>

			<div className="grid grid-cols-1 border-t border-l sm:grid-cols-2 lg:grid-cols-3">
				{TOPICS.map((topic) => (
					<div key={topic.id} className="border-r border-b p-6">
						<SectionHeading level={3} title={t(`groups.${topic.id}`)} className="mb-4" />
						<div className="flex flex-col gap-2.5">
							{topic.items.map((item) => (
								// The documentation is its own site: it opens in a new tab, says so, and
								// leaves the console where it was (G-17). `relative` holds the absolutely
								// positioned sr-only note inside the link; without it the note escaped <main>'s
								// scroll box and made the whole document scroll (audit R3).
								<a
									key={item.href}
									href={item.href}
									target="_blank"
									rel="noopener noreferrer"
									className="relative inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
								>
									{t(`links.${item.id}`)}
									<ArrowUpRight aria-hidden className="size-3.5" />
									<span className="sr-only">{t("newTab")}</span>
								</a>
							))}
						</div>
					</div>
				))}
			</div>
		</section>
	);
}
