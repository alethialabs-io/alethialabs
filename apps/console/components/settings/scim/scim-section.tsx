"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › SINGLE SIGN-ON › SCIM PROVISIONING (EDN-E7-UI, #8652), as the maintainer-signed-off
// design draws it (management design/scim-2026-12-05): a section of the SSO page, in the slot E5-UI
// reserved for it (Q2), on existing surfaces only — SectionHeading, DetailSheet, Dialog,
// ConfirmAction, CopyButton, StatusBadge, DisabledReason, EmptyState, @repo/ui's table through
// DataTable. No new page, no new nav entry.
//
// THE STATES, in the order the section decides them (design board 2):
//   refused          `member:view` lost — the page's own no-access render, never this section's;
//   failed           RegionError with a retry: only this section fails, the providers above render;
//   loading          the heading as real text, skeleton rows under it;
//   not entitled     with no connection: the Enterprise empty state (Talk to sales);
//   not served       the instance has no SCIM_CREDENTIAL_HASH_SECRET: how its operator turns it on;
//   no connection    EmptyState, and the verified domain it can add people on (Q16);
//   connections      one row each (a bounded list: at most SCIM_CONNECTION_CAP), the JIT-off note
//                    while any is active, an expiry banner per connection that needs one, and — when
//                    the plan lost SCIM — what still works (Q20).
//
// The sheets and dialogs it opens: Set up (./create-scim-sheet.tsx), the show-once secret
// (./scim-secret-dialog.tsx), a connection (./connection-sheet.tsx, URL state `?scim=`), Issue
// (./issue-credential-dialog.tsx) and Revoke (./revoke-credential-dialog.tsx). Every write re-checks
// on the server; a refusal that arrives because the page was stale is the mutation's own message.

