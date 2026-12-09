"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";
import { ConnectorIcon, isThirdPartyMark } from "@/components/connectors/connector-icon";
import { ConnectorAction } from "@/components/connectors/connectors-action";
import { GitHubAppMeta } from "@/components/connectors/github-app-meta";
import { connectorState } from "@/components/connectors/connectors-query";
import { Tooltip, TooltipContent, TooltipTrigger } from "@repo/ui/tooltip";
import { cn } from "@repo/ui/utils";
import { Check } from "lucide-react";
import { useId } from "react";
import { useTranslations } from "next-intl";
import { connectorStateLabel } from "@/components/connectors/connectors-facets";

interface ConnectorCardProps {
	integration: ConnectorWithConnection;
	/** Whether the current member may add/edit connections. */
	canManage: boolean;
	/** Connect (or, for a connected cloud, "add another account"). */
	onConnect: () => void;
	/** Open the manage sheet (connected connectors). */
	onManage: () => void;
	/** Re-run the verification for a failed cloud connector (no credential re-entry). */
	onReverify?: () => void;
	/**
	 * False when this instance isn't configured to support this provider's connect flow — a managed
	 * cloud missing platform creds, or a git provider with no registered OAuth app. The tile then
	 * says "not enabled on this instance" instead of offering a doomed connect.
	 */
	platformConfigured?: boolean;
	/**
	 * False for a cloud this deployment takes no new connection for (`acceptsNewConnections`). Such
	 * a card is on the board only because the organization already has an account on it: it keeps
	 * Manage, offers no Connect, and says why in place of its description. Defaults to true.
	 */
	offered?: boolean;
	isConnecting?: boolean;
	/**
	 * Pick mode, for a caller that lets the person choose a cloud with these cards: a connected,
	 * healthy card becomes a pick target — the whole card selects instead of offering Manage. Off by
	 * default, which is how the connectors page renders it.
	 */
	selectable?: boolean;
	selected?: boolean;
	onSelect?: () => void;
}

/**
 * One connector tile — matches the grayscale `.conn` card in the connectors design:
 * a logo, name + description, a fill/outline status dot, a mono meta row (account
 * count · auth method), and the connector's action (`ConnectorAction`): a viewer who may not manage
 * connections sees a control that would change something disabled, with the reason.
 */
