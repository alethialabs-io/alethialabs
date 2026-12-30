// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { cookies } from "next/headers";
import { Suspense } from "react";
import { CreateForbidden } from "@/components/create-project/create-blocked";
import { CreateProjectScreen } from "@/components/create-project/create-project-screen";
import { TIME_ZONE_COOKIE, timeZoneFrom } from "@/components/create-project/time-zone";
import { CreateProjectFormSkeleton } from "@/components/create-project/create-project-skeletons";
import { type CreateSource, isCreateSource } from "@/components/create-project/create-project.wizard";
import { isScanJobId } from "@/components/create-project/scan-job-id";
import { currentActor } from "@/lib/authz/guard";
import { readCreateGate } from "@/lib/projects/create-gate";
import { readScanAllowance } from "@/lib/scanner/scan-limits";
import { isByoIacEnabled } from "@/lib/addons/byo-iac-flag";
import { isByoHelmEnabled } from "@/lib/addons/byo-flag";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import { computePlatformConfigured, getCloudConnectSetup } from "@/lib/connectors/cloud-connect-setup";
import { gitProviderAvailability } from "@/lib/connectors/git-providers";
import { getQueryClient } from "@/lib/query/client";
import { serverOrpc } from "@/lib/rpc/server";
import { listOrgMembers } from "@/lib/rpc/procedures/members";
import { getTranslations } from "next-intl/server";
import { pageMetadata } from "@/lib/seo/page-metadata";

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
 * `/{org}/~/new` — one screen, the create form: start from, cloud, region and name, with every value
 * it can work out already filled in. An import follows its
 * scan in place (`?scan=<jobId>`), and Create lands on the new project's canvas.
 *
 * The form waits on its reads inside a Suspense boundary whose fallback is the form's own shape. What the form's first paint reads — the git accounts, the org's projects,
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
	// Asked before the form paints: a viewer who cannot create sees why, and never a form.
	const gate = await readCreateGate();
	if (gate.kind === "forbidden") {
		return (
			<div className="pb-20">
				<CreateForbidden orgSlug={org} orgName={gate.orgName} creators={gate.creators} />
			</div>
		);
	}
	const scanJobIds = linkedScans(sp.scan);
	const flags = { byoHelmEnabled: isByoHelmEnabled(), byoIacEnabled: isByoIacEnabled() };
	const timeZone = timeZoneFrom((await cookies()).get(TIME_ZONE_COOKIE)?.value);
	return (
		<div className="pb-20">
			<Suspense fallback={<CreateProjectFormSkeleton />}>
				<FormStep
					org={org}
					scanJobIds={scanJobIds}
					initialSource={requestedSource(sp)}
					timeZone={timeZone}
					readOnlyOrg={gate.kind === "read_only" ? gate.orgName : null}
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
 * Who may connect a cloud account, by name: the organization's active owners and admins. Read only
 * for a viewer who may not, so the account field can say who to ask instead of only "you can't". A
 * member can already read the member list, so this shows nothing they could not see.
 */
async function connectorManagers(canManage: boolean): Promise<string[]> {
	if (canManage) return [];
	const members = await listOrgMembers();
	return members
		.filter((m) => m.status === "active" && (m.role === "owner" || m.role === "admin"))
		.map((m) => m.name ?? m.username ?? "")
		.filter((name) => name !== "");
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
	timeZone,
	readOnlyOrg,
	byoHelmEnabled,
	byoIacEnabled,
}: {
	org: string;
	scanJobIds: readonly string[];
	initialSource: CreateSource | null;
	timeZone: string;
	readOnlyOrg: string | null;
	byoHelmEnabled: boolean;
	byoIacEnabled: boolean;
}) {
	const queryClient = getQueryClient();
	// The scans left today, shown before anyone picks a repository (CP-23).
	const allowance = currentActor().then((actor) => readScanAllowance(actor.orgId));
	const [setup] = await Promise.all([
		getCloudConnectSetup(),
		...scanJobIds.map((jobId) =>
			queryClient.prefetchQuery(serverOrpc().projects.scanStatus.queryOptions({ input: { jobId } })),
		),
		queryClient.prefetchQuery(serverOrpc().projects.linkedGitProviders.queryOptions()),
		queryClient.prefetchQuery(serverOrpc().workspace.projects.queryOptions()),
	]);
	const managers = await connectorManagers(setup.canManage);
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<CreateProjectScreen
				orgSlug={org}
				offered={offeredClouds().filter(isCloudProviderSlug)}
				integrations={setup.integrations}
				canManage={setup.canManage}
				managers={managers}
				awsSetup={setup.awsSetup ?? null}
				gcpSetup={setup.gcpSetup ?? null}
				azureSetup={setup.azureSetup ?? null}
				extraSetup={setup.extraSetup}
				byoHelmEnabled={byoHelmEnabled}
				byoIacEnabled={byoIacEnabled}
				providerAvailability={gitProviderAvailability(computePlatformConfigured())}
				initialSource={initialSource}
				serverTimeZone={timeZone}
				readOnlyOrg={readOnlyOrg}
				scanAllowance={await allowance}
			/>
		</HydrationBoundary>
	);
}
