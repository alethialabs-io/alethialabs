"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections table (redesign 2026-12-26, direction A "Your connections"). One row per
// connection — each cloud account its own row — under quiet group rows: Clouds, Source, Agents and
// Optional. The rows arrive in list order from the server (kind, attention first, provider, account),
// so a group row is drawn wherever the group changes; nothing is re-sorted here.
//
// What a row does NOT carry, on purpose: no "Connected" word beside a dot, no account-count pill, no
// Org-wide pill, no description. A healthy row's State cell is empty; only a state that wants a person
// says anything.

import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { useHydrated } from "@repo/ui/use-hydrated";
import { cn } from "@repo/ui/utils";
import { MoreHorizontal } from "lucide-react";
import { useTranslations } from "next-intl";
import { Fragment, type ReactNode } from "react";
import { AgentIcon } from "@/components/agents/agent-icon";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { type ConnectorsT, stateBadge } from "@/components/connectors/connections-copy";
import {
	type ConnectionGroup,
	type ConnectionRow,
	type ConnectionState,
	connectionGroupOf,
} from "@/components/connectors/connections";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";
import { useRelativeTime } from "@/components/time/relative-time";

/** The Added column is hidden below this width; the table keeps its other four columns. */
const ADDED_COLUMN = "hidden min-[1180px]:table-cell";

/** A connection's mark: the agent catalogue's, a git provider's, or the connector's catalogue icon. */
function ConnectionMark({ row, size = 18 }: { row: ConnectionRow; size?: number }) {
	if (row.kind === "agents") {
		return <AgentIcon mark={row.agentMark} icon={row.agentIcon} name={row.title} size={size} decorative />;
	}
	if (row.kind === "source") return <GitProviderIcon provider={row.slug} size={size} />;
	return <ConnectorIcon src={row.iconUrl} name={row.title} size={size} />;
}

/** The widest relative time the Added cell prints, so its slot is that wide before the clock is read. */
const RELATIVE_SIZER = "less than a minute ago";

/** "You · 3 days ago", "Maria · 3 days ago", "3 days ago", or nothing when neither is known. */
function addedText(t: ConnectorsT, who: string | null, when: string | null): string {
	if (who && when) return t("added.byWhen", { who, when });
	return who ?? when ?? "";
}

/**
 * A row's Added cell. Who added it is the same on the server and in the browser, so it renders at
 * once; how long ago is read against the browser's clock only after hydration. Read during the
 * server render, a connection added seconds earlier crosses a boundary ("less than a minute ago" →
 * "1 minute ago") before the browser hydrates, the texts disagree, and React throws the page's
 * server HTML away (#418 — the release gate's org sweep caught it on /connectors). Until then an
 * invisible sizer holds the width the text will take, so the column does not move when it arrives.
 */
function AddedCell({ row }: { row: ConnectionRow }) {
	const rel = useRelativeTime();
	const t = useTranslations("connectors");
	const hydrated = useHydrated();
	const who = row.added.by ? (row.added.by.self ? t("added.you") : row.added.by.name) : null;
	if (!row.added.at) return <>{addedText(t, who, null)}</>;
	const when = hydrated ? rel(row.added.at) : null;
	return (
		<span className="inline-grid whitespace-nowrap">
			<span aria-hidden className="invisible col-start-1 row-start-1">
				{addedText(t, who, RELATIVE_SIZER)}
			</span>
			<time dateTime={row.added.at} className="col-start-1 row-start-1">
				{addedText(t, who, when)}
			</time>
		</span>
	);
}

/** What a row's menu may offer; the page decides which apply to the viewer. */
export interface RowActions {
	onManage: (row: ConnectionRow) => void;
	/** Re-verify a cloud account; absent when the viewer may not. */
	onReverify?: (row: ConnectionRow) => void;
	/** Reconnect an expired git link, or install the GitHub App; absent when not offered. */
	onReconnect?: (row: ConnectionRow) => void;
	/** Disconnect; absent when the viewer may not disconnect this row. */
	onDisconnect?: (row: ConnectionRow) => void;
}

