// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { Suspense } from "react";
import { getCollaborationAccess } from "@/app/server/actions/billing";
import { CreateProjectForm } from "@/components/create-project/create-project-form";
import { CreateProjectScreen } from "@/components/create-project/create-project-screen";
import { CreateProjectFormSkeleton } from "@/components/create-project/create-project-skeletons";
import { type CreateSource, isCreateSource } from "@/components/create-project/create-project.wizard";
import { isScanJobId } from "@/components/create-project/scan-job-id";
import { isByoIacEnabled } from "@/lib/addons/byo-iac-flag";
import { isByoHelmEnabled } from "@/lib/addons/byo-flag";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { computePlatformConfigured, getCloudConnectSetup } from "@/lib/connectors/cloud-connect-setup";
import { gitProviderAvailability } from "@/lib/connectors/git-providers";
import { getQueryClient } from "@/lib/query/client";
import { serverOrpc } from "@/lib/rpc/server";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { cookies } from "next/headers";
import { CreateForbidden } from "@/components/create-project/create-forbidden";
import { TZ_COOKIE, timeZoneFromCookie } from "@/components/create-project/time-zone-cookie";
import { createAccess } from "@/lib/projects/create-access";

export async function generateMetadata() {
	const t = await getTranslations("projects.metadata");
	return pageMetadata({ title: t("newProjectTitle"), description: t("newProjectDescription") });
}

/** What the older two-step links (`?scratch=<kind>`) asked for, as a starting point. */
const SCRATCH_SOURCES: Readonly<Record<string, CreateSource>> = {
	template: "standard",
	blank: "blank",
	"byo-helm": "byo-helm",
	"byo-iac": "byo-iac",
};

/** The starting point a link asks for: `?source=<id>`, or an older `?scratch=<kind>`. */
function requestedSource(sp: {
	source?: string | string[];
	scratch?: string | string[];
}): CreateSource | null {
	if (typeof sp.source === "string" && isCreateSource(sp.source)) return sp.source;
	if (typeof sp.scratch === "string") return SCRATCH_SOURCES[sp.scratch] ?? null;
	return null;
}

/**
 * `/{org}/~/new` — one screen. The design agent's prompt on top, then the create form: start from,
 * cloud, region and name, with every value it can work out already filled in. An import follows its
 * scan in place (`?scan=<jobId>`), and Create lands on the new project's canvas.
 *
 * The prompt draws at once; the form waits on its reads inside a Suspense boundary whose fallback is
 * the form's own shape. What the form's first paint reads — the git accounts, the org's projects,
 * each linked scan's status — is PREFETCHED here and hydrated, so nothing it shows is fetched on mount.
 */
export default async function NewProjectPage({
	params,
	searchParams,
}: {
	params: Promise<{ org: string }>;
	searchParams: Promise<{
		scan?: string | string[];
		scratch?: string | string[];
		source?: string | string[];
	}>;
}) {
	const { org } = await params;
	const sp = await searchParams;
	const scanJobIds = linkedScans(sp.scan);
	// Asked before anything is drawn, so nobody fills in a form they cannot submit. Create refuses
	// either way; this only says so first.
	const access = await createAccess();
	if (access.kind === "forbidden") {
		return <CreateForbidden orgSlug={org} orgName={access.orgName} admins={access.admins} />;
	}
	const collab = await getCollaborationAccess();
	const flags = { byoHelmEnabled: isByoHelmEnabled(), byoIacEnabled: isByoIacEnabled() };
	const readOnly = access.kind === "read_only" ? { orgName: access.orgName } : null;
	const initialTimeZone = timeZoneFromCookie((await cookies()).get(TZ_COOKIE)?.value);
	return (
		<div className="space-y-9 pb-20">
			<CreateProjectForm orgSlug={org} canCollaborate={collab.canInvite} />
			<Suspense fallback={<CreateProjectFormSkeleton {...flags} />}>
				<FormStep
					org={org}
					scanJobIds={scanJobIds}
					initialSource={requestedSource(sp)}
					readOnly={readOnly}
					initialTimeZone={initialTimeZone}
					{...flags}
				/>
			</Suspense>
		</div>
	);
}

/**
 * The scans a link hands the screen (`?scan=<jobId>`, repeatable) that can be job ids at all — the
 * same values the screen turns into import rows (`searchParams.getAll`), deduplicated.
 */
function linkedScans(scan: string | string[] | undefined): string[] {
	const values = scan === undefined ? [] : typeof scan === "string" ? [scan] : scan;
	return [...new Set(values)].filter(isScanJobId);
}

/**
 * The form's data: the cloud-connect setup and the offered clouds, the viewer's git accounts, the
 * org's projects (the name and region defaults read them), and for an import each linked scan's
 * STATUS — the cheap read each row draws from and then follows on the `jobs` topic.
 *
 * Never what a scan FOUND (#8817): the import screen reads one proposal for every added repository
 * (`proposals.fromScans`, `useScansProposal`), and its first read runs a model inference per
 * repository and meters it. That waits for the screen, which asks once every scan has finished; a
 * prefetch here would pay for an inference nothing on the screen reads.
 */
async function FormStep({
	org,
	scanJobIds,
	initialSource,
	readOnly,
	initialTimeZone,
	byoHelmEnabled,
	byoIacEnabled,
}: {
	org: string;
	scanJobIds: readonly string[];
	initialSource: CreateSource | null;
	readOnly: { orgName: string } | null;
	initialTimeZone: string;
	byoHelmEnabled: boolean;
	byoIacEnabled: boolean;
}) {
	const queryClient = getQueryClient();
	const [setup] = await Promise.all([
		getCloudConnectSetup(),
		...scanJobIds.map((jobId) =>
			queryClient.prefetchQuery(serverOrpc().projects.scanStatus.queryOptions({ input: { jobId } })),
		),
		queryClient.prefetchQuery(serverOrpc().projects.linkedGitProviders.queryOptions()),
		queryClient.prefetchQuery(serverOrpc().workspace.projects.queryOptions()),
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<CreateProjectScreen
				orgSlug={org}
				offered={offeredClouds().filter(isCloudProviderSlug)}
				integrations={setup.integrations}
				canManage={setup.canManage}
				awsSetup={setup.awsSetup ?? null}
				gcpSetup={setup.gcpSetup ?? null}
				azureSetup={setup.azureSetup ?? null}
				extraSetup={setup.extraSetup}
				byoHelmEnabled={byoHelmEnabled}
				byoIacEnabled={byoIacEnabled}
				providerAvailability={gitProviderAvailability(computePlatformConfigured())}
				initialSource={initialSource}
				readOnly={readOnly}
				initialTimeZone={initialTimeZone}
			/>
		</HydrationBoundary>
	);
}
