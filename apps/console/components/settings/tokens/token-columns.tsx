"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The service tokens list's two renderings of one row (AGT-L2 design §4; org settings design
// 2026-12-31, Δ2–Δ4): the desktop table's columns, and the phone's stacked item with the same fields.
// The prefix sits under the name (it only tells two tokens apart), each row says when it expires, and
// Edit and Revoke live in the row's menu. Both read the row the keyset page carries; neither holds state.

import type { ColumnDef } from "@tanstack/react-table";
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import type { ServiceTokenListItem } from "@/lib/queries/service-tokens";
import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { StatusBadge } from "@repo/ui/status-badge";
import { MoreHorizontal } from "lucide-react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { scopeWords, TOKEN_STATUS } from "./token-vocab";
import { useRelativeTime } from "@/components/time/relative-time";

/** The `settings.tokens` translator the non-hook column builder is handed. */
export type TokensT = ReturnType<typeof useTranslations<"settings.tokens">>;

/** A token's scopes in words, in the interface language. */
function scopesPhrase(token: ServiceTokenListItem, t: TokensT): string {
	return scopeWords(token.scopes, (scope) => t(`scopes.${scope}.label`));
}

/** What a row's actions do. */
export interface TokenRowActions {
	onEdit: (token: ServiceTokenListItem) => void;
	onRevoke: (token: ServiceTokenListItem) => void;
}

/** The token's projects as one phrase: "All projects", or their names. */
function projectsPhrase(token: ServiceTokenListItem, t: TokensT): string {
	if (token.projects === null) return t("allProjects");
	return token.projects.map((p) => p.name).join(", ") || "—";
}

/** A token's status pill, with its explicit tier. */
function TokenStatus({ token }: { token: ServiceTokenListItem }) {
	const t = useTranslations("settings.tokens");
	const { tier } = TOKEN_STATUS[token.status];
	return <StatusBadge status={token.status} tier={tier} label={t(`status.${token.status}`)} />;
}

/** "Last used": relative, or "Never". */
function lastUsed(token: ServiceTokenListItem, t: TokensT, rel: (at: string) => string): string {
	return token.lastUsedAt ? rel(token.lastUsedAt) : t("never");
}

/** The "Last used" cell: its own component, so it can read the hydration-safe relative time. */
function LastUsedCell({ token }: { token: ServiceTokenListItem }) {
	const t = useTranslations("settings.tokens");
	const rel = useRelativeTime();
	return <>{lastUsed(token, t, rel)}</>;
}

/**
 * The row's menu: Edit, then Revoke behind a rule, for an active token only — a revoked or expired one
 * has nothing to change, so its row has no menu (as before the redesign).
 */
