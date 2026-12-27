"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › SINGLE SIGN-ON › ENFORCEMENT (EDN-E5-UI, #8650): whether every member must sign in
// through the organization's identity provider, as the signed-off design draws it
// (management design/enforced-sso-2026-12-05).
//
// A SETTINGS ROW, NOT A SWITCH (Q6). A StatusBadge says where it stands and ONE button says what
// pressing it does ("Turn on…" / "Turn off…"). Turning on always confirms, because it can lock people
// out, and the confirmation names them (`LockoutList`); a Switch that opens a dialog reads as already
// flipped.
//
// EVERYTHING IS THE READ'S ANSWER (`rpc.ssoEnforcement.state`): the badge is `enforced`; the rows
// are the verified providers and domains, who would be locked out, and the owners' email-code entry,
// which is a fact, never a control (the write refuses it off). `readOnly` is decided BEFORE
// `canManage`: an owner of a lapsed organization sees the current state and why it cannot change it,
// and enforcement keeps enforcing (Q20/Q36, Q2 of #8650). A viewer who is not told who would be
// locked out (`wouldLockOut: null`) sees no such row: null means "not told", never "nobody".
//
// THE SERVER DECIDES. Each disabled control carries the server's own sentence as its reason, and the
// switch re-checks all of it on confirm; a refusal that arrives because the page was stale is the
// mutation contract's error toast, and the invalidated read redraws the section into its real state.

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { RegionError } from "@repo/ui/region-error";
import { StatusBadge } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { notify } from "@repo/ui/notify";
import type { SsoProviderRow } from "@/app/server/actions/sso";
import { setSsoEnforcement } from "@/app/server/actions/sso-enforcement";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { PanelSkeleton } from "@/components/skeletons/page-skeletons";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { useSsoProvidersQuery } from "@/lib/query/use-sso-query";
import { hrefWithParamPatch, selectionPatch } from "@/lib/query/view-url-params";
import { orpc } from "@/lib/rpc/client";
import type { SsoEnforcementState } from "@/lib/rpc/procedures/sso-enforcement";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { dateLocaleFor } from "@/i18n/locales";
import {
	type SsoEnforcementInput,
} from "@/lib/validations/sso-enforcement";
import { LockoutList } from "./lockout-list";
import {
	DOMAIN_VERIFICATION_ANCHOR,
	joinPhrase,
	membersPhrase,
	ownerEntriesActivityHref,
	providerLabelOf,
	turnedOnBy,
	turnOffDescription,
	turnOnDescription,
} from "./sso-policy-copy";

/** The organization and how the section names it. */
interface OrgNaming {
	/** The organization's display name, as the sentences name it. */
	orgName: string;
	/** Its slug, for the Activity and Members links. */
	orgSlug: string;
}

/** The props of {@link EnforcementSection}. */
export interface EnforcementSectionProps {
	/** The addressed organization's id (the SSO bootstrap's), to find its display name. */
	orgId: string;
	/** Its slug, for the Activity and Members links, and the name until the workspace knows it. */
	orgSlug: string;
}

/** The Enforcement section's body: pending, failed, or the settings row for the read's answer. */
export function EnforcementSection({ orgId, orgSlug }: EnforcementSectionProps) {
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === orgId)?.name) ?? orgSlug;
	const read = useQuery(orpc.ssoEnforcement.state.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	// The verified providers' names and an unverified one to point at come from the provider list the
	// page already holds (the pristine key the route prefetches); the read carries only their count.
	const { data: providers = [] } = useSsoProvidersQuery();
	const t = useTranslations("access.ssoPolicy.section");

	// A refused read is the page's own no-access render (SsoNoAccess), never a section of its own.
	if (readRefusalOf(read.error) === "forbidden") return null;
	if (read.isError && !read.data) {
		// Never drawn as "Not enforced": that would be a claim the page cannot make.
		return (
			<RegionError
				title={t("loadFailedTitle")}
				description={t("loadFailedDescription", { org: orgName })}
				onRetry={() => void read.refetch()}
			/>
		);
	}
	if (!read.data) return <PanelSkeleton lines={4} />;
	return <EnforcementCard state={read.data} providers={providers} orgName={orgName} orgSlug={orgSlug} />;
}