import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import { MonitorCog, Plus, UserPlus } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { notify } from "@repo/ui/notify";
import type { IssuedScimCredential } from "@/app/server/actions/scim";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { useSsoProvidersQuery } from "@/lib/query/use-sso-query";
import { hrefWithParamPatch, selectionFromUrl, selectionPatch } from "@/lib/query/view-url-params";
import type { ScimBootstrap, ScimConnectionRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { ConnectionSheet, type ScimPermissions } from "./connection-sheet";
import { CreateScimSheet, verifiedDomainLine } from "./create-scim-sheet";
import { IssueCredentialDialog, type IssueTarget } from "./issue-credential-dialog";
import { RevokeCredentialDialog, type RevokeTarget } from "./revoke-credential-dialog";
import {
	connectionBadge,
	connectionDateLine,
	connectionLabel,
	expiryBanner,
	expiryState,
	modeText,
	SCIM_SELECTION_PARAM,
	sectionDescription,
} from "./scim-copy";
import { ScimNotice } from "./scim-notice";
import { ScimSecretDialog } from "./scim-secret-dialog";

/** The props of {@link ScimSection}. */
export interface ScimSectionProps {
	/** The organization's display name, from the route (the same on the server and in the browser). */
	orgName: string;
}

/** The section: its heading, and the body for the reads' answers. */
export function ScimSection({ orgName }: ScimSectionProps) {
	const boot = useQuery(orpc.scim.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const list = useQuery(orpc.scim.connections.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const { data: providers = [] } = useSsoProvidersQuery();
	const verifiedDomains = [...new Set(providers.filter((p) => p.domainVerified).map((p) => p.domain))];
	const t = useTranslations("access.scim.section");
	const locale = useLocale();

	// A refused read is the page's own no-access render (SsoNoAccess), never a section of its own.
	if (readRefusalOf(boot.error) === "forbidden" || readRefusalOf(list.error) === "forbidden") return null;
	const description = sectionDescription(orgName, locale);
	if ((boot.isError && !boot.data) || (list.isError && !list.data)) {
		return (
			<div className="grid gap-3">
				<SectionHeading title={t("title")} description={description} />
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => {
						void boot.refetch();
						void list.refetch();
					}}
				/>
			</div>
		);
	}
	if (!boot.data || !list.data) return <ScimSkeleton description={description} />;
	return (
		<ScimBody
			bootstrap={boot.data}
			connections={list.data}
			orgName={orgName}
			verifiedDomains={verifiedDomains}
			description={description}
		/>
	);
}

/** The heading as real text, and skeleton rows where the connections will be. */
function ScimSkeleton({ description }: { description: string }) {
	const t = useTranslations("access.scim.section");
	return (
		<div className="grid gap-3" aria-busy="true" data-slot="scim-skeleton">
			<SectionHeading title={t("title")} description={description} />
			<div className="rounded-lg border border-border bg-surface">
				{[0, 1].map((i) => (
					<div key={i} className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-b-0">
						<Skeleton className="h-4 w-24" />
						<Skeleton className="h-3 w-20" />
						<Skeleton className="h-3 w-48" />
						<Skeleton className="ml-auto h-4 w-20 rounded-full" />
						<Skeleton className="h-7 w-16" />
					</div>
				))}
			</div>
		</div>
	);
}

/** The props of {@link ScimBody}. */
export interface ScimBodyProps {
	bootstrap: ScimBootstrap;
	connections: readonly ScimConnectionRow[];
	orgName: string;
	verifiedDomains: readonly string[];
	description: string;
}

/** The section for one answer of the reads. Exported for its state tests. */
export function ScimBody({ bootstrap, connections, orgName, verifiedDomains, description }: ScimBodyProps) {
	const [setupOpen, setSetupOpen] = useState(false);
	const [salesOpen, setSalesOpen] = useState(false);
	const [issued, setIssued] = useState<IssuedScimCredential | null>(null);
	const [issueTarget, setIssueTarget] = useState<IssueTarget | null>(null);
	const [revokeTarget, setRevokeTarget] = useState<RevokeTarget | null>(null);
	const t = useTranslations("access.scim.section");
	const locale = useLocale();
	// The open connection is URL state, written in place (as SSO's selection), so it is not a navigation.
	const searchParams = useSearchParams();
	const selectedId = selectionFromUrl(searchParams, SCIM_SELECTION_PARAM);
	const select = (id: string | null) =>
		window.history.replaceState(
			null,
			"",
			hrefWithParamPatch(window.location.pathname, window.location.search, selectionPatch(id, SCIM_SELECTION_PARAM)),
		);
	const selected = connections.find((c) => c.connectionId === selectedId) ?? null;

	// The moment the section first rendered: expiry states are days apart, so a render-stable clock is enough.
	const [now] = useState(() => Date.now());
	const entitled = bootstrap.scim;
	const tReason = useTranslations("access.scim.reason");
	const setupReason = !bootstrap.canManage
		? tReason("adminsOnly")
		: !bootstrap.available
			? tReason("unavailable")
			: !entitled
				? tReason("upsell")
				: null;
	const permissions: ScimPermissions = {
		issueReason: setupReason,
		removeReason: bootstrap.canManage ? null : tReason("adminsOnly"),
		entitled,
	};
	const issueFor = (connection: ScimConnectionRow) =>
		setIssueTarget({ connectionId: connection.connectionId, label: connectionLabel(connection) });

	// A viewer without Manage members gets no Set up SCIM at all (org settings design 2026-12-31, Δ3):
	// the page's notice names who holds it, so no disabled button explains itself in a tooltip.
	const setupButton = !bootstrap.canManage ? null : (
		<DisabledReason reason={setupReason}>
			<Button size="sm" variant="outline" onClick={() => setSetupOpen(true)}>
				<Plus aria-hidden />
				{t("setUp")}
			</Button>
		</DisabledReason>
	);

	const overlays = (
		<>
			<CreateScimSheet
				open={setupOpen}
				onOpenChange={setSetupOpen}
				orgName={orgName}
				verifiedDomains={verifiedDomains}
				onCreated={setIssued}
			/>
			<ScimSecretDialog
				issued={issued}
				onClose={() => {
					const done = issued;
					setIssued(null);
					if (done) {
						const name = done.name ?? t("theIdp");
						// Provisioning starts in the identity provider, so the next step is elsewhere (row 3).
						notify.done(t("connected", { name, where: done.name ?? t("yourIdp") }), { subject: `scim:${name}` });
					}
				}}
			/>
			<ConnectionSheet
				connection={selected}
				onClose={() => select(null)}
				endpoints={bootstrap.endpoints}
				orgName={orgName}
				permissions={permissions}
				onIssue={issueFor}
				onRevoke={setRevokeTarget}
			/>
			<IssueCredentialDialog target={issueTarget} onClose={() => setIssueTarget(null)} onIssued={setIssued} />
			<RevokeCredentialDialog target={revokeTarget} onClose={() => setRevokeTarget(null)} />
			<TalkToSalesSheet open={salesOpen} onOpenChange={setSalesOpen} />
		</>
	);

	if (connections.length === 0) {
		// Nothing to manage: what stands between this organization and its first connection.
		if (!entitled) {
			return (
				<div className="grid gap-3" data-slot="scim-section" data-state="not-entitled">
					<SectionHeading title={t("title")} description={description} />
					<EmptyState
						icon={<UserPlus />}
						title={t("upsellTitle")}
						description={t("upsellDescription")}
						action={
							<div className="flex flex-wrap items-center justify-center gap-3">
								<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
									{t("talkToSales")}
								</Button>
								<a href="/docs/guides/access/scim" target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2">
									{t("readGuide")}
								</a>
							</div>
						}
					/>
					{overlays}
				</div>
			);
		}
		if (!bootstrap.available) {
			return (
				<div className="grid gap-3" data-slot="scim-section" data-state="not-served">
					<SectionHeading title={t("title")} description={description} />
					<EmptyState
						icon={<MonitorCog />}
						title={t("notServedTitle")}
						description={t.rich("notServedDescription", {
							code: (chunks) => <span className="font-mono">{chunks}</span>,
						})}
						action={
							<a href="/docs/self-host/configuration#instance-secrets" target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2">
								{t("instanceSecrets")}
							</a>
						}
					/>
				</div>
			);
		}
		return (
			<div className="grid gap-3" data-slot="scim-section" data-state="empty">
				<SectionHeading title={t("title")} description={description} actions={setupButton} />
				<EmptyState
					title={t("emptyTitle")}
					description={t("emptyDescription", { domains: verifiedDomainLine(t("it"), verifiedDomains, locale) })}
				/>
				{overlays}
			</div>
		);
	}

	const anyActive = connections.some((c) => c.status === "active");
	const banners = connections.flatMap((connection) => {
		const banner = expiryBanner(connectionLabel(connection), expiryState(connection, now), locale);
		return banner ? [{ connection, banner }] : [];
	});

	return (
		<div className="grid gap-3" data-slot="scim-section" data-state="connections">
			<SectionHeading title={t("title")} description={description} actions={setupButton} />

			{!entitled ? (
				<ScimNotice tone="note" title={t("lapsedTitle")} body={t("lapsedBody")}>
					<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
						{t("talkToSales")}
					</Button>
				</ScimNotice>
			) : null}

			{anyActive ? (
				<ScimNotice
					tone="note"
					title={t("jitTitle")}
					body={t("jitBody", { org: orgName })}
				/>
			) : null}

			{banners.map(({ connection, banner }) => (
				<ScimNotice key={connection.connectionId} tone={banner.tone} title={banner.title} body={banner.body}>
					{bootstrap.canManage ? (
						<DisabledReason reason={setupReason}>
							<Button size="sm" variant="outline" onClick={() => issueFor(connection)}>
								{t("issueNew")}
							</Button>
						</DisabledReason>
					) : null}
					{banner.tone === "alert" ? (
						<Button size="sm" variant="ghost" onClick={() => select(connection.connectionId)}>
							{t("manage")}
						</Button>
					) : null}
				</ScimNotice>
			))}

			<ul className="rounded-lg border border-border bg-surface" aria-label={t("connections")}>
				{connections.map((connection) => (
					<ConnectionRow
						key={connection.connectionId}
						connection={connection}
						badge={connectionBadge(connection, now, entitled, locale)}
						canManage={bootstrap.canManage}
						onOpen={() => select(connection.connectionId)}
					/>
				))}
			</ul>
			{overlays}
		</div>
	);
}

/** One connection: its name and mode, its id, its credential's date, what it is doing, and Manage. */
function ConnectionRow({
	connection,
	badge,
	canManage,
	onOpen,
}: {
	connection: ScimConnectionRow;
	badge: { label: string; tier: Parameters<typeof StatusBadge>[0]["tier"] };
	canManage: boolean;
	onOpen: () => void;
}) {
	const t = useTranslations("access.scim.section");
	const locale = useLocale();
	const label = connectionLabel(connection);
	const date = connectionDateLine(connection, locale);
	return (
		<li
			data-list-item=""
			className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3 last:border-b-0"
		>
			<span className="text-ui-md font-medium text-text-primary">{label}</span>
			{connection.authMode ? (
				<span className="text-ui-sm text-text-secondary">{modeText(connection.authMode, locale).short}</span>
			) : null}
			{connection.name ? (
				<span className="min-w-0 truncate font-mono text-ui-sm text-text-tertiary">{connection.connectionId}</span>
			) : null}
			<span className="ml-auto flex items-center gap-3">
				{date ? <span className="text-ui-sm text-text-secondary">{date}</span> : null}
				<StatusBadge status={badge.label} tier={badge.tier} label={badge.label} />
				<Button size="sm" variant="outline" onClick={onOpen} aria-label={t(canManage ? "manageName" : "viewName", { name: label })}>
					{canManage ? t("manage") : t("view")}
				</Button>
			</span>
		</li>
	);
}
