"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useCallback } from "react";
import { useTranslations } from "next-intl";
import { cn } from "@repo/ui/utils";
import type { DrillId, NavBadge, NavItem } from "./nav-config";

/**
 * The shell's own nav labels, as the builders in `nav-config.ts` write them (in English, because
 * they are also React keys and test anchors). Anything else that renders through `NavRow` — the
 * settings drill's items — arrives already in the interface language and passes through.
 */
const NAV_LABELS = [
	"Overview",
	"Clusters",
	"Jobs",
	"Approvals",
	"Evidence",
	"Connectors",
	"Alerts",
	"Runners",
	"Usage",
	"Support",
	"Settings",
	"Architecture",
	"Environments",
	"Policies",
	"Channels",
	"Activity",
] as const;

type NavLabel = (typeof NAV_LABELS)[number];

/** Narrows a nav label to one of the shell's own. */
function isNavLabel(label: string): label is NavLabel {
	return NAV_LABELS.some((known) => known === label);
}

/** A translator for nav labels and drill titles: the shell's own in the interface language, others as given. */
export function useNavLabel(): (label: string) => string {
	const t = useTranslations("shell.nav");
	return useCallback((label: string) => (isNavLabel(label) ? t(label) : label), [t]);
}

/** The small uppercase Beta/Soon tag shown on the right of a nav row. */
function NavItemBadge({ badge }: { badge: NavBadge }) {
	const t = useTranslations("shell.nav.badge");
	return (
		<span
			className={cn(
				"shrink-0 rounded-full px-1.5 py-px font-mono text-ui-3xs uppercase tracking-wide",
				badge.tone === "beta"
					? "border text-muted-foreground"
					: // The tertiary tier, not an alpha over the secondary one: this badge renders on
						// every route in the shell, so an unnamed fifth ink here is 40 failing routes
						// rather than one (#4309).
						"border border-dashed text-text-tertiary",
			)}
		>
			{t(badge.tone)}
		</span>
	);
}

/**
 * A single sidebar nav row, shared by the main view and the drill sub-views. Renders a
 * `<Link>` for navigable items, a button for click-only drill triggers, and a disabled
 * button for not-yet-built stubs. Drill triggers with an `anchor` navigate (route-owned);
 * those without open the drill in place via `onOpenDrill`.
 */
export function NavRow({
	item,
	active,
	onOpenDrill,
	onClick,
}: {
	item: NavItem;
	active: boolean;
	onOpenDrill?: (id: DrillId) => void;
	/** Intercepts a navigable row's click (e.g. to anchor-scroll on the same page). */
	onClick?: (e: React.MouseEvent) => void;
}) {
	const navLabel = useNavLabel();
	const Icon = item.icon;
	// The active row says so in the accessibility tree, not only in a class. `bg-muted` is how the
	// row LOOKS; `aria-current="page"` is what it IS, and it is the only half a screen reader — or
	// a test — can read. The e2e suite used to match `/(^|\s)bg-muted($|\s)/` on the class
	// attribute, which is a token away from passing on `hover:bg-muted/60` and cannot survive a
	// restyle (#4267).
	const current = active ? "page" : undefined;
	const className = cn(
		"flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-ui-md transition-colors",
		active
			? "bg-muted text-foreground"
			: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
		item.disabled &&
			"cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground",
	);

	const inner = (
		<>
			<Icon className="h-4 w-4 shrink-0 opacity-90" />
			<span className="flex-1 truncate text-left">{navLabel(item.label)}</span>
			{item.badge && <NavItemBadge badge={item.badge} />}
			{item.drill && (
				<ChevronRight className="h-[15px] w-[15px] shrink-0 text-text-tertiary" />
			)}
		</>
	);

	if (item.disabled) {
		return (
			<button type="button" disabled aria-disabled className={className}>
				{inner}
			</button>
		);
	}

	if (item.drill) {
		const drillId = item.drill;
		if (item.anchor) {
			return (
				<Link href={item.anchor} aria-current={current} className={className}>
					{inner}
				</Link>
			);
		}
		return (
			<button type="button" className={className} onClick={() => onOpenDrill?.(drillId)}>
				{inner}
			</button>
		);
	}

	if (!item.href) {
		return (
			<button type="button" disabled aria-disabled className={className}>
				{inner}
			</button>
		);
	}

	return (
		<Link href={item.href} aria-current={current} className={className} onClick={onClick}>
			{inner}
		</Link>
	);
}