/** One row's actions menu. */
function RowMenu({ row, actions }: { row: ConnectionRow; actions: RowActions }) {
	const t = useTranslations("connectors");
	const label = row.name ? `${row.title} ${row.name}` : row.title;
	const reconnectLabel = row.state === "not_installed" ? t("row.install") : t("row.reconnect");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button variant="ghost" size="icon-sm" aria-label={t("row.menu", { name: label })}>
						<MoreHorizontal aria-hidden />
					</Button>
				}
			/>
			<DropdownMenuContent align="end" className="min-w-44">
				<DropdownMenuItem onSelect={() => actions.onManage(row)}>{t("row.manage")}</DropdownMenuItem>
				{actions.onReverify ? (
					<DropdownMenuItem disabled={row.state === "verifying"} onSelect={() => actions.onReverify?.(row)}>
						{t("row.reverify")}
					</DropdownMenuItem>
				) : null}
				{actions.onReconnect ? (
					<DropdownMenuItem onSelect={() => actions.onReconnect?.(row)}>{reconnectLabel}</DropdownMenuItem>
				) : null}
				{actions.onDisconnect ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive" onSelect={() => actions.onDisconnect?.(row)}>
							{t("row.disconnect")}
						</DropdownMenuItem>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** A group's quiet header row: its name, and for Agents the line that says they are personal. */
function GroupRow({ group }: { group: ConnectionGroup }) {
	const t = useTranslations("connectors");
	return (
		<TableRow data-slot="connection-group" className="hover:bg-transparent">
			<TableHead
				scope="rowgroup"
				colSpan={5}
				className="h-[34px] bg-muted/30 px-4 text-ui-xs font-medium uppercase tracking-wide text-text-tertiary"
			>
				{t(`groups.${group}`)}
				{group === "agents" ? (
					<span className="ml-2 font-normal normal-case tracking-normal">· {t("groups.agentsNote")}</span>
				) : null}
			</TableHead>
		</TableRow>
	);
}

interface ConnectionsTableProps {
	rows: readonly ConnectionRow[];
	actions: (row: ConnectionRow) => RowActions;
	/** Rows whose state is being checked right now (a re-verify in flight): drawn as Verifying. */
	pendingIds: ReadonlySet<string>;
	/** The row `?account=` names, outlined. */
	highlightId?: string | null;
	/** Drawn after the last row (the list footer). */
	footer?: ReactNode;
}

/** The connections table: grouped rows, each opening its manage window from its name button. */
export function ConnectionsTable({ rows, actions, pendingIds, highlightId, footer }: ConnectionsTableProps) {
	const t = useTranslations("connectors");
	return (
		<div className="overflow-hidden rounded-md border border-border">
			{/* `table-fixed`, so the widths below bind and the cells' `truncate` truncates. In the default
			    automatic layout a long name or identifier widened the table past its container, whose
			    `overflow-x: clip` then cut off the last column: at 1280px the row menus sat outside the
			    viewport, where nobody could click them. */}
			<Table className="table-fixed">
				<TableHeader>
					<TableRow className="hover:bg-transparent">
						<TableHead className="w-[38%]">{t("columns.connection")}</TableHead>
						<TableHead>{t("columns.identifier")}</TableHead>
						<TableHead className={cn(ADDED_COLUMN, "w-32")}>{t("columns.added")}</TableHead>
						<TableHead className="w-40">{t("columns.state")}</TableHead>
						<TableHead className="w-12">
							<span className="sr-only">{t("columns.actions")}</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row, index) => {
						const group = connectionGroupOf(row.kind);
						const before = index > 0 ? rows[index - 1] : undefined;
						const header = before === undefined || connectionGroupOf(before.kind) !== group ? <GroupRow group={group} /> : null;
						const state: ConnectionState = pendingIds.has(row.id) ? "verifying" : row.state;
						const badge = stateBadge(t, state);
						const rowActions = actions(row);
						return (
							<Fragment key={row.id}>
								{header}
								<TableRow
									data-list-item
									data-connection={row.id}
									data-state={state}
									className={cn(
										"h-[52px]",
										highlightId === row.id && "bg-muted/60 outline outline-1 -outline-offset-1 outline-border-strong",
									)}
								>
									<TableCell className="py-2">
										<div className="flex min-w-0 items-center gap-3">
											<span
												aria-hidden
												className="flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-background"
											>
												<ConnectionMark row={row} />
											</span>
											<button
												type="button"
												className="min-w-0 truncate text-left text-ui-md outline-none focus-visible:underline"
												onClick={() => rowActions.onManage(row)}
											>
												<span className="font-medium text-text-primary">{row.title}</span>
												{row.name ? (
													<>
														{" "}
														<span className="ml-1 text-text-secondary">{row.name}</span>
													</>
												) : null}
											</button>
										</div>
									</TableCell>
									<TableCell className="truncate py-2 font-mono text-ui-sm text-text-secondary">
										{row.identifier}
										{row.personalLink ? (
											<span className="ml-2 font-sans text-text-tertiary">· {t("row.yourLink")}</span>
										) : null}
									</TableCell>
									<TableCell className={cn(ADDED_COLUMN, "py-2 text-ui-sm text-text-secondary")}>
										<AddedCell row={row} />
									</TableCell>
									<TableCell className="py-2">
										{badge ? <StatusBadge status={state} tier={badge.tier} label={badge.label} /> : null}
									</TableCell>
									<TableCell className="py-2 text-right">
										<RowMenu row={row} actions={rowActions} />
									</TableCell>
								</TableRow>
							</Fragment>
						);
					})}
				</TableBody>
			</Table>
			{footer}
		</div>
	);
}

