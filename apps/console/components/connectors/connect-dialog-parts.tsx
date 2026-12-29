"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The pieces every connector window is built from (redesign 2026-12-26): one centred `Dialog` with a
// header (the provider's mark, the title, a line under it, Back when the window was reached from the
// Add connection picker), a body that scrolls on its own, and a footer of actions. The connect flows,
// the picker and the manage window all use these, so a cloud's steps, a credential form and the
// GitHub App read as one family whichever page opened them.

import { Button } from "@repo/ui/button";
import { DialogContent, DialogDescription, DialogTitle } from "@repo/ui/dialog";
import { cn } from "@repo/ui/utils";
import { ArrowLeft, BookOpen } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { CONNECTOR_DOCS_BASE } from "@/components/connectors/connector-assets";
import { ConnectorIcon } from "@/components/connectors/connector-icon";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";

/** The clouds with a dedicated connect guide in the docs. */
const GUIDED_CLOUDS: readonly string[] = ["aws", "gcp", "azure", "alibaba", "hetzner"];

/**
 * The docs page for a connector's connect flow: a cloud with its own guide gets it, a git provider
 * the git guide, an api_key provider the pluggable guide, anything else the connectors index.
 */
export function connectorDocsHref(integration: Pick<ConnectorWithConnection, "slug" | "category" | "auth_method">): string {
	const { slug } = integration;
	// Matched before the generic api_key fallback below: Hetzner is api_key-authed.
	if (GUIDED_CLOUDS.includes(slug)) return `${CONNECTOR_DOCS_BASE}/${slug}`;
	if (integration.category === "git") return `${CONNECTOR_DOCS_BASE}/git-providers`;
	if (integration.auth_method === "api_key") return `${CONNECTOR_DOCS_BASE}/pluggable`;
	return CONNECTOR_DOCS_BASE;
}

/** A connector's mark in a hairline square tile, at the tile size given. */
export function ConnectorMark({
	integration,
	size = 36,
}: {
	integration: Pick<ConnectorWithConnection, "slug" | "category" | "icon_url" | "name">;
	size?: number;
}) {
	const inner = Math.round(size * 0.62);
	return (
		<span
			aria-hidden
			style={{ width: size, height: size }}
			className="flex shrink-0 items-center justify-center overflow-hidden rounded-sm border border-border bg-background"
		>
			{integration.category === "git" ? (
				<GitProviderIcon provider={integration.slug} size={inner} />
			) : (
				<ConnectorIcon src={integration.icon_url} name={integration.name} size={inner} />
			)}
		</span>
	);
}

/**
 * The connector windows' popup: centred, 600px wide (680 for the picker), its body scrolling between
 * a fixed header and footer. Its height is capped at 760px as well as by the window, so a long
 * connect flow scrolls inside the body instead of growing past a laptop screen and sitting off-centre.
 * The picker (`wide`) is capped at 600px, the mockup's height at a 764px window, so it sits centred
 * with its list scrolling rather than filling the screen top to bottom (fidelity re-audit CON-4).
 */
export function ConnectDialogContent({
	children,
	wide = false,
	className,
	...props
}: React.ComponentProps<typeof DialogContent> & { wide?: boolean }) {
	return (
		<DialogContent
			{...props}
			className={cn(
				"flex flex-col gap-0 overflow-hidden p-0",
				wide
					? "max-h-[min(calc(100dvh-4rem),600px)] sm:max-w-[680px]"
					: "max-h-[min(calc(100dvh-4rem),760px)] sm:max-w-[600px]",
				className,
			)}
		>
			{children}
		</DialogContent>
	);
}

/** A window's header: Back (when reached from the picker), the mark, the title and the line under it. */
export function ConnectDialogHeader({
	mark,
	title,
	description,
	onBack,
	docsHref,
}: {
	mark?: ReactNode;
	title: string;
	description?: ReactNode;
	/** Back to the picker; absent when the window was opened on its own. */
	onBack?: () => void;
	/** The provider's connect guide, shown as a quiet link at the end of the header. */
	docsHref?: string;
}) {
	const t = useTranslations("connectors.dialog");
	return (
		<div className="flex items-start gap-3 border-b border-border px-6 py-4 pr-12">
			{onBack ? (
				<Button variant="ghost" size="icon-sm" className="-ml-2 shrink-0" aria-label={t("back")} onClick={onBack}>
					<ArrowLeft aria-hidden />
				</Button>
			) : null}
			{mark}
			<div className="min-w-0 flex-1">
				<DialogTitle className="text-ui-lg font-medium leading-snug">{title}</DialogTitle>
				{description ? (
					<DialogDescription className="mt-0.5 text-ui-sm text-text-secondary">{description}</DialogDescription>
				) : null}
			</div>
			{docsHref ? (
				<a
					href={docsHref}
					target="_blank"
					rel="noopener noreferrer"
					className="mt-1 inline-flex shrink-0 items-center gap-1.5 text-ui-sm text-text-secondary transition-colors hover:text-text-primary"
				>
					<BookOpen className="size-3.5" aria-hidden />
					{t("docs")}
				</a>
			) : null}
		</div>
	);
}

/** A window's body: scrolls on its own between the header and the footer. */
export function ConnectDialogBody({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cn("min-h-0 flex-1 overflow-y-auto px-6 py-5", className)}>{children}</div>;
}

/** A window's footer: the actions, a secondary one at the start when given. */
export function ConnectDialogFooter({ start, children }: { start?: ReactNode; children?: ReactNode }) {
	return (
		<div className="flex items-center gap-2 border-t border-border px-6 py-3">
			{start}
			<span className="flex-1" />
			{children}
		</div>
	);
}
