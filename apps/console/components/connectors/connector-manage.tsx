"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The manage window (redesign 2026-12-26): what the Connectors page opens for a row, a centred
// window like the connect flows — never a right-hand sheet. Two kinds:
//
//   · a catalogue connector — a cloud's accounts (rename, re-verify, re-run setup, classification,
//     disconnect), GitHub's App and the person's own link, a GitLab/Bitbucket bot credential, or a
//     stored credential's classification and disconnect;
//   · one of the viewer's own agent grants — what it can do, where, since when, and disconnect.
//
// A viewer who may not manage connections reads the same window: every control that would change
// something is drawn disabled with the reason, and one line at the top says so. Agents are the
// exception: a grant is the viewer's own, so it stays theirs to disconnect.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate, formatRecentDate } from "@repo/format";
import { Alert, AlertDescription, AlertTitle } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Form, FormControl, FormField, FormItem, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { Check, MoreHorizontal, Pencil, Plus, Power, RefreshCw, RotateCcw, Tags, Unlink, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import type { CloudAccount, ConnectorWithConnection } from "@/app/server/actions/connectors";
import { renameCloudAccount } from "@/app/server/actions/identities";
import { AgentIcon } from "@/components/agents/agent-icon";
import { ClassificationChips } from "@/components/classification/classification-chips";
import { ClassificationControl } from "@/components/classification/classification-control";
import {
	ConnectDialogBody,
	ConnectDialogFooter,
	ConnectDialogHeader,
	ConnectorMark,
} from "@/components/connectors/connect-dialog-parts";
import { type ConnectorsT, stateBadge } from "@/components/connectors/connections-copy";
import { type ConnectionState, agentGrantOf } from "@/components/connectors/connections";
import { acceptsNewConnections } from "@/components/connectors/connectors-query";
import { connectorKeys } from "@/components/connectors/connectors-board";
import { GitBotCredentialSection } from "@/components/connectors/git-bot-credential-section";
import { GitHubAppSetup } from "@/components/connectors/github-app-setup";
import { GitHubAccountSection, GitHubAppSection, GitHubAppSheetFooter } from "@/components/connectors/github-app-sheet";
import { MANAGE_DENIED_REASON } from "@/components/errors/manage-gate";
import { FormRootError } from "@/components/forms/form-root-error";
import type { ConnectedAgent } from "@/lib/agents/grants";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { AgentScope } from "@/lib/approvals/types";
import { useAssignmentsForKind } from "@/lib/query/use-classification-query";
import { useDisplayZone, useRelativeTime } from "@/components/time/relative-time";
import { useFormatLocale } from "@/components/i18n/primitive-words";

/** A cloud account's status as a connection state, for its badge. */
const ACCOUNT_STATE: Record<CloudAccount["status"], ConnectionState> = {
	connected: "ok",
	degraded: "limited",
	testing: "verifying",
	failed: "failed",
};

/** The rename form's schema: the same two limits the server applies (`renameCloudAccount`). */
const renameSchema = (t: ConnectorsT) =>
	z.object({
		name: z.string().trim().min(1, t("detail.nameEmpty")).max(120, t("detail.nameTooLong")),
	});

type RenameValues = z.infer<ReturnType<typeof renameSchema>>;

/**
 * The inline form that renames one cloud account. Save is pending while the rename runs; a refusal
 * about the name lands under the field and any other in the form's own error line. It closes itself
 * once the rename has succeeded, or at once when the name was not changed.
 */
function AccountRenameForm({ account, onDone }: { account: CloudAccount; onDone: () => void }) {
	const t = useTranslations("connectors");
	const schema = useMemo(() => renameSchema(t), [t]);
	const form = useForm<RenameValues>({ resolver: zodResolver(schema), defaultValues: { name: account.name } });
	const rename = useActionMutation(renameCloudAccount, {
		invalidates: connectorKeys(),
		form: { instance: form, fields: ["name"] },
		// The form closes onto the new name.
		outcome: { on: "screen" },
		onSuccess: onDone,
	});

	/** Sends the new name, or just closes the form when it is the name the account already has. */
	const submit = form.handleSubmit((values) => {
		if (values.name === account.name) {
			onDone();
			return;
		}
		rename.submit({ identityId: account.identityId, name: values.name });
	});

	return (
		<Form {...form}>
			<form onSubmit={submit} noValidate className="min-w-0 flex-1 space-y-1.5">
				<FormField
					control={form.control}
					name="name"
					render={({ field }) => (
						<FormItem className="space-y-1.5">
							<div className="flex items-center gap-2">
								<FormControl>
									<Input
										{...field}
										className="h-8 text-ui-md"
										aria-label={t("detail.accountName")}
										autoComplete="off"
										autoFocus
										disabled={rename.isPending}
										onKeyDown={(event) => {
											// Esc ends the rename, not the window.
											if (event.key === "Escape") {
												event.stopPropagation();
												onDone();
											}
										}}
									/>
								</FormControl>
								<Button
									type="submit"
									size="icon-sm"
									variant="ghost"
									aria-label={rename.isPending ? t("detail.renaming") : t("detail.saveName")}
									pending={rename.isPending}
								>
									<Check aria-hidden />
								</Button>
								<Button
									type="button"
									size="icon-sm"
									variant="ghost"
									aria-label={t("detail.cancelRename")}
									disabled={rename.isPending}
									onClick={onDone}
								>
									<X aria-hidden />
								</Button>
							</div>
							<FormMessage className="text-ui-2xs" />
						</FormItem>
					)}
				/>
				<FormRootError form={form} />
			</form>
		</Form>
	);
}

/** A project the viewer can see, as the manage window names it (`orpc.workspace.projects`). */
export interface ManageProject {
	id: string;
	project_name: string;
	/** The cloud account it deploys through, for that account's "Used by". */
	cloud_identity_id?: string | null;
}

/** What the connector manage window can ask the page to do. */
export interface ManageConnectorActions {
	/** Add another account to a cloud, or connect a connector that is not connected. */
	onConnect: () => void;
	/** The GitHub App install (or install on another account). */
	onInstallGitHub: () => void;
	/** Open the disconnect confirmation for the connector, or for one cloud account. */
	onDisconnect: (accountId: string | null) => void;
	/** Re-verify one cloud account; resolves when it settles. */
	onReverify: (identityId: string) => Promise<void>;
	/** Re-run one account's keyless setup. */
	onResetup: (account: CloudAccount) => void;
	onClose: () => void;
}

/**
 * Whether re-running the account's setup is a fix worth offering: its trust predates this
 * organization's own subject, or its last verification failed (a deleted role or missing
 * permissions is repaired by the same command; connectors redesign A offers it on every failure).
 */
function needsSetupAgain(account: CloudAccount): boolean {
	return account.needsResetup === true || account.status === "failed" || (account.missingPermissions?.length ?? 0) > 0;
}

/**
 * The failing account's callout sentence, in plain words. The provider's own error (an STS message,
 * say) is kept for the person who needs it, behind "Show the error", not printed as the explanation.
 */
function failureSentence(t: ConnectorsT, account: CloudAccount): string {
	const n = account.missingPermissions?.length ?? 0;
	if (n > 0) return t("detail.failMissing", { n });
	if (account.status !== "failed" && account.needsResetup) return t("detail.failResetup");
	return t("detail.failSignIn");
}

/** The "last checked" line an account's block carries (see {@link lastCheckPhrase}). */
export type LastCheckLine = {
	/** `verified {when}` for a healthy account; `checked {when}` for a failing or degraded one. */
	checked: "verified" | "checkedAt";
	/**
	 * Only on a failing or degraded account: when it last PASSED (`lastPassed`, read from
	 * `passedAt`), or `neverPassed` when no passing check is on record.
	 */
	passed?: "lastPassed" | "neverPassed";
};

/** A past, parseable ISO time, or null: a time ahead of the reader's clock is not printed. */
function pastTime(iso: string | undefined, now: number): string | null {
	if (!iso) return null;
	const at = new Date(iso).getTime();
	return Number.isFinite(at) && at <= now ? iso : null;
}

/**
 * Which "last checked" line an account's block carries, from its state, `testedAt` (its last
 * verification, passed or not) and `passedAt` (its last PASSING verification). A healthy account
 * says when it was verified, in one phrase; a failing or degraded one says when it was checked and
 * when it last passed ("never passed" when nothing passed), never "verified" beside VERIFICATION
 * FAILED (fidelity re-audit CON-2). None while it is being verified, and none for a check time in
 * the future: a clock or a seed ahead of the reader printed "verified in almost 10 years" (fidelity
 * re-audit 3). A last-passed time in the future is left out the same way.
 */
export function lastCheckPhrase(
	account: Pick<CloudAccount, "status" | "testedAt" | "passedAt">,
	now: number = Date.now(),
): LastCheckLine | null {
	if (!pastTime(account.testedAt, now)) return null;
	if (account.status === "connected") return { checked: "verified" };
	if (account.status !== "failed" && account.status !== "degraded") return null;
	if (!account.passedAt) return { checked: "checkedAt", passed: "neverPassed" };
	return pastTime(account.passedAt, now) ? { checked: "checkedAt", passed: "lastPassed" } : { checked: "checkedAt" };
}

/** One cloud account's actions menu (connectors redesign A: Rename, Re-verify, Re-run setup, Disconnect). */
function AccountMenu({
	account,
	canManage,
	reverifying,
	onRename,
	onReverify,
	onClassify,
	actions,
}: {
	account: CloudAccount;
	canManage: boolean;
	reverifying: boolean;
	onRename: () => void;
	onReverify: () => void;
	/** Shows the account's classification picker in its block. */
	onClassify: () => void;
	actions: ManageConnectorActions;
}) {
	const t = useTranslations("connectors");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={t("detail.accountMenu", { name: account.name })}
						pending={reverifying}
					>
						<MoreHorizontal aria-hidden />
					</Button>
				}
			/>
			<DropdownMenuContent align="end">
				<DropdownMenuItem disabled={!canManage} onSelect={onRename}>
					<Pencil aria-hidden />
					{t("detail.renameItem")}
				</DropdownMenuItem>
				<DropdownMenuItem disabled={!canManage || account.status === "testing"} onSelect={onReverify}>
					<RefreshCw aria-hidden />
					{t("row.reverify")}
				</DropdownMenuItem>
				<DropdownMenuItem disabled={!canManage} onSelect={onClassify}>
					<Tags aria-hidden />
					{t("detail.classifyItem")}
				</DropdownMenuItem>
				{needsSetupAgain(account) ? (
					<DropdownMenuItem disabled={!canManage} onSelect={() => actions.onResetup(account)}>
						<RotateCcw aria-hidden />
						{t("detail.resetup")}
					</DropdownMenuItem>
				) : null}
				<DropdownMenuSeparator />
				<DropdownMenuItem variant="destructive" disabled={!canManage} onSelect={() => actions.onDisconnect(account.identityId)}>
					<Unlink aria-hidden />
					{t("row.disconnect")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * One cloud account in the manage window (connectors redesign A, `.acct`): its name and, only when it
 * is not healthy, its state; then the account id, the role it signs in through, who added it and when
 * Alethia last verified it, and the projects that use it. A failing account carries its error, the
 * permissions it lacks, and Re-verify / Re-run setup in place.
 */
function AccountRow({
	account,
	highlighted,
	canManage,
	actions,
	classes,
	usedBy,
}: {
	account: CloudAccount;
	highlighted: boolean;
	canManage: boolean;
	actions: ManageConnectorActions;
	classes: Parameters<typeof ClassificationControl>[0]["initialAssignments"];
	/** The names of the projects (that the viewer can see) deploying through this account; null while unknown. */
	usedBy: readonly string[] | null;
}) {
	const t = useTranslations("connectors");
	const rel = useRelativeTime();
	const hydrated = useHydrated();
	const zone = useDisplayZone();
	const locale = useFormatLocale();
	const [editing, setEditing] = useState(false);
	const [reverifying, setReverifying] = useState(false);
	const [classifying, setClassifying] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const denied = canManage ? null : MANAGE_DENIED_REASON;
	const badge = stateBadge(t, ACCOUNT_STATE[account.status]);
	const unhealthy = account.status === "failed" || account.status === "degraded" || account.needsResetup === true;
	const resetup = needsSetupAgain(account);

	// `?account=` names this one: bring it into view once.
	useEffect(() => {
		if (highlighted) ref.current?.scrollIntoView({ block: "nearest" });
	}, [highlighted]);

	/** Re-verifies this account, its menu showing pending until it settles. */
	const reverify = async () => {
		setReverifying(true);
		try {
			await actions.onReverify(account.identityId);
		} finally {
			setReverifying(false);
		}
	};

	const who = account.added?.by ? (account.added.by.self ? t("added.you") : account.added.by.name) : null;
	const addedAt = account.added?.at ?? account.createdAt ?? null;
	const added = addedAt
		? who
			? t("detail.addedBy", { who, date: formatRecentDate(addedAt, "date", undefined, zone, locale) })
			: t("detail.addedOn", { date: formatRecentDate(addedAt, "date", undefined, zone, locale) })
		: null;
	// Read against the browser's clock (the function's default `now`, as `rel` reads it), so only
	// after hydration: the server and the first client render both leave the phrase out.
	const line = hydrated ? lastCheckPhrase(account) : null;
	const checked = line && account.testedAt ? t(`detail.${line.checked}`, { when: rel(account.testedAt) }) : null;
	const passed =
		line?.passed === "lastPassed" && account.passedAt
			? t("detail.lastPassed", { when: rel(account.passedAt) })
			: line?.passed === "neverPassed"
				? t("detail.neverPassed")
				: null;
	const facts = [added, checked, passed].filter((f): f is string => f !== null);

	return (
		<div
			ref={ref}
			data-account={account.identityId}
			className={cn(
				"space-y-2 rounded-md border border-border px-3.5 py-3",
				highlighted && "border-border-strong bg-muted/40",
			)}
		>
			{editing ? (
				<AccountRenameForm account={account} onDone={() => setEditing(false)} />
			) : (
				<div className="flex items-center gap-2">
					<span className="min-w-0 truncate text-ui-lg font-medium text-text-primary">{account.name}</span>
					{badge ? <StatusBadge status={account.status} tier={badge.tier} label={badge.label} /> : null}
					<span className="flex-1" />
					<AccountMenu
						account={account}
						canManage={canManage}
						reverifying={reverifying}
						onRename={() => setEditing(true)}
						onReverify={() => void reverify()}
						onClassify={() => setClassifying(true)}
						actions={actions}
					/>
				</div>
			)}
			<div className="space-y-1 text-ui-xs">
				{account.label ? <div className="truncate font-mono text-text-primary">{account.label}</div> : null}
				{account.setup?.roleArn ? (
					<div className="truncate font-mono text-text-secondary" title={account.setup.roleArn}>
						{account.setup.roleArn}
					</div>
				) : null}
				{facts.length > 0 ? <div className="text-text-secondary">{facts.join(" · ")}</div> : null}
				{usedBy !== null ? (
					<div className="text-text-secondary">
						{usedBy.length > 0 ? (
							<>
								{t("detail.usedBy")} <span className="text-text-primary">{usedBy.join(", ")}</span>
							</>
						) : (
							t("detail.usedByNone")
						)}
					</div>
				) : null}
				{/* Classification shows as its chips when the account has any; the picker joins them only
				    once "Classify" is chosen from the account's menu (connectors redesign A has no
				    standing tag control in the block). */}
				{classifying ? (
					<ClassificationControl
						kind="cloud_identity"
						id={account.identityId}
						canEdit={canManage}
						initialAssignments={classes}
						compact
						label={account.name}
					/>
				) : (
					<ClassificationChips kind="cloud_identity" id={account.identityId} initialAssignments={classes} />
				)}
			</div>
			{unhealthy ? (
				<div role="alert" className="space-y-2 rounded-md border border-border-strong bg-muted/40 px-3 py-2.5">
					<p className="text-ui-sm font-medium text-text-primary">{badge?.label ?? t("detail.failTitle")}</p>
					<p className="text-ui-sm leading-relaxed text-text-secondary">{failureSentence(t, account)}</p>
					{(account.missingPermissions?.length ?? 0) > 0 ? (
						<div className="space-y-1.5">
							<ul className="flex flex-wrap gap-1.5">
								{account.missingPermissions?.map((perm) => (
									<li
										key={perm}
										className="rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-ui-2xs text-text-primary"
									>
										{perm}
									</li>
								))}
							</ul>
						</div>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<DisabledReason reason={denied}>
							<Button
								size="sm"
								variant="outline"
								title={t("detail.reverifyTitle", { name: account.name })}
								aria-label={
									reverifying
										? t("detail.reverifyingLabel", { name: account.name })
										: t("detail.reverifyLabel", { name: account.name })
								}
								pending={reverifying}
								disabled={account.status === "testing"}
								onClick={() => void reverify()}
							>
								<RefreshCw aria-hidden />
								{t("row.reverify")}
							</Button>
						</DisabledReason>
						{/* Re-running the setup recreates the role with every permission and this
						    organization's own subject: the fix for each of these failures. */}
						{resetup ? (
							<DisabledReason reason={denied}>
								<Button
									size="sm"
									variant="ghost"
									title={t("detail.resetupTitle", { name: account.name })}
									aria-label={t("detail.resetupLabel", { name: account.name })}
									data-slot="account-resetup"
									onClick={() => actions.onResetup(account)}
								>
									<RotateCcw aria-hidden />
									{t("detail.resetup")}
								</Button>
							</DisabledReason>
						) : null}
					</div>
					{account.lastError ? (
						<details className="text-ui-xs text-text-secondary">
							<summary className="cursor-pointer select-none">{t("detail.showError")}</summary>
							<p className="mt-1 break-words font-mono text-text-secondary">{account.lastError}</p>
						</details>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** The manage window of one catalogue connector. */
function ManageConnectorView({
	integration,
	canManage,
	offered,
	accountId,
	orgName,
	projects,
	actions,
}: {
	integration: ConnectorWithConnection;
	canManage: boolean;
	/** Whether a new connection is accepted for it here (`acceptsNewConnections`). */
	offered: boolean;
	/** The account `?account=` names, outlined and scrolled to. */
	accountId: string | null;
	orgName: string;
	/** The projects the viewer can see, for each account's "Used by"; undefined while they load. */
	projects: readonly ManageProject[] | undefined;
	actions: ManageConnectorActions;
}) {
	const t = useTranslations("connectors");
	const denied = canManage ? null : MANAGE_DENIED_REASON;
	const isCloud = integration.category === "cloud";
	const isGit = integration.category === "git";
	const accounts = integration.accounts ?? [];
	const { data: classMap = {} } = useAssignmentsForKind(
		"cloud_identity",
		accounts.map((a) => a.identityId),
	);
	const githubApp =
		integration.github_app && integration.github_app.kind !== "not_configured" ? integration.github_app : null;

	let footer: React.ReactNode = null;
	let start: React.ReactNode = null;
	const close = (
		<Button variant="ghost" onClick={actions.onClose}>
			{t("dialog.close")}
		</Button>
	);
	// Each account's projects: the ones that deploy through it (`cloud_identity_id`).
	const usedByOf = (identityId: string): readonly string[] | null =>
		projects ? projects.filter((p) => p.cloud_identity_id === identityId).map((p) => p.project_name) : null;
	if (githubApp) {
		footer = <GitHubAppSheetFooter app={githubApp} denied={denied} onInstall={actions.onInstallGitHub} />;
	} else if (isCloud && accounts.length > 0) {
		// "+ Add another account" on the left, Close on the right (connectors redesign A).
		start = offered ? (
			<DisabledReason reason={denied}>
				<Button variant="outline" size="sm" onClick={actions.onConnect}>
					<Plus aria-hidden />
					{t("detail.addAccount")}
				</Button>
			</DisabledReason>
		) : null;
	} else if (!integration.connected) {
		footer = offered ? (
			<DisabledReason reason={denied}>
				<Button onClick={actions.onConnect}>{t("start.connectNamed", { name: integration.name })}</Button>
			</DisabledReason>
		) : null;
	} else if (!isCloud) {
		// Disconnect on the left, Close on the right (connectors redesign A).
		start = (
			<DisabledReason reason={denied}>
				<Button variant="destructive" size="sm" onClick={() => actions.onDisconnect(null)}>
					<Unlink aria-hidden />
					{t("detail.disconnect", { name: integration.name })}
				</Button>
			</DisabledReason>
		);
	}

	return (
		<>
			<ConnectDialogHeader
				mark={<ConnectorMark integration={integration} />}
				title={integration.name}
				description={
					isCloud && accounts.length > 0
						? t("detail.headerAccounts", { n: accounts.length, org: orgName })
						: integration.connected
							? integration.slug === "gitlab" || integration.slug === "bitbucket"
								? t("detail.headerPersonal")
								: t("detail.headerShared", { org: orgName })
							: undefined
				}
			/>
			<ConnectDialogBody className="space-y-6">
				{!offered ? (
					<p role="note" data-slot="connector-not-offered" className="text-ui-sm leading-relaxed text-text-secondary">
						{t("detail.notOffered", { name: integration.name })}
					</p>
				) : null}
				{!canManage ? (
					<p role="note" data-slot="connector-read-only" className="text-ui-sm leading-relaxed text-text-secondary">
						{t("detail.readOnly")} {MANAGE_DENIED_REASON}
					</p>
				) : null}

				{/* GIT-G8: on a self-hosted instance, creating its GitHub App. Draws nothing on hosted. */}
				{integration.github_app ? <GitHubAppSetup appMissing={integration.github_app.kind === "not_configured"} /> : null}

				{githubApp ? (
					<>
						<GitHubAppSection app={githubApp} />
						<GitHubAccountSection integration={integration} denied={denied} onDisconnect={() => actions.onDisconnect(null)} />
					</>
				) : null}

				{/* GitLab and Bitbucket: the org's bot credential, from which ArgoCD's read tokens are minted
				    in-cluster (#9434) — a different thing from the person's own OAuth link. */}
				{isGit && (integration.slug === "gitlab" || integration.slug === "bitbucket") && integration.git_bots ? (
					<GitBotCredentialSection provider={integration.slug} credentials={integration.git_bots} denied={denied} />
				) : null}

				{/* Every configured account, including one that failed: this is the only place it can be
				    re-verified or removed. */}
				{isCloud && accounts.length > 0 ? (
					<section className="space-y-3">
						<SectionHeading level={3} title={t("detail.accounts")} />
						<div className="space-y-2">
							{accounts.map((account) => (
								<AccountRow
									key={account.identityId}
									account={account}
									highlighted={account.identityId === accountId}
									canManage={canManage}
									actions={actions}
									classes={classMap[account.identityId]}
									usedBy={usedByOf(account.identityId)}
								/>
							))}
						</div>
					</section>
				) : null}

				{integration.connected && !isCloud && integration.credential_id ? (
					<section className="space-y-2">
						<SectionHeading level={3} title={t("detail.classification")} />
						<ClassificationControl kind="connector_credential" id={integration.credential_id} canEdit={canManage} />
					</section>
				) : null}
			</ConnectDialogBody>
			{githubApp ? (
				<ConnectDialogFooter start={close}>{footer}</ConnectDialogFooter>
			) : (
				<ConnectDialogFooter start={start}>
					{close}
					{footer}
				</ConnectDialogFooter>
			)}
		</>
	);
}

/** The scopes in the order the window lists them. */
const SCOPE_ORDER: readonly AgentScope[] = ["read", "design", "plan", "apply", "destroy"];

/** The manage window of one of the viewer's own agent grants. */
function ManageAgentView({
	grant,
	paused,
	orgName,
	orgSlug,
	projectNames,
	onDisconnect,
	onClose,
}: {
	grant: ConnectedAgent;
	/** The organization's agent access is off. */
	paused: boolean;
	orgName: string;
	orgSlug: string;
	/** Project id → name, for the projects the grant names. */
	projectNames: ReadonlyMap<string, string>;
	onDisconnect: () => void;
	onClose: () => void;
}) {
	const t = useTranslations("connectors");
	const app = grant.identity.app;
	const name = grant.identity.name;
	const scopes = SCOPE_ORDER.filter((scope) => grant.scopes.includes(scope));
	return (
		<>
			<ConnectDialogHeader
				mark={
					<span className="flex size-9 shrink-0 items-center justify-center rounded-sm border border-border bg-background">
						<AgentIcon mark={app?.mark ?? null} icon={app ? null : grant.identity.icon} name={name} size={22} decorative />
					</span>
				}
				title={name}
				description={grant.identity.host ?? undefined}
			/>
			<ConnectDialogBody className="space-y-6">
				{paused ? (
					<Alert role="status">
						<Power aria-hidden />
						<AlertTitle>{t("manage.paused", { org: orgName })}</AlertTitle>
						<AlertDescription>
							<p>{t("manage.pausedBody")}</p>
							<Button variant="outline" size="sm" className="mt-2" nativeButton={false} render={<a href={`/${orgSlug}/~/settings/agents`} />}>
								{t("manage.agentSettings")}
							</Button>
						</AlertDescription>
					</Alert>
				) : null}

				<section className="space-y-3">
					<SectionHeading level={3} title={t("manage.can")} />
					<ul className="space-y-2">
						{scopes.map((scope) => (
							<li key={scope} className="text-ui-md leading-snug">
								<span className="text-text-primary">{t(`scopes.${scope}.label`)}</span>
								<span className="text-text-secondary"> · {t(`scopes.${scope}.detail`)}</span>
							</li>
						))}
					</ul>
				</section>

				<section className="space-y-3">
					<SectionHeading level={3} title={t("manage.projects")} />
					{grant.projectIds === null ? (
						<p className="text-ui-md text-text-primary">{t("manage.allProjects")}</p>
					) : (
						<ul className="space-y-1">
							{grant.projectIds.map((id) => (
								<li key={id} className="font-mono text-ui-sm text-text-primary">
									{projectNames.get(id) ?? t("manage.unknownProject")}
								</li>
							))}
						</ul>
					)}
				</section>

				<dl className="space-y-3 text-ui-md">
					<div className="space-y-0.5">
						<dt className="text-text-secondary">{t("manage.connected")}</dt>
						<dd className="text-text-primary">{formatDate(grant.connectedAt)}</dd>
					</div>
					<div className="space-y-0.5">
						<dt className="text-text-secondary">{t("manage.identity")}</dt>
						<dd className="min-w-0 break-all font-mono text-ui-sm text-text-primary">{grant.clientId}</dd>
						<dd className="text-ui-sm text-text-secondary">{grant.verified ? t("manage.verified") : t("manage.notVerified")}</dd>
					</div>
				</dl>

				<p className="text-ui-sm leading-relaxed text-text-secondary">{t("manage.change", { name })}</p>
			</ConnectDialogBody>
			<ConnectDialogFooter
				start={
					<Button variant="ghost" onClick={onClose}>
						{t("dialog.close")}
					</Button>
				}
			>
				<Button variant="destructive" onClick={onDisconnect}>
					<Unlink aria-hidden />
					{t("manage.disconnect")}
				</Button>
			</ConnectDialogFooter>
		</>
	);
}

/** The agents read's answer, as the manage host takes it. */
interface AgentsRead {
	connected: ConnectedAgent[];
	agentAccessEnabled: boolean;
}

/**
 * The manage window for whatever `?connector=` names: an agent grant (`agent:<grant>`) or a
 * catalogue connector. A name that matches nothing — a grant disconnected elsewhere, a connector this
 * deployment no longer lists — says so in the window rather than opening empty.
 */
export function ConnectorManageView({
	manageKey,
	integration,
	accountId,
	canManage,
	offeredClouds,
	agents,
	agentsPending,
	projects,
	orgName,
	orgSlug,
	actions,
}: {
	manageKey: string;
	integration: ConnectorWithConnection | undefined;
	accountId: string | null;
	canManage: boolean;
	offeredClouds: readonly string[];
	agents: AgentsRead | undefined;
	agentsPending: boolean;
	projects: readonly ManageProject[] | undefined;
	orgName: string;
	orgSlug: string;
	actions: ManageConnectorActions;
}) {
	const t = useTranslations("connectors");
	const projectNames = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.project_name])), [projects]);
	const grantId = agentGrantOf(manageKey);
	if (grantId !== null) {
		if (agentsPending) {
			return <ConnectDialogHeader title={t("groups.agents")} />;
		}
		const grant = agents?.connected.find((g) => g.grantId === grantId);
		if (grant) {
			return (
				<ManageAgentView
					grant={grant}
					paused={agents ? !agents.agentAccessEnabled : false}
					orgName={orgName}
					orgSlug={orgSlug}
					projectNames={projectNames}
					onDisconnect={() => actions.onDisconnect(null)}
					onClose={actions.onClose}
				/>
			);
		}
	} else if (integration) {
		return (
			<ManageConnectorView
				integration={integration}
				canManage={canManage}
				offered={acceptsNewConnections(integration, offeredClouds)}
				accountId={accountId}
				orgName={orgName}
				projects={projects}
				actions={actions}
			/>
		);
	}
	return (
		<>
			<ConnectDialogHeader title={t("manage.agentGone")} />
			<ConnectDialogFooter>
				<Button variant="outline" onClick={actions.onClose}>
					{t("dialog.close")}
				</Button>
			</ConnectDialogFooter>
		</>
	);
}