/** The table's skeleton rows: the same columns, a group row, then `rows` 52px rows. */
export function ConnectionsTableSkeleton({ groups = [3, 2] }: { groups?: readonly number[] }) {
	return (
		<div className="overflow-hidden rounded-md border border-border">
			<Table className="table-fixed">
				<TableHeader>
					<TableRow className="hover:bg-transparent">
						<TableHead className="w-[38%]">
							<Skeleton className="h-3 w-20" />
						</TableHead>
						<TableHead>
							<Skeleton className="h-3 w-16" />
						</TableHead>
						<TableHead className={cn(ADDED_COLUMN, "w-32")}>
							<Skeleton className="h-3 w-12" />
						</TableHead>
						<TableHead className="w-40">
							<Skeleton className="h-3 w-10" />
						</TableHead>
						<TableHead className="w-12" />
					</TableRow>
				</TableHeader>
				<TableBody>
					{groups.map((count, g) => (
						<Fragment key={g}>
							<TableRow className="hover:bg-transparent">
								<TableCell colSpan={5} className="h-[34px] bg-muted/30 py-0">
									<Skeleton className="h-3 w-14" />
								</TableCell>
							</TableRow>
							{Array.from({ length: count }, (_, i) => (
								<TableRow key={i} className="h-[52px] hover:bg-transparent">
									<TableCell className="py-2">
										<div className="flex items-center gap-3">
											<Skeleton className="size-7 shrink-0 rounded-sm" />
											<Skeleton className="h-4 w-40" />
										</div>
									</TableCell>
									<TableCell className="py-2">
										<Skeleton className="h-3.5 w-28" />
									</TableCell>
									<TableCell className={cn(ADDED_COLUMN, "py-2")}>
										<Skeleton className="h-3.5 w-24" />
									</TableCell>
									<TableCell className="py-2" />
									<TableCell className="py-2 text-right">
										<Skeleton className="ml-auto size-8 rounded-sm" />
									</TableCell>
								</TableRow>
							))}
						</Fragment>
					))}
				</TableBody>
			</Table>
		</div>
	);
}
