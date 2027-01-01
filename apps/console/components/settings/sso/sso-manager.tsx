"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › SINGLE SIGN-ON › IDENTITY PROVIDERS, as the signed-off design draws it (org settings
// design 2026-12-31, Δ1): the organization's providers as one bounded table — Provider, Protocol,
// Email domain, Status — with each detail shown once, in the modal that edits it.
//
// - "Connected" or "Pending domain": one word per state, on the page and in the modal.
// - A manager's row has a menu (Test connection, Edit provider, Remove provider); a pending row also
//   has Verify domain, which opens the DNS record in its own modal.
// - A viewer without `member:manage_members` gets no menu and no Connect provider. Clicking a row
//   opens the same provider modal read-only, so the stored details stay readable.
// - BOUNDED, NOT PAGED (LST-9, `list-standard/sso.json`): at most `SSO_PROVIDERS_MAX` (20) providers,
//   so no paging, no list footer and no filter bar. The read keeps its filter input, so the CLI's
//   `sso list` is unaffected; the page asks for the pristine list only.
// - Connect provider sits in the section heading; with no provider the empty state carries it, so it
//   is shown once.
//
// Every write goes through the same server actions as before, each gated on `member:manage_members`
// on the server; a provider another admin registers, edits, verifies or removes arrives as an `access`
// hint (lib/query/topics.ts) that invalidates `sso.*` — no poll.

import { useQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowUpRight, KeyRound, MoreHorizontal, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { deleteSsoProvider, type SsoBootstrap, type SsoProviderRow } from "@/app/server/actions/sso";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
import { ENFORCEMENT_ANCHOR, IDENTITY_PROVIDERS_ANCHOR } from "@/components/settings/sso-policy/sso-policy-copy";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { ssoReadKeys, useSsoProvidersQuery } from "@/lib/query/use-sso-query";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { ProviderDialog } from "./provider-dialog";
import { SsoNoAccess } from "./sso-no-access";
import { TestConnectionDialog } from "./test-connection-dialog";
import { useSsoVerifyTarget } from "./verify-target";
import { VerifyDomainDialog } from "./verify-domain-dialog";

/** The CLI reference for registering a provider from a terminal. */
const SSO_CLI_DOCS = "/docs/reference/cli/access#alethia-sso-create";

/** The `access.sso.manager` translator the column builder is handed. */
type ManagerT = ReturnType<typeof useTranslations<"access.sso.manager">>;

/** What a manager's row can do. */
interface ProviderRowActions {
	onTest: (provider: SsoProviderRow) => void;
	onEdit: (provider: SsoProviderRow) => void;
	onRemove: (provider: SsoProviderRow) => void;
	onVerify: (provider: SsoProviderRow) => void;
}

/** The protocol as people read it: "SAML" / "OIDC", never the stored "saml". */
function protocolLabel(p: SsoProviderRow, t: ManagerT): string {
	if (p.type === "saml") return "SAML";
	if (p.type === "oidc") return "OIDC";
	return t("misconfigured");
}

/**
 * A manager's row actions: Verify domain on a pending row, then the row menu. Clicks stay in this
 * cell, so pressing them never reads as a click on the row.
 */
function RowActions({ provider: p, actions }: { provider: SsoProviderRow; actions: ProviderRowActions }) {
	const t = useTranslations("access.sso.manager");
	return (
		<div className="flex items-center justify-end gap-2">
			{p.domainVerified ? null : (
				<Button
					size="sm"
					variant="outline"
					aria-label={t("verifyDomainFor", { name: p.providerId })}
					onClick={() => actions.onVerify(p)}
				>
					{t("verifyDomain")}
				</Button>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button variant="ghost" size="icon-sm" aria-label={t("rowMenuLabel", { name: p.providerId })}>
							<MoreHorizontal aria-hidden />
						</Button>
					}
				/>
				<DropdownMenuContent align="end" className="min-w-44">
					<DropdownMenuItem onSelect={() => actions.onTest(p)}>{t("testConnection")}</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => actions.onEdit(p)}>{t("editProvider")}</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem variant="destructive" onSelect={() => actions.onRemove(p)}>
						{t("removeProvider")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** The table's columns; the actions column only for a viewer who manages providers. */
function buildColumns(t: ManagerT, actions: ProviderRowActions | null): ColumnDef<SsoProviderRow>[] {
	const columns: ColumnDef<SsoProviderRow>[] = [
		{
			id: "provider",
			header: t("columns.provider"),
			cell: ({ row }) => <span className="font-mono text-ui-md text-text-primary">{row.original.providerId}</span>,
		},
		{
			id: "protocol",
			header: t("columns.protocol"),
			cell: ({ row }) => <span className="text-ui-sm text-text-primary">{protocolLabel(row.original, t)}</span>,
		},
		{
			id: "domain",
			header: t("columns.domain"),
			cell: ({ row }) => <span className="font-mono text-ui-sm text-text-secondary">{row.original.domain}</span>,
		},
		{
			id: "status",
			header: t("columns.status"),
			// Domain verification is what gates sign-in, so it reads through the shared status device.
			cell: ({ row }) =>
				row.original.domainVerified ? (
					<StatusBadge status="connected" tier="active" label={t("connected")} />
				) : (
					<StatusBadge status="pending" tier="pending" label={t("pendingDomain")} />
				),
		},
	];
	if (actions) {
		columns.push({
			id: "actions",
			header: () => <span className="sr-only">{t("columns.actions")}</span>,
			cell: ({ row }) => <RowActions provider={row.original} actions={actions} />,
		});
	}
	return columns;
}

/**
 * The Identity providers section (#6129; org settings design 2026-12-31, Δ1): its heading, the table,
 * and the modals it opens. `bootstrap` is the route's server answer; the same read stays live here
 * (`sso.bootstrap`, hydrated by the route), so a permission change while the page is open re-decides
 * what the viewer may press.
 */
export function SsoManager({ bootstrap: initial }: { bootstrap: SsoBootstrap }) {
	const t = useTranslations("access.sso.manager");
	const tPage = useTranslations("access.ssoPage");
	const bootQuery = useQuery(orpc.sso.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const bootstrap = bootQuery.data ?? initial;
	const { canManage, slug, origin } = bootstrap;

	// The pristine list — the key the route prefetches, so the first paint carries the rows.
	const providersQuery = useSsoProvidersQuery();
	const providers = providersQuery.data;

	const [editorOpen, setEditorOpen] = useState(false);
	const [editing, setEditing] = useState<SsoProviderRow | null>(null);
	const [testing, setTesting] = useState<SsoProviderRow | null>(null);
	const [verifying, setVerifying] = useState<SsoProviderRow | null>(null);
	const [deleting, setDeleting] = useState<SsoProviderRow | null>(null);
	// The name the confirmation is RENDERING, which outlives `deleting` by one close.
	const [deletingName, setDeletingName] = useState("");

	// "Verify the domain" in the Enforcement section asks for a provider's Verify domain modal; it opens
	// for a pending provider this viewer may verify, and closing it clears the request.
	const verifyTarget = useSsoVerifyTarget((s) => s.id);
	const clearVerifyTarget = useSsoVerifyTarget((s) => s.clear);
	const requested =
		canManage && verifyTarget !== null
			? (providers?.find((p) => p.id === verifyTarget && !p.domainVerified) ?? null)
			: null;
	const verifyShown = verifying ?? requested;

	// Whether removing the provider being confirmed would remove the LAST verified one while single
	// sign-on is enforced (#8650): known before Confirm from the Enforcement section's read, so the
	// dialog blocks it with the enterprise module's own sentence. The server's provider guard still
	// refuses under the provider lock; a stale page gets that refusal as the error toast.
	const enforcement = useQuery(orpc.ssoEnforcement.state.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const lastVerified =
		deleting !== null &&
		deleting.domainVerified &&
		enforcement.data?.enforced === true &&
		enforcement.data.verifiedProviders <= 1;

	const removal = useActionMutation(deleteSsoProvider, {
		invalidates: ssoReadKeys(),
		// The row leaves the table.
		outcome: { on: "screen" },
	});

	const columns = useMemo(
		() =>
			buildColumns(
				t,
				canManage
					? {
							onTest: setTesting,
							onEdit: (p) => {
								setEditing(p);
								setEditorOpen(true);
							},
							onRemove: (p) => {
								setDeletingName(p.providerId);
								setDeleting(p);
							},
							onVerify: setVerifying,
						}
					: null,
			),
		[t, canManage],
	);

	/** Opens the provider modal empty, to connect a new identity provider. */
	function connect() {
		setEditing(null);
		setEditorOpen(true);
	}

	// Refused while the page is open (a viewer whose `member:view` went away): the no-access render,
	// never an empty list or a failure.
	const refused =
		readRefusalOf(bootQuery.error) === "forbidden" || readRefusalOf(providersQuery.error) === "forbidden";
	if (refused) return <SsoNoAccess />;

	const empty = providers !== undefined && providers.length === 0;
	const connectButton = canManage ? (
		<Button size="sm" onClick={connect}>
			<Plus aria-hidden className="size-3.5" />
			{t("connect")}
		</Button>
	) : null;

	return (
		<section
			id={IDENTITY_PROVIDERS_ANCHOR}
			aria-label={tPage("identityProviders")}
			className="scroll-mt-4 space-y-3"
			data-slot="sso-providers"
		>
			{/* With no provider the empty state carries Connect provider, so it is shown once. */}
			<SectionHeading title={tPage("identityProviders")} actions={empty ? undefined : connectButton} />

			{providersQuery.isError && providers === undefined ? (
				// A failed read is not an empty list (B4).
				<RegionError
					title={t("loadFailedTitle")}
					description={t("loadFailedDescription")}
					onRetry={() => void providersQuery.refetch()}
				/>
			) : empty ? (
				<EmptyState
					className="border border-border bg-surface"
					icon={<KeyRound />}
					level={3}
					title={t("emptyTitle")}
					description={t("emptyDescription")}
					action={
						connectButton ? (
							<div className="grid justify-items-center gap-3">
								{connectButton}
								{/* The terminal form of the same registration (the CLI shares the write, #8317). The
								    command itself lives in the docs: a console page does not quote one (#10094). */}
								<Button
									variant="link"
									size="sm"
									nativeButton={false}
									render={<a href={SSO_CLI_DOCS} target="_blank" rel="noopener noreferrer" />}
								>
									{t("emptyCli")}
									<ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
								</Button>
							</div>
						) : undefined
					}
				/>
			) : (
				<DataTable
					columns={columns}
					data={providers ?? []}
					query={providersQuery}
					skeletonRows={1}
					scrollX
					// A viewer who cannot manage providers opens the same modal read-only.
					onRowClick={
						canManage
							? undefined
							: (p) => {
									setEditing(p);
									setEditorOpen(true);
								}
					}
				/>
			)}

			<ProviderDialog
				open={editorOpen}
				onOpenChange={setEditorOpen}
				provider={editing}
				canManage={canManage}
				origin={origin}
				slug={slug}
			/>
			<TestConnectionDialog provider={testing} onClose={() => setTesting(null)} />
			<VerifyDomainDialog
				provider={verifyShown}
				onClose={() => {
					setVerifying(null);
					clearVerifyTarget();
				}}
			/>

			{/* The console's one confirmation (R6 E-21): it names the provider, stays open while the
			    removal runs and closes once it has succeeded. */}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => {
					if (!o) setDeleting(null);
				}}
				title={t("removeTitle", { name: deletingName })}
				description={t("removeDescription")}
				confirmLabel={t("removeConfirm")}
				pendingLabel={t("removing")}
				// Rung 2 of the confirmation ladder (#10094): members who sign in through this provider
				// lose their way in, so its name is typed before the removal can be confirmed.
				severity={{ level: "typed", subject: deletingName }}
				gate={
					lastVerified ? (
						<div
							className="space-y-2 rounded-md border border-border bg-surface px-4 py-3"
							data-slot="sso-last-verified"
						>
							<p className="text-ui-md font-medium text-text-primary">{t("cantRemoveYet")}</p>
							<p className="text-ui-sm text-text-secondary">{t("lastVerified")}</p>
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									setDeleting(null);
									document.getElementById(ENFORCEMENT_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" });
								}}
							>
								{t("goToEnforcement")}
							</Button>
						</div>
					) : undefined
				}
				blocked={lastVerified}
				mutation={removal}
				variables={deleting ? { id: deleting.id } : null}
			/>
		</section>
	);
}