/** Who is looking, as the section must treat them. */
type Viewer = "owner" | "admin" | "member";

/** The props of {@link EnforcementCard}. */
export interface EnforcementCardProps extends OrgNaming {
	state: SsoEnforcementState;
	/** The organization's providers, verified or not. */
	providers: readonly SsoProviderRow[];
}

/** The settings row and its facts, for one answer of the read. Exported for its state tests. */
export function EnforcementCard({ state, providers, orgName, orgSlug }: EnforcementCardProps) {
	const [confirming, setConfirming] = useState<"on" | "off" | null>(null);
	const [salesOpen, setSalesOpen] = useState(false);
	const t = useTranslations("access.ssoPolicy.section");
	const locale = useLocale();

	const verifiedIds = providers.filter((p) => p.domainVerified).map((p) => p.providerId);
	const providerLabel = providerLabelOf(verifiedIds, locale);
	// `canManage` already says "active owner on an entitled organization". A viewer told who would be
	// locked out may manage members (an admin, or an owner of a read-only organization); anyone else
	// is a member, who is shown no control at all.
	const viewer: Viewer = state.canManage ? "owner" : state.wouldLockOut !== null ? "admin" : "member";
	const neverBought = state.readOnly && !state.enforced;
	const lapsed = state.readOnly && state.enforced;
	const noVerified = state.verifiedProviders === 0;
	const unverified = providers.find((p) => !p.domainVerified) ?? null;
	// With nothing connected at all, the provider section above already says so; this row only says
	// what it needs.
	const nothingConnected = noVerified && providers.length === 0;

	const switchSso = useActionMutation(setSsoEnforcement, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoEnforcement.key()],
		// A no-op (another owner already switched it) closes the dialog with no toast: the badge then
		// shows the true state.
		onSuccess: (result) => {
			if (!result.changed) return;
			// The badge shows the state; what it means for every member's next sign-in is not on
			// screen, so it is said once (row 3).
			if (result.enforced) {
				notify.done(t("enforcedToast", { provider: providerLabel }), { subject: "sso:enforcement" });
			} else {
				notify.done(t("relaxedToast", { org: orgName }), { subject: "sso:enforcement" });
			}
		},
	});

	const reason = !state.canManage
		? state.readOnly
			? t("reasonUpsell")
			: t("reasonOwnersOnly")
		: !state.enforced && noVerified
			? t("reasonNeedsVerified")
			: null;

	const control: ReactNode =
		viewer === "member" ? null : neverBought ? (
			// The only thing the person can do is ask for the plan, so that is the one button.
			<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
				{t("talkToSales")}
			</Button>
		) : (
			<DisabledReason reason={reason}>
				<Button size="sm" variant="outline" onClick={() => setConfirming(state.enforced ? "off" : "on")}>
					{state.enforced ? t("turnOff") : t("turnOn")}
				</Button>
			</DisabledReason>
		);

	const lockout = state.wouldLockOut;
	const showLockout = !state.enforced && !state.readOnly && !noVerified && lockout !== null && lockout.count > 0;
	const showOwnerEntry = !neverBought && !noVerified;
	const verifiedRows = !nothingConnected;

	return (
		<>
			<div className="rounded-lg border border-border bg-surface shadow-sm" data-slot="sso-enforcement">
				<div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start">
					<div className="min-w-0 flex-1 space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-ui-md font-medium text-text-primary">{t("require")}</span>
							<StatusBadge
								status={state.enforced ? "enforced" : "not_enforced"}
								tier={state.enforced ? "active" : "idle"}
								label={state.enforced ? t("enforced") : t("notEnforced")}
							/>
						</div>
						<p className="text-ui-sm text-text-secondary">
							<Summary
								state={state}
								viewer={viewer}
								orgName={orgName}
								providerLabel={providerLabel}
								nothingConnected={nothingConnected}
								unverified={unverified}
							/>
						</p>
					</div>
					{control ? <div className="shrink-0">{control}</div> : null}
				</div>

				{verifiedRows ? (
					<dl>
						<Fact term={t("verifiedProviders")}>
							{state.verifiedProviders === 0 ? (
								t("none")
							) : (
								<>
									{state.verifiedProviders}
									{verifiedIds.length > 0 ? (
										<>
											{" · "}
											<span className="font-mono">{verifiedIds.join(", ")}</span>
										</>
									) : null}
								</>
							)}
						</Fact>
						<Fact term={t("verifiedDomains")}>
							{state.verifiedDomains.length === 0 ? (
								t("none")
							) : (
								<>
									<span className="font-mono">{state.verifiedDomains.join(", ")}</span>
									{state.enforced ? (
										<span className="block text-text-secondary">
											{t("inviteOnlyDomains")}
										</span>
									) : null}
								</>
							)}
						</Fact>
						{showLockout && lockout ? (
							<Fact term={t("wouldLockOut")}>
								<LockoutSummary
									lockout={lockout}
									viewer={viewer}
									providerLabel={providerLabel}
									membersHref={`/${orgSlug}/~/settings/members`}
								/>
							</Fact>
						) : null}
						{showOwnerEntry ? (
							<Fact term={t("ownerEntry")}>
								{t.rich(viewer === "owner" && !state.enforced ? "ownerEntryOwner" : "ownerEntryOther", {
									link: (chunks) => (
										<Link
											href={ownerEntriesActivityHref(orgSlug)}
											className="underline underline-offset-2 hover:text-text-primary"
										>
											{chunks}
										</Link>
									),
								})}
							</Fact>
						) : null}
					</dl>
				) : null}
			</div>

			{lapsed ? (
				<p className="mt-2 text-ui-sm text-text-secondary" data-slot="sso-enforcement-lapsed">
					{t.rich("lapsed", {
						org: orgName,
						sales: (chunks) => (
							<button
								type="button"
								onClick={() => setSalesOpen(true)}
								className="underline underline-offset-2 hover:text-text-primary"
							>
								{chunks}
							</button>
						),
					})}
				</p>
			) : null}

			<TalkToSalesSheet open={salesOpen} onOpenChange={setSalesOpen} />

			<ConfirmAction<SsoEnforcementInput>
				open={confirming === "on"}
				onOpenChange={(open) => setConfirming(open ? "on" : null)}
				title={t("confirmOnTitle", { org: orgName })}
				description={turnOnDescription(orgName, providerLabel, locale)}
				confirmLabel={t("confirmOnLabel")}
				pendingLabel={t("turningOn")}
				// Rung 3 of the confirmation ladder (#10094): it can lock members out, so the organization's
				// name is typed, and the gate below is the numbered list of who would be locked out.
				severity={{ level: "destroy", subject: orgName, consequences: [] }}
				// Not blocking: an owner may lock people out on purpose (owners themselves are never listed).
				gate={
					lockout ? (
						<LockoutList
							lockout={lockout}
							orgName={orgName}
							providerLabel={providerLabel}
							domains={state.verifiedDomains}
						/>
					) : undefined
				}
				gateLabel={t("gateLabel")}
				mutation={switchSso}
				variables={confirming === "on" ? { enforced: true } : null}
			/>
			<ConfirmAction<SsoEnforcementInput>
				open={confirming === "off"}
				onOpenChange={(open) => setConfirming(open ? "off" : null)}
				title={t("confirmOffTitle", { org: orgName })}
				description={turnOffDescription(orgName, locale)}
				confirmLabel={t("confirmOffLabel")}
				pendingLabel={t("turningOff")}
				severity={{ level: "confirm" }}
				mutation={switchSso}
				variables={confirming === "off" ? { enforced: false } : null}
			/>
		</>
	);
}

