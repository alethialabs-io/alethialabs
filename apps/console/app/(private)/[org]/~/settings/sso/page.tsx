// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { PageToolbar } from "@repo/ui/page-toolbar";
import { SectionHeading } from "@repo/ui/section-heading";
import { HydrationBoundary, dehydrate } from "@tanstack/react-query";
import { settledReadOf } from "@/components/settings/members/people-reads";
import { SCIM_ANCHOR } from "@/components/settings/scim/scim-copy";
import { ScimSection } from "@/components/settings/scim/scim-section";
import { GROUP_MAPPING_ANCHOR } from "@/components/settings/sso-group-mapping/group-mapping-copy";
import { GroupMappingSection } from "@/components/settings/sso-group-mapping/group-mapping-section";
import { EnforcementSection } from "@/components/settings/sso-policy/enforcement-section";
import { ENFORCEMENT_ANCHOR } from "@/components/settings/sso-policy/sso-policy-copy";
import { SsoAccessNotice } from "@/components/settings/sso/sso-access-notice";
import { SsoManager } from "@/components/settings/sso/sso-manager";
import { SsoNoAccess } from "@/components/settings/sso/sso-no-access";
import { SsoReadFailed } from "@/components/settings/sso/sso-read-failed";
import { SignInRequirementsSection } from "@/components/settings/sign-in-policy/sign-in-requirements-section";
import { SIGN_IN_REQUIREMENTS_ANCHOR } from "@/components/settings/sign-in-policy/policy-copy";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import { getSignInPolicyGate } from "@/lib/enterprise";
import { getQueryClient } from "@/lib/query/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";
import { PERSONAL_ORG_SLUG } from "@/lib/routing";
import { pageMetadata } from "@/lib/seo/page-metadata";
import { getTranslations } from "next-intl/server";

/** The tab title and description, in the interface language. */
export async function generateMetadata() {
	const t = await getTranslations("access.metadata");
	return pageMetadata({ title: t("ssoTitle"), description: t("ssoDescription") });
}

/**
 * `/{org}/~/settings/sso` — the org's identity providers (#6129, the jobs slice's shape).
 *
 * The bootstrap (entitlement, manage permission, the addressed org, the SP URLs) is read first and
 * alone, in-process through the read router: a viewer without `member:view` is refused there, once,
 * and gets the no-access render as their own state — not an empty list and not an error (B4).
 *
 * THE PLAN GATE IS DECIDED HERE, ON THE SERVER (#6132, F021): an org without the `sso` entitlement
 * gets the upsell as the page's whole body — no provider read prefetched, no toolbar, no filter bar
 * over it — and `loading.tsx` draws the same answer from the same request-cached actor.
 *
 * With the entitlement, the provider list is prefetched, so the browser fetches nothing on mount
 * (B1). It is one bounded table with no filters (org settings design 2026-12-31, Δ1), so there is
 * one key.
 *
 * ONE NOTICE SAYS WHO CAN CHANGE WHAT (Δ3), under the description, from the bootstrap's own answer
 * (the owners, and the holders of Manage members); the sections show values with no buttons.
 *
 * THE ORGANIZATION'S NAME COMES FROM THE BOOTSTRAP, read here, and is handed to every section: the
 * workspace store the sections used to read is empty during the server render, so the server wrote
 * the slug and the browser the name, and the page changed under the reader as it hydrated.
 *
 * THE PAGE IS SECTIONS (EDN-E5-UI, #8650), each under a `SectionHeading`: Identity providers (the
 * provider table, which heads itself: its heading carries Connect provider), Enforcement (enforced single sign-on, whose read is prefetched with the
 * provider list), Group mapping (EDN-E6-UI, #8651: below Enforcement, Q10; its bootstrap and
 * mappings are prefetched too, and it heads itself, because its heading carries "Apply now"), then
 * SCIM provisioning (EDN-E7-UI, #8652), whose bootstrap and connections are prefetched with them.
 * A personal workspace has no sign-in policy, no groups and no members to provision, so it gets
 * none of Enforcement, Group mapping or SCIM.
 *
 * SCIM OUTLIVES THE PLAN GATE (#8652 Q10). An organization whose plan lost `sso` still gets the
 * upsell — and, under it, the SCIM section whenever it has connections, so a connection that is
 * still provisioning can be revoked and disconnected (Q20).
 *
 * SIGN-IN REQUIREMENTS (EDN-E9-UI, #8656) comes FIRST, and for every plan (Q1): requiring a second
 * factor is Pro and up while single sign-on is not, so a plan without SSO gets that section above the
 * SSO upsell rather than only the upsell. It is drawn only where a sign-in policy gate enforces it
 * (an enterprise build) and never in the personal organization; its read is prefetched with the rest.
 *
 * Without SSO, sign-in requirements or SCIM connections, the upsell stays the page's whole body. It
 * is the page's ONE upsell (Δ4): it says that session limits come with Enterprise too, so the
 * lifetimes above it carry no sales link of their own.
 */