export function ConnectorCard({
	integration,
	canManage,
	onConnect,
	onManage,
	onReverify,
	platformConfigured = true,
	offered = true,
	isConnecting,
	selectable = false,
	selected = false,
	onSelect,
}: ConnectorCardProps) {
	// Ids for the two nodes the pick's accessible DESCRIPTION is built from. See the pick-mode
	// block on the root element below for why a description is needed at all.
	const uid = useId();
	const t = useTranslations("connectors");
	const descId = `${uid}-desc`;
	const metaId = `${uid}-meta`;
	const isConnected = integration.connected;
	// The status wording and the filter bucket both come from `connectorState` — one ladder, so
	// a tile can never say something the Status facet disagrees with.
	const state = connectorState(integration, platformConfigured);
	// "Coming soon" only when NOT already connected. A connector can be marked coming_soon (e.g. DO/Civo
	// lack provisioning templates) yet still have a live account from before — that account must keep
	// its Manage → disconnect path, so a connected one is treated as a normal connection everywhere.
	const isComingSoon = state.health === "coming_soon";
	// A coming-soon card steps its description down one ink tier and keeps its name at full
	// strength; its state label already says "Coming soon" in words. It is NOT a blanket
	// `opacity-50` on the card — that dimmed the `text-foreground` name to 3.6:1 and the
	// `--muted-foreground` copy to 2.3:1, and at α=0.5 over the page background not even pure
	// black reaches 4.5:1 (#4197). The same step-down as `connector-row.tsx`'s `secondaryInk`,
	// because THIS is the view `/[org]/~/connectors` renders by default (`connectors-page.tsx`
	// opens on `card`), so it is the one the audit scores.
	const secondaryInk = isComingSoon ? "text-text-tertiary" : "text-muted-foreground";
	const isGit = integration.category === "git";
	const isCloud = integration.category === "cloud";
	// A managed cloud missing platform creds, or a git provider with no registered OAuth app: a
	// connect can only fail, so the tile is honest about it (self-hosters: see the docs to enable).
	// Read here only to keep such a tile out of pick mode; what it offers is `ConnectorAction`'s.
	const platformUnavailable = state.health === "unavailable";
	const needsReconnection =
		integration.token_health === "expired" ||
		integration.token_health === "refresh_failed";
	const cloudFailed = integration.cloud_health === "failed";
	const cloudTesting = integration.cloud_health === "testing";
	const accountCount = integration.accounts?.length ?? 0;
	// GitHub's org connection is the App installation, which exists whether or not this person linked
	// their own account: an installed App fills the dot as a link does (GIT-G3).
	const showsConnected = isConnected || (integration.github_app !== undefined && state.health === "connected");
	// A connected, healthy card is a pick target in pick mode (the whole card selects).
	const isPick =
		selectable &&
		offered &&
		isConnected &&
		!isComingSoon &&
		!platformUnavailable &&
		!needsReconnection &&
		!cloudFailed &&
		!cloudTesting;

	return (
		// THE PICK IS A CONTROL, NOT A BARE `<div onClick>` (#4625).
		//
		// In pick mode this card WAS operable by pointer only: `onClick` with no `role`, no
		// `tabIndex` and no key handling, and a check indicator that was an `aria-hidden` span.
		// Choosing a cloud is the FIRST REQUIRED STEP of creating a project, so a keyboard or
		// screen-reader user could not create one at all (WCAG 2.1.1). The four pick attributes
		// below sit behind the existing `isPick` predicate deliberately — `isPick` is a
		// six-condition question and a second copy of it in a caller would be the copy that never
		// gets the fix.
		//
		// WHY `role="button"` AND NOT `radio`. A radio needs a `radiogroup` parent, and the picker's
		// container is a `group` — deliberately, because a radio may own no interactive descendants
		// while an UNCONNECTED tile renders a Connect button inside itself, so a container-level
		// `radiogroup` would put every tile under a role its unconnected members cannot take
		// (#4269). `button` + `aria-pressed` says "chosen" and needs no parent role.
		//
		// (The `nested-interactive` half of that argument does NOT apply to the role BELOW, which
		// rides behind `isPick` and so never lands on a tile that offers Connect. Measured: a
		// pick-mode tile has zero interactive descendants — the tooltip trigger renders a plain
		// `<div>` with no role and no tabindex. The `radiogroup` parent is the binding reason.)
		//
		// WHY THE TILE AND NOT A NATIVE `<button>` AROUND IT. `<button>`'s content model is phrasing
		// content and this card's body is flow content (nested layout `<div>`s and a `<p>`); the same
		// JSX also renders the connectors page, where the root hosts real `<button>`s on its other
		// branches. `role="button"` on the existing element is the shape that works for both.
		//
		// WHY `aria-describedby`. `button` is CHILDREN-PRESENTATIONAL in ARIA: the card's body stops
		// being content and collapses into the name. Measured on this tree, a bare `role="button"`
		// computed the name "AWS AWS Amazon Web Services. 1 accountConnected" — one run-on string
		// with the status welded to the account count. Naming the control explicitly and pointing
		// the description at the two nodes that carry the copy and the state gives them back as a
		// description.
		//
		// `data-slot` names the tile as one board row. The page draws no count (#7546 — the catalog
		// is a bounded list), so the e2e specs count these to know a search has been applied and how
		// many connectors it matched.
		<div
			data-slot="connector-card"
			// The GENERAL list-item marker (#7673, components/data-table.tsx); the slot above stays
			// for the connectors specs that already count cards by it.
			data-list-item=""
			onClick={isPick ? onSelect : undefined}
			role={isPick ? "button" : undefined}
			tabIndex={isPick ? 0 : undefined}
			// Icon-only in effect — the visible distinguishing text is the cloud's name, and the
			// verb matches this file's other five controls (Connect / Manage / Re-verify / Reconnect
			// all read "<verb> <connector>"). WCAG 2.5.3 holds: the visible name is a substring.
			aria-label={isPick ? t("card.select", { name: integration.name }) : undefined}
			aria-describedby={isPick ? `${descId} ${metaId}` : undefined}
			// The selected state was carried by border colour ALONE. `aria-pressed` is the same
			// state a screen reader can hear; `aria-checked` would require the radio role above.
			aria-pressed={isPick ? selected : undefined}
			onKeyDown={
				isPick
					? (e) => {
							// Self-activation only. The pick branch renders no interactive descendant
							// today, but a handler that fires on a bubbled key from one later would
							// select the tile while the user was operating something inside it.
							if (e.target !== e.currentTarget) return;
							if (e.key !== "Enter" && e.key !== " ") return;
							// Space scrolls the page otherwise, and a `role="button"` owes BOTH keys
							// (ARIA APG) — Space is the pick affordance the console already uses.
							e.preventDefault();
							onSelect?.();
						}
					: undefined
			}
			className={cn(
				"flex flex-col gap-3 rounded-xl border bg-background p-4 shadow-sm transition-colors",
				isComingSoon
					? "border-border/50"
					: selected
						? "border-foreground ring-1 ring-foreground"
						: "border-border/60 hover:border-border",
				// A sighted keyboard user has to be able to see WHICH cloud is about to be picked,
				// so the whole tile carries the focus ring — the same treatment as the console's
				// other card-shaped pick, `design-project/canvas/inspector/radio-card-group.tsx`.
				isPick &&
					"cursor-pointer focus-visible:outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring",
			)}
		>
			<div className="flex items-start gap-3">
				<div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/40 p-1.5">
					{isGit ? (
						<GitProviderIcon provider={integration.slug} size={22} mono={false} />
					) : (
						<ConnectorIcon
							src={integration.icon_url}
							name={integration.name}
							size={24}
							mono={!isConnected && !isThirdPartyMark(integration.icon_url)}
							canLink={!isPick}
						/>
					)}
				</div>
				<div className="min-w-0 flex-1">
					{/* Two lines, not a wider clamp: at the 280px grid minimum a single truncated line
					    ate the identity of exactly the connectors that need it most — "GitHub Enterprise
					    Contai…", "Amazon ECR (cross-acco…", "Azure Container Registry …". Names longer
					    than two lines still clamp, so the tooltip carries the full name either way. */}
					<Tooltip>
						<TooltipTrigger
							render={
								<div className="line-clamp-2 text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
									{integration.name}
								</div>
							}
						/>
						<TooltipContent className="max-w-[240px]">
							{integration.name}
						</TooltipContent>
					</Tooltip>
					{/* The id is on the description, NOT on the TooltipTrigger above it: base-ui's
					    trigger stamps its own `id` on whatever element it renders (to wire the
					    popup's `aria-describedby`), so an id set there is overwritten. */}
					<p
						id={descId}
						className={cn("mt-0.5 line-clamp-2 text-xs leading-snug", secondaryInk)}
					>
						{offered ? integration.description : t("card.notOffered")}
					</p>
				</div>
				{/* status dot — filled when connected, outline otherwise */}
				<span
					className={cn(
						"mt-1 size-2.5 shrink-0 rounded-full",
						showsConnected
							? "bg-foreground ring-4 ring-muted/60"
							: "border-[1.5px] border-border",
					)}
					aria-hidden
				/>
			</div>

			<div className="mt-auto flex items-start justify-between gap-2 border-t border-border/40 pt-3">
				{/* Wraps rather than truncates. "Verification failed" used to render as
				    "Verification…" on a Hetzner tile — a clipped status is worse than a taller
				    card, because the clipped half is the part that says what went wrong. */}
				<div
					id={metaId}
					className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-ui-2xs leading-tight text-muted-foreground"
				>
					{isCloud && isConnected && (
						<span className="rounded-full border border-border/60 px-1.5 py-0.5">
							{t("card.accounts", { count: accountCount })}
						</span>
					)}
					{integration.scope === "org" && !isCloud && isConnected && (
						<span className="rounded-full border border-border/60 px-1.5 py-0.5">
							{t("card.org")}
						</span>
					)}
					<GitHubAppMeta integration={integration} />
					<span className={cn(state.destructive && "text-destructive")}>
						{connectorStateLabel(t, state.label)}
					</span>
				</div>

				{isPick ? (
					// Pick mode: a radio-style indicator; the whole card is the control. It stays
					// `aria-hidden` on purpose — the card's `aria-pressed` already says whether this
					// cloud is chosen, and a second announcement of the same state is noise.
					<span
						className={cn(
							"grid size-[18px] shrink-0 place-items-center rounded-full border",
							selected
								? "border-foreground bg-foreground text-background"
								: "border-border text-transparent",
						)}
						aria-hidden
					>
						<Check className="size-3" />
					</span>
				) : (
					// Connect / Manage / Reconnect / Re-verify, or nothing: one ladder, shared with
					// the table row (`connectors-action.tsx`).
					<ConnectorAction
						integration={integration}
						state={state}
						canManage={canManage}
						offered={offered}
						isConnecting={isConnecting}
						onConnect={onConnect}
						onManage={onManage}
						onReverify={onReverify}
					/>
				)}
			</div>
		</div>
	);
}