/** The row's sentence under the title, for the state and who is looking. */
function Summary({
	state,
	viewer,
	orgName,
	providerLabel,
	nothingConnected,
	unverified,
}: {
	state: SsoEnforcementState;
	viewer: Viewer;
	orgName: string;
	providerLabel: string;
	nothingConnected: boolean;
	unverified: SsoProviderRow | null;
}) {
	const t = useTranslations("access.ssoPolicy.section");
	const locale = useLocale();
	if (state.readOnly && !state.enforced) {
		return <>{t("summaryUpsell")}</>;
	}
	if (viewer === "member") {
		return state.enforced ? (
			<>{t("summaryMemberEnforced", { org: orgName, provider: providerLabel })}</>
		) : (
			<>{t("summaryMemberFree", { org: orgName })}</>
		);
	}
	if (!state.enforced && state.verifiedProviders === 0) {
		if (nothingConnected || !unverified) return <>{t("summaryNeedsProvider")}</>;
		return (
			<>
				{t.rich("summaryVerifyFirst", {
					domain: unverified.domain,
					provider: unverified.providerId,
					code: (chunks) => <span className="font-mono">{chunks}</span>,
					verify: (chunks) => (
						<button
							type="button"
							onClick={() => showVerification(unverified.id)}
							className="underline underline-offset-2 hover:text-text-primary"
						>
							{chunks}
						</button>
					),
				})}
			</>
		);
	}
	const lead = t("summaryLead", { org: orgName });
	if (state.enforced) {
		// Who turned it on is shown while the plan is in force; a lapsed organization's note below
		// says why it is still on instead.
		const by =
			!state.readOnly && state.updatedAt
				? ` ${turnedOnBy(state.updatedBy, formatDate(state.updatedAt, "date", undefined, dateLocaleFor(locale)), locale)}`
				: "";
		return (
			<>
				{lead}
				{by}
			</>
		);
	}
	if (viewer === "owner") {
		return (
			<>
				{lead} {t("summaryOwner")}
			</>
		);
	}
	return <>{lead}</>;
}

