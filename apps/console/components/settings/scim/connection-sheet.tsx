"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ONE SCIM CONNECTION (EDN-E7-UI, #8652; design boards 6–8, 10, 11): a DetailSheet over the SSO page,
// opened by the row's Manage (or View) and named in the URL, as SSO's selection is.
//
//   Overview  the settings the identity provider is configured with — only the non-secret ones, named
//             as this connection's mode's IdP names them; the secret is never shown again — then the
//             credentials (a `bounded` client table, Q4: every status, newest first, at most two
//             live), the rotation hint while two are live, and Disconnect (typed, Q11 names how many
//             members stay).
//   Events    the connection's record (./scim-events.tsx).
//
// WHO CAN WRITE. Every write is disabled with its reason for a member (Q-who: `canManage`); Issue is
// also disabled, with the plan sentence, once the plan lost SCIM — while Revoke and Disconnect stay
// live, so a lapsed organization can still shut off what it set up (Q20, Q10). The seat note is
// staff-only (Q7), so it is not drawn here.

import { formatDate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { CopyButton } from "@repo/ui/copy-button";
import { DetailSheet } from "@repo/ui/detail-sheet";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@repo/ui/tabs";
import type { ColumnDef } from "@tanstack/react-table";
import { createTranslator, useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { decommissionScimConnection } from "@/app/server/actions/scim";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import { ACCESS_MESSAGES } from "@/i18n/messages/access";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ScimConnectionRow, ScimCredentialRow, ScimEndpoints } from "@/lib/rpc/procedures/scim";
import { orpc } from "@/lib/rpc/client";
import type { RevokeTarget } from "./revoke-credential-dialog";
import {
	connectionBadge,
	connectionLabel,
	credentialState,
	consequencesOfDisconnecting,
	expiryBanner,
	expiryState,
	formerMember,
	liveCredentials,
	modeText,
	rotationHint,
	shortId,
} from "./scim-copy";
import { ScimEvents } from "./scim-events";
import { ScimNotice } from "./scim-notice";

/** What the sheet may do, decided by the section from the bootstrap. */
export interface ScimPermissions {
	/** Why Issue is disabled (a member, a lapsed plan), or null. */
	issueReason: string | null;
	/** Why Revoke and Disconnect are disabled (a member only), or null. */
	removeReason: string | null;
	/** Whether the plan includes SCIM now. */
	entitled: boolean;
}

/** The props of {@link ConnectionSheet}. */
export interface ConnectionSheetProps {
	/** The connection; null while the sheet is closed. */
	connection: ScimConnectionRow | null;
	onClose: () => void;
	endpoints: ScimEndpoints;
	orgName: string;
	permissions: ScimPermissions;
	onIssue: (connection: ScimConnectionRow) => void;
	onRevoke: (target: RevokeTarget) => void;
}

/** One non-secret value the identity provider is configured with. */
interface SettingRow {
	label: string;
	aside?: string;
	/** The value, with Copy; null for the secret, which is never shown again. */
	value: string | null;
}

/** The settings the connection's identity provider is configured with, for its mode. */
export function settingRows(connection: ScimConnectionRow, endpoints: ScimEndpoints, locale: Locale = "en"): SettingRow[] {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim" });
	const secret = (label: string): SettingRow => ({ label, value: null });
	switch (connection.authMode) {
		case "bearer":
			return [
				{ label: "SCIM connector base URL", aside: t("sheet.aside.entraTenant"), value: endpoints.baseUrl },
				secret("Bearer token"),
			];
		case "oauth":
			return [
				{ label: "Tenant URL", aside: t("secret.aside.scimBase"), value: endpoints.baseUrl },
				{ label: "Token endpoint", value: endpoints.tokenUrl },
				{ label: "Client identifier", aside: t("secret.aside.connectionId"), value: connection.connectionId },
				secret("Client secret"),
			];
		default:
			return [
				{ label: "SCIM base URL", aside: t("secret.aside.bothBase"), value: endpoints.baseUrl },
				{ label: "Token endpoint", value: endpoints.tokenUrl },
				{ label: "Client identifier", aside: t("secret.aside.connectionId"), value: connection.connectionId },
				secret("Token"),
			];
	}
}

/** The sheet over the SSO page. */
export function ConnectionSheet({
	connection,
	onClose,
	endpoints,
	orgName,
	permissions,
	onIssue,
	onRevoke,
}: ConnectionSheetProps) {
	const [tab, setTab] = useState<"overview" | "events">("overview");
	const [disconnecting, setDisconnecting] = useState(false);
	// The connection the confirmation is RENDERING, which outlives `connection` by one close.
	const [confirmed, setConfirmed] = useState<ScimConnectionRow | null>(null);
	const t = useTranslations("access.scim.sheet");
	const locale = useLocale();
	const disconnect = useActionMutation(decommissionScimConnection, {
		invalidates: [orpc.scim.key()],
		successMessage: () => t("disconnected", { name: confirmed ? connectionLabel(confirmed) : t("theConnection") }),
		onSuccess: () => onClose(),
	});

	// The moment the section first rendered: expiry states are days apart, so a render-stable clock is enough.
	const [now] = useState(() => Date.now());
	const label = connection ? connectionLabel(connection) : "";
	const badge = connection ? connectionBadge(connection, now, permissions.entitled, locale) : null;
	const by = connection?.createdByName ?? formerMember(locale);

	return (
		<>
			<DetailSheet
				open={connection !== null}
				onOpenChange={(open) => {
					if (!open) {
						setTab("overview");
						onClose();
					}
				}}
				className="w-full sm:max-w-[760px]"
				title={label || t("title")}
				badge={badge ? <StatusBadge status={badge.label} tier={badge.tier} label={badge.label} /> : null}
				description={
					connection ? (
						<>
							{connection.authMode ? `${modeText(connection.authMode, locale).short} · ` : null}
							{t("connected", {
								date: formatDate(connection.createdAt, "date", undefined, dateLocaleFor(locale)),
								by,
							})}
							<span className="font-mono">{connection.connectionId}</span>
						</>
					) : null
				}
			>
				{connection ? (
					<Tabs value={tab} onValueChange={(next) => setTab(next === "events" ? "events" : "overview")}>
						<TabsList>
							<TabsTrigger value="overview">{t("overview")}</TabsTrigger>
							<TabsTrigger value="events">{t("events")}</TabsTrigger>
						</TabsList>
						<TabsContent value="overview" className="mt-5 grid gap-8">
							<Overview
								connection={connection}
								label={label}
								endpoints={endpoints}
								permissions={permissions}
								now={now}
								onIssue={() => onIssue(connection)}
								onRevoke={onRevoke}
								onDisconnect={() => {
									setConfirmed(connection);
									setDisconnecting(true);
								}}
							/>
						</TabsContent>
						<TabsContent value="events" className="mt-5">
							<ScimEvents connectionId={connection.connectionId} enabled={tab === "events"} />
						</TabsContent>
					</Tabs>
				) : null}
			</DetailSheet>

			<ConfirmAction<{ connectionId: string }>
				open={disconnecting}
				onOpenChange={setDisconnecting}
				title={t("disconnectTitle", { name: confirmed ? connectionLabel(confirmed) : t("thisConnection") })}
				description={t("disconnectDescription", {
					name: confirmed ? connectionLabel(confirmed) : t("theIdp"),
					org: orgName,
				})}
				confirmLabel={t("disconnectConfirm")}
				pendingLabel={t("disconnecting")}
				severity={{
					level: "destroy",
					subject: confirmed ? connectionLabel(confirmed) : "",
					consequences: confirmed
						? consequencesOfDisconnecting(connectionLabel(confirmed), orgName, confirmed.provisionedMembers, locale)
						: [],
				}}
				mutation={disconnect}
				variables={confirmed ? { connectionId: confirmed.connectionId } : null}
			/>
		</>
	);
}

/** The Overview tab. */
function Overview({
	connection,
	label,
	endpoints,
	permissions,
	now,
	onIssue,
	onRevoke,
	onDisconnect,
}: {
	connection: ScimConnectionRow;
	label: string;
	endpoints: ScimEndpoints;
	permissions: ScimPermissions;
	now: number;
	onIssue: () => void;
	onRevoke: (target: RevokeTarget) => void;
	onDisconnect: () => void;
}) {
	const t = useTranslations("access.scim.sheet");
	const tReason = useTranslations("access.scim.reason");
	const locale = useLocale();
	const live = liveCredentials(connection).length;
	const issueReason = permissions.issueReason ?? (live >= 2 ? tReason("twoLive") : null);
	const banner = expiryBanner(label, expiryState(connection, now), locale);
	const hint = rotationHint(label, connection.credentials, locale);
	const columns = credentialColumns({
		now,
		locale,
		removeReason: permissions.removeReason,
		onRevoke: (credential) =>
			onRevoke({ connectionId: connection.connectionId, label, credential, onlyLive: credential.live && live === 1 }),
	});

	return (
		<>
			{banner ? (
				<ScimNotice tone={banner.tone} title={banner.title} body={banner.body}>
					<DisabledReason reason={issueReason}>
						<Button size="sm" variant="outline" onClick={onIssue}>
							{t("issueNew")}
						</Button>
					</DisabledReason>
				</ScimNotice>
			) : null}

			<section aria-label={t("settingsFor", { name: label })} className="grid gap-3">
				<SectionHeading level={3} title={t("settingsFor", { name: label })} />
				<dl className="rounded-lg border border-border bg-surface">
					{settingRows(connection, endpoints, locale).map((row) => (
						<Setting key={row.label} term={row.label} aside={row.aside}>
							{row.value === null ? (
								<span className="text-text-secondary">{t("shownOnce")}</span>
							) : (
								<span className="flex items-center gap-2">
									<span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{row.value}</span>
									<CopyButton text={row.value} className="shrink-0" />
								</span>
							)}
						</Setting>
					))}
				</dl>
			</section>

			<section aria-label={t("credentials")} className="grid gap-3">
				<SectionHeading
					level={3}
					title={t("credentials")}
					description={t("credentialsDescription")}
					actions={
						<DisabledReason reason={issueReason}>
							<Button size="sm" variant="outline" onClick={onIssue}>
								{t("issueNew")}
							</Button>
						</DisabledReason>
					}
				/>
				<DataTable
					columns={columns}
					data={connection.credentials.map((credential) => ({ ...credential, id: credential.credentialId }))}
					scrollX
					emptyMessage={t("noCredentials")}
				/>
				{hint ? <ScimNotice tone="status" title={hint.title} body={hint.body} /> : null}
			</section>

			<section aria-label={t("disconnectName", { name: label })} className="rounded-lg border border-border bg-surface">
				<div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 px-4 py-3.5">
					<div className="min-w-0 flex-[1_1_16rem]">
						<p className="text-ui-md font-medium text-text-primary">{t("disconnectName", { name: label })}</p>
						<p className="text-ui-sm text-text-tertiary">{t("disconnectLead", { name: label })}</p>
					</div>
					<DisabledReason reason={permissions.removeReason}>
						<Button size="sm" variant="destructive" onClick={onDisconnect}>
							{t("disconnect")}
						</Button>
					</DisabledReason>
				</div>
			</section>
		</>
	);
}

/** One setting the identity provider is configured with: its name, and its value. */
function Setting({ term, aside, children }: { term: string; aside?: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-1 gap-1 border-b border-border px-4 py-2.5 text-ui-sm last:border-b-0 sm:grid-cols-[200px_minmax(0,1fr)] sm:gap-3">
			<dt className="text-text-secondary">
				{term}
				{aside ? <span className="block text-text-tertiary">{aside}</span> : null}
			</dt>
			<dd className="min-w-0 text-text-primary">{children}</dd>
		</div>
	);
}

/** A credential as the table holds it. */
type CredentialRow = ScimCredentialRow & { id: string };

/** The credentials table's columns. */
function credentialColumns({
	now,
	locale,
	removeReason,
	onRevoke,
}: {
	now: number;
	locale: Locale;
	removeReason: string | null;
	onRevoke: (credential: ScimCredentialRow) => void;
}): ColumnDef<CredentialRow>[] {
	const t = createTranslator({ locale, messages: ACCESS_MESSAGES[locale], namespace: "access.scim.sheet" });
	const day = (iso: string) => formatDate(iso, "date", undefined, dateLocaleFor(locale));
	return [
		{
			id: "credential",
			header: t("col.credential"),
			accessorFn: (row) => row.createdAt,
			cell: ({ row }) => (
				<div className="grid gap-0.5">
					<span className="font-mono text-ui-sm" title={row.original.credentialId}>
						{shortId(row.original.credentialId)}
					</span>
					<span className="text-ui-sm text-text-tertiary">
						{t("issued", { date: day(row.original.createdAt), scopes: scopesPhrase(row.original.scopes, t("allFour")) })}
					</span>
				</div>
			),
		},
		{
			id: "status",
			header: t("col.status"),
			accessorFn: (row) => credentialState(row, now, locale).label,
			cell: ({ row }) => {
				const state = credentialState(row.original, now, locale);
				return <StatusBadge status={state.label} tier={state.tier} label={state.label} />;
			},
		},
		{
			id: "expires",
			header: t("col.expires"),
			accessorFn: (row) => row.revokedAt ?? row.expiresAt,
			cell: ({ row }) =>
				row.original.revokedAt ? t("revokedOn", { date: day(row.original.revokedAt) }) : day(row.original.expiresAt),
		},
		{
			id: "lastUsed",
			header: t("col.lastUsed"),
			accessorFn: (row) => row.lastUsedAt ?? "",
			cell: ({ row }) => (row.original.lastUsedAt ? formatRelative(row.original.lastUsedAt, undefined, dateLocaleFor(locale)) : t("never")),
		},
		{
			id: "actions",
			header: () => <span className="sr-only">{t("col.actions")}</span>,
			enableSorting: false,
			cell: ({ row }) =>
				row.original.live ? (
					<DisabledReason reason={removeReason}>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							aria-label={t("revokeId", { id: row.original.credentialId })}
							onClick={() => onRevoke(row.original)}
						>
							{t("revoke")}
						</Button>
					</DisabledReason>
				) : null,
		},
	];
}

/** `allFour` ("all four scopes"), or the scopes it has. */
function scopesPhrase(scopes: readonly string[], allFour: string): string {
	return scopes.length === 4 ? allFour : scopes.join(", ");
}
