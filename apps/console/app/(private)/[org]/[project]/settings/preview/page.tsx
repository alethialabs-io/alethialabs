// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { PreviewSettingsPage } from "@/components/settings/preview/preview-settings";
import { previewsOffered } from "@/components/settings/preview/previews-offered";
import { getGitlabBaseUrl } from "@/lib/config/auth";
import { computePlatformConfigured } from "@/lib/connectors/cloud-connect-setup";
import { gitProviderAvailability } from "@/lib/connectors/git-providers";
import { getQueryClient } from "@/lib/query/client";
import { serverOrpc } from "@/lib/rpc/server";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

export async function generateMetadata() {
	const t = await getTranslations("projects.metadata");
	return pageMetadata({ title: t("previewTitle"), description: t("previewDescription") });
}

/**
 * `/{org}/{project}/settings/preview` — PR-preview generator settings (#6128).
 *
 * Prefetches the two keys the page reads in-process and hydrates them, so the first paint is the
 * filled form. The two keys are `settings.preview` for this slug (the config, the project's Fabrics,
 * its git credentials, and whether the viewer may save) and `projects.linkedGitProviders` (the viewer's linked git accounts,
 * which decide whether the Source row is the repository picker or the "No Git accounts linked"
 * panel, #6335). A slug that names no project in this org is this segment's 404. A project the
 * caller may not see is not dehydrated, and the client renders the refusal. The git-provider
 * availability and the GitLab base URL are this deployment's configuration, not data, so they stay
 * props.
 *
 * Hidden — a 404, and absent from the Settings nav — while `previewsOffered()` is false: no deploy
 * renders a preview yet, so a saved policy here would do nothing.
 */
export default async function ProjectPreviewSettingsPage({
	params,
}: {
	params: Promise<{ project: string }>;
}) {
	if (!previewsOffered()) notFound();
	const { project } = await params;
	const queryClient = getQueryClient();
	const options = serverOrpc().settings.preview.queryOptions({ input: { project } });
	await Promise.all([
		queryClient.prefetchQuery(options),
		queryClient.prefetchQuery(serverOrpc().projects.linkedGitProviders.queryOptions()),
	]);
	if (queryClient.getQueryData(options.queryKey) === null) notFound();

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<PreviewSettingsPage
				project={project}
				gitlabBaseUrl={getGitlabBaseUrl()}
				providerAvailability={gitProviderAvailability(computePlatformConfigured())}
			/>
		</HydrationBoundary>
	);
}