export default async function SsoPage({ params }: { params: Promise<{ org: string }> }) {
	const t = await getTranslations("access.ssoPage");
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	const boot = rpc.sso.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused });
	await queryClient.prefetchQuery(boot);
	const state = queryClient.getQueryState(boot.queryKey);
	if (readRefusalOf(state?.error) === "forbidden") return <SsoNoAccess />;
	const bootstrap = queryClient.getQueryData(boot.queryKey);
	// A real failure (not a refusal) is the page's own region error with a retry — never an empty
	// page, and no longer the route's error boundary, which only SSO used to reach (R6 E-21).
	if (!bootstrap) return <SsoReadFailed />;

	const personal = (await params).org === PERSONAL_ORG_SLUG;
	const scimReads = personal
		? Promise.resolve()
		: Promise.all([
				queryClient.prefetchQuery(rpc.scim.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused })),
				queryClient.prefetchQuery(rpc.scim.connections.queryOptions({ input: undefined, retry: retryUnlessRefused })),
			]);
	const signInPolicy = !personal && getSignInPolicyGate() !== null;
	if (signInPolicy) {
		await queryClient.prefetchQuery(rpc.signInPolicy.policy.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	}
	const orgName = bootstrap.orgName || bootstrap.slug;
	const requirements = signInPolicy ? (
		<section id={SIGN_IN_REQUIREMENTS_ANCHOR} aria-label={t("requirementsTitle")} className="scroll-mt-4 space-y-3">
			<SectionHeading
				title={t("requirementsTitle")}
				description={t("requirementsDescription")}
			/>
			<SignInRequirementsSection orgName={orgName} orgSlug={bootstrap.slug} />
		</section>
	) : null;
	const upsell = <FeatureUpsell feature="sso" title={t("upsellTitle")} blurb={t("upsellBlurb")} />;

	if (!bootstrap.sso) {
		await scimReads;
		const scimConnections = personal
			? undefined
			: queryClient.getQueryData(rpc.scim.connections.queryOptions({ input: undefined }).queryKey);
		const hasScim = scimConnections !== undefined && scimConnections.length > 0;
		if (!requirements && !hasScim) return upsell;
		return (
			<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: settledReadOf("signInPolicy", "scim") })}>
				<div className="space-y-8">
					<SsoAccessNotice
						bootstrap={bootstrap}
						ownerScope={requirements ? "requirements" : null}
						manageScope={hasScim ? "scim" : null}
					/>
					{requirements}
					{requirements ? (
						<section aria-label={t("singleSignOn")} className="space-y-3">
							<SectionHeading title={t("singleSignOn")} />
							{upsell}
						</section>
					) : (
						upsell
					)}
					{hasScim ? (
						<section id={SCIM_ANCHOR} aria-label={t("scim")} className="scroll-mt-4">
							<ScimSection orgName={orgName} />
						</section>
					) : null}
				</div>
			</HydrationBoundary>
		);
	}

	await Promise.all([
		queryClient.prefetchQuery(rpc.sso.providers.queryOptions({ input: {}, retry: retryUnlessRefused })),
		personal
			? Promise.resolve()
			: queryClient.prefetchQuery(rpc.ssoEnforcement.state.queryOptions({ input: undefined, retry: retryUnlessRefused })),
		personal
			? Promise.resolve()
			: queryClient.prefetchQuery(rpc.ssoGroupMapping.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused })),
		personal
			? Promise.resolve()
			: queryClient.prefetchQuery(rpc.ssoGroupMapping.mappings.queryOptions({ input: undefined, retry: retryUnlessRefused })),
		scimReads,
	]);

	return (
		<HydrationBoundary
			state={dehydrate(queryClient, {
				shouldDehydrateQuery: settledReadOf("sso", "ssoEnforcement", "ssoGroupMapping", "scim", "signInPolicy"),
			})}
		>
			<div className="space-y-8">
				<div className="space-y-3">
					<PageToolbar description={t("toolbar")} />
					{personal ? null : (
						<SsoAccessNotice
							bootstrap={bootstrap}
							ownerScope={requirements ? "both" : "enforcement"}
							manageScope="all"
						/>
					)}
				</div>
				{requirements}
				<SsoManager bootstrap={bootstrap} />
				{personal ? null : (
					<section id={ENFORCEMENT_ANCHOR} aria-label={t("enforcement")} className="scroll-mt-4 space-y-3">
						<SectionHeading title={t("enforcement")} />
						<EnforcementSection orgName={orgName} orgSlug={bootstrap.slug} />
					</section>
				)}
				{personal ? null : (
					<section id={GROUP_MAPPING_ANCHOR} aria-label={t("groupMapping")} className="scroll-mt-4">
						<GroupMappingSection orgName={orgName} orgSlug={bootstrap.slug} />
					</section>
				)}
				{personal ? null : (
					<section id={SCIM_ANCHOR} aria-label={t("scim")} className="scroll-mt-4">
						<ScimSection orgName={orgName} />
					</section>
				)}
			</div>
		</HydrationBoundary>
	);
}