function RowActions({ token, actions }: { token: ServiceTokenListItem; actions: TokenRowActions }) {
	const t = useTranslations("settings.tokens");
	if (token.status !== "active") return null;
	return (
		<div className="flex justify-end">
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button variant="ghost" size="icon-sm" aria-label={t("rowMenuLabel", { name: token.name })}>
							<MoreHorizontal aria-hidden />
						</Button>
					}
				/>
				<DropdownMenuContent align="end" className="min-w-40">
					<DropdownMenuItem onSelect={() => actions.onEdit(token)}>{t("edit")}</DropdownMenuItem>
					<DropdownMenuSeparator />
					<DropdownMenuItem variant="destructive" onSelect={() => actions.onRevoke(token)}>
						{t("revoke")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/**
 * When the token stops working: its expiry date, or "Never". The date is rendered in UTC, which reads
 * no clock, so the server's render and the browser's agree; a revoked token keeps the expiry it had.
 */
export function useExpiresText(): (token: Pick<ServiceTokenListItem, "expiresAt">) => string {
	const t = useTranslations("settings.tokens");
	const locale = useFormatLocale();
	return (token) => (token.expiresAt ? formatDate(token.expiresAt, "date", "UTC", locale) : t("never"));
}

/** The "Expires" cell. */
function ExpiresCell({ token }: { token: ServiceTokenListItem }) {
	const expires = useExpiresText();
	return <span className="whitespace-nowrap text-text-secondary">{expires(token)}</span>;
}

/** The token's name, with its prefix under it in mono: the prefix tells two tokens apart, nothing more. */
function NameCell({ token }: { token: ServiceTokenListItem }) {
	return (
		<span className="grid min-w-0 gap-0.5">
			<span className="whitespace-normal break-words font-medium text-text-primary">{token.name}</span>
			<span className="block max-w-44 truncate font-mono text-ui-xs text-text-tertiary" title={`${token.tokenPrefix}…`}>
				{token.tokenPrefix}…
			</span>
		</span>
	);
}

/** The environments a token deploys to without a person, one per line, or "None". */
function AutoApproveCell({ token }: { token: ServiceTokenListItem }) {
	const t = useTranslations("settings.tokens");
	if (token.autoApproveEnvironments.length === 0) return <span className="text-text-tertiary">{t("none")}</span>;
	return (
		<ul className="grid gap-0.5 whitespace-normal">
			{token.autoApproveEnvironments.map((env) => (
				<li key={env.id} className="font-mono text-ui-sm text-text-primary">
					{env.projectName} / {env.name}
				</li>
			))}
		</ul>
	);
}

/**
 * Lets a cell's text wrap. Table cells default to `whitespace-nowrap` and the table's wrapper clips
 * its overflow, so the widest text once pushed the row's actions past the clipped edge at a laptop
 * width: they rendered but could not be clicked (#7713). The free-text columns wrap instead, so the
 * table fits its container; the headers stay on one line.
 */
function Wraps({ children }: { children: ReactNode }) {
	return <span className="whitespace-normal">{children}</span>;
}

/** The desktop table's columns. */
export function buildTokenColumns(
	actions: TokenRowActions,
	t: TokensT,
): ColumnDef<ServiceTokenListItem>[] {
	return [
		{ id: "name", header: t("columns.name"), cell: ({ row }) => <NameCell token={row.original} /> },
		{ id: "scopes", header: t("columns.scopes"), cell: ({ row }) => <Wraps>{scopesPhrase(row.original, t)}</Wraps> },
		{ id: "projects", header: t("columns.projects"), cell: ({ row }) => <Wraps>{projectsPhrase(row.original, t)}</Wraps> },
		{ id: "autoApprove", header: t("columns.autoApprove"), cell: ({ row }) => <AutoApproveCell token={row.original} /> },
		{
			id: "lastUsed",
			header: t("columns.lastUsed"),
			cell: ({ row }) => <span className="whitespace-nowrap text-text-secondary"><LastUsedCell token={row.original} /></span>,
		},
		{ id: "expires", header: t("columns.expires"), cell: ({ row }) => <ExpiresCell token={row.original} /> },
		{ id: "status", header: t("columns.status"), cell: ({ row }) => <TokenStatus token={row.original} /> },
		{
			id: "actions",
			header: () => <span className="sr-only">{t("columns.actions")}</span>,
			cell: ({ row }) => <RowActions token={row.original} actions={actions} />,
		},
	];
}

/** The phone's stacked list: the same fields as the table, one item per token. */
export function TokenStackedList({ rows, actions }: { rows: readonly ServiceTokenListItem[]; actions: TokenRowActions }) {
	const t = useTranslations("settings.tokens");
	const rel = useRelativeTime();
	const expires = useExpiresText();
	return (
		<ul aria-label={t("listLabel")} className="divide-y divide-border rounded-sm border border-border">
			{rows.map((token) => (
				<li key={token.id} className="grid gap-1 px-3 py-3 text-ui-sm">
					<div className="flex items-center justify-between gap-2">
						<span className="truncate text-ui-md font-medium text-text-primary">{token.name}</span>
						<span className="flex shrink-0 items-center gap-1">
							<TokenStatus token={token} />
							<RowActions token={token} actions={actions} />
						</span>
					</div>
					<span className="font-mono text-text-secondary">{token.tokenPrefix}…</span>
					<span className="text-text-secondary">
						{scopesPhrase(token, t)} · {projectsPhrase(token, t)}
					</span>
					<span className="text-text-secondary">
						{t("stackedAutoApprove", {
							environments: token.autoApproveEnvironments.length
								? token.autoApproveEnvironments.map((env) => `${env.projectName} / ${env.name}`).join(", ")
								: t("noneLower"),
						})}
					</span>
					<span className="text-text-tertiary">
						{t("stackedLastUsed", { when: lastUsed(token, t, rel) })} · {t("stackedExpires", { when: expires(token) })}
					</span>
				</li>
			))}
		</ul>
	);
}
