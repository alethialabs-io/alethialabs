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
import { useState } from "react";
import { toast } from "sonner";
import type { IssuedScimCredential } from "@/app/server/actions/scim";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { useSsoProvidersQuery } from "@/lib/query/use-sso-query";
import { hrefWithParamPatch, selectionFromUrl, selectionPatch } from "@/lib/query/view-url-params";
import type { ScimBootstrap, ScimConnectionRow } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { SCIM_ADMINS_ONLY, SCIM_UNAVAILABLE, SCIM_UPSELL } from "@/lib/validations/scim";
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
	MODE_TEXT,
	SCIM_SELECTION_PARAM,
	sectionDescription,
} from "./scim-copy";
import { ScimNotice } from "./scim-notice";
import { ScimSecretDialog } from "./scim-secret-dialog";

/** The props of {@link ScimSection}. */
export interface ScimSectionProps {
	/** The addressed organization's id, to find its display name. */
	orgId: string;
	/** Its slug: the name until the workspace knows it. */
	orgSlug: string;
}

/** The section: its heading, and the body for the reads' answers. */
export function ScimSection({ orgId, orgSlug }: ScimSectionProps) {
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === orgId)?.name) ?? orgSlug;
	const boot = useQuery(orpc.scim.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const list = useQuery(orpc.scim.connections.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const { data: providers = [] } = useSsoProvidersQuery();
	const verifiedDomains = [...new Set(providers.filter((p) => p.domainVerified).map((p) => p.domain))];

	// A refused read is the page's own no-access render (SsoNoAccess), never a section of its own.
	if (readRefusalOf(boot.error) === "forbidden" || readRefusalOf(list.error) === "forbidden") return null;
	const description = sectionDescription(orgName);
	if ((boot.isError && !boot.data) || (list.isError && !list.data)) {
		return (
			<div className="grid gap-3">
				<SectionHeading title="SCIM provisioning" description={description} />
				<RegionError
					title="Couldn't load your SCIM connections"
					description="Nothing changed. Your identity provider keeps provisioning while this page can't read it."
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
	return (
		<div className="grid gap-3" aria-busy="true" data-slot="scim-skeleton">
			<SectionHeading title="SCIM provisioning" description={description} />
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
	const setupReason = !bootstrap.canManage
		? SCIM_ADMINS_ONLY
		: !bootstrap.available
			? SCIM_UNAVAILABLE
			: !entitled
				? SCIM_UPSELL
				: null;
	const permissions: ScimPermissions = {
		issueReason: setupReason,
		removeReason: bootstrap.canManage ? null : SCIM_ADMINS_ONLY,
		entitled,
	};
	const issueFor = (connection: ScimConnectionRow) =>
		setIssueTarget({ connectionId: connection.connectionId, label: connectionLabel(connection) });

	const setupButton = (
		<DisabledReason reason={setupReason}>
			<Button size="sm" variant="outline" onClick={() => setSetupOpen(true)}>
				<Plus aria-hidden />
				Set up SCIM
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
						const name = done.name ?? "The identity provider";
						toast.success(`${name} is connected`, {
							description: `It starts provisioning when you turn it on in ${done.name ?? "your identity provider"}.`,
						});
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
					<SectionHeading title="SCIM provisioning" description={description} />
					<EmptyState
						icon={<UserPlus />}
						title="SCIM provisioning comes with the Enterprise plan"
						description="Okta or Microsoft Entra ID adds people when they join and removes them the day they leave, with nobody in Alethia lifting a finger."
						action={
							<div className="flex flex-wrap items-center justify-center gap-3">
								<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
									Talk to sales
								</Button>
								<a href="/docs/guides/access/scim" target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2">
									Read the guide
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
					<SectionHeading title="SCIM provisioning" description={description} />
					<EmptyState
						icon={<MonitorCog />}
						title="SCIM is not set up on this Alethia instance"
						description={
							<>
								Whoever runs this instance turns it on by setting{" "}
								<span className="font-mono">SCIM_CREDENTIAL_HASH_SECRET</span> (32 characters or more) and restarting the
								console. Until then, signing in with SSO adds members just in time, as it does today.
							</>
						}
						action={
							<a href="/docs/self-host/configuration#instance-secrets" target="_blank" rel="noreferrer" className="text-ui-sm underline underline-offset-2">
								Self-hosting: instance secrets
							</a>
						}
					/>
				</div>
			);
		}
		return (
			<div className="grid gap-3" data-slot="scim-section" data-state="empty">
				<SectionHeading title="SCIM provisioning" description={description} actions={setupButton} />
				<EmptyState
					title="No identity provider is connected"
					description={`Set up SCIM, then paste the URL and secret into Okta, Entra ID or any SCIM 2.0 identity provider. ${verifiedDomainLine("It", verifiedDomains)}`}
				/>
				{overlays}
			</div>
		);
	}

	const anyActive = connections.some((c) => c.status === "active");
	const banners = connections.flatMap((connection) => {
		const banner = expiryBanner(connectionLabel(connection), expiryState(connection, now));
		return banner ? [{ connection, banner }] : [];
	});

	return (
		<div className="grid gap-3" data-slot="scim-section" data-state="connections">
			<SectionHeading title="SCIM provisioning" description={description} actions={setupButton} />

			{!entitled ? (
				<ScimNotice
					tone="note"
					title="Your plan no longer includes SCIM provisioning."
					body="Your identity provider can still deactivate and remove members, so offboarding keeps working. It can't add new ones. You can still revoke credentials and disconnect."
				>
					<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
						Talk to sales
					</Button>
				</ScimNotice>
			) : null}

			{anyActive ? (
				<ScimNotice
					tone="note"
					title="Signing in with SSO no longer adds members."
					body={`While a SCIM connection is active, people join ${orgName} only when your identity provider provisions them. Just-in-time provisioning comes back if you disconnect.`}
				/>
			) : null}

			{banners.map(({ connection, banner }) => (
				<ScimNotice key={connection.connectionId} tone={banner.tone} title={banner.title} body={banner.body}>
					<DisabledReason reason={setupReason}>
						<Button size="sm" variant="outline" onClick={() => issueFor(connection)}>
							Issue a new credential
						</Button>
					</DisabledReason>
					{banner.tone === "alert" ? (
						<Button size="sm" variant="ghost" onClick={() => select(connection.connectionId)}>
							Manage
						</Button>
					) : null}
				</ScimNotice>
			))}

			<ul className="rounded-lg border border-border bg-surface" aria-label="SCIM connections">
				{connections.map((connection) => (
					<ConnectionRow
						key={connection.connectionId}
						connection={connection}
						badge={connectionBadge(connection, now, entitled)}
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
	const label = connectionLabel(connection);
	const date = connectionDateLine(connection);
	return (
		<li
			data-list-item=""
			className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3 last:border-b-0"
		>
			<span className="text-ui-md font-medium text-text-primary">{label}</span>
			{connection.authMode ? (
				<span className="text-ui-sm text-text-secondary">{MODE_TEXT[connection.authMode].short}</span>
			) : null}
			{connection.name ? (
				<span className="min-w-0 truncate font-mono text-ui-sm text-text-tertiary">{connection.connectionId}</span>
			) : null}
			<span className="ml-auto flex items-center gap-3">
				{date ? <span className="text-ui-sm text-text-secondary">{date}</span> : null}
				<StatusBadge status={badge.label} tier={badge.tier} label={badge.label} />
				<Button size="sm" variant="outline" onClick={onOpen} aria-label={`${canManage ? "Manage" : "View"} ${label}`}>
					{canManage ? "Manage" : "View"}
				</Button>
			</span>
		</li>
	);
}