/**
 * The "Would lock out" row. An owner is told the count and that the confirmation names them; an admin,
 * who cannot switch but can prepare, is named up to three people inline, with the Members link.
 */
function LockoutSummary({
	lockout,
	viewer,
	providerLabel,
	membersHref,
}: {
	lockout: NonNullable<SsoEnforcementState["wouldLockOut"]>;
	viewer: Viewer;
	providerLabel: string;
	membersHref: string;
}) {
	const t = useTranslations("access.ssoPolicy.section");
	const locale = useLocale();
	const lead = t("lockoutLead", {
		members: membersPhrase(lockout.count, locale),
		count: lockout.count,
		provider: providerLabel,
	});
	if (viewer === "owner") return <>{t("lockoutOwner", { lead })}</>;
	const names = lockout.members.map((m) => m.name ?? m.email);
	return (
		<>
			{lockout.count <= 3 && names.length === lockout.count
				? t("lockoutNamed", { lead, names: joinPhrase(names, "and", locale) })
				: t("lockoutPlain", { lead })}{" "}
			<Link href={membersHref} className="underline underline-offset-2 hover:text-text-primary">
				{t("members")}
			</Link>
		</>
	);
}

/** One fact of the row: a term and its answer, on a hairline. */
function Fact({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-1 gap-1 border-t border-border px-4 py-2.5 text-ui-sm sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-3">
			<dt className="text-text-secondary">{term}</dt>
			<dd className="text-text-primary">{children}</dd>
		</div>
	);
}

/**
 * Selects provider `id` in the provider rail (the page's selection param, written in place exactly as
 * the rail writes it) and scrolls to its domain-verification card.
 */
function showVerification(id: string): void {
	window.history.replaceState(
		null,
		"",
		hrefWithParamPatch(window.location.pathname, window.location.search, selectionPatch(id)),
	);
	window.requestAnimationFrame(() => {
		document.getElementById(DOMAIN_VERIFICATION_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" });
	});
}
