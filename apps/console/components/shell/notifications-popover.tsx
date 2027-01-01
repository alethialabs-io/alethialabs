"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Bell } from "lucide-react";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { setStackHidden } from "@repo/ui/notify";
import { useJobNotifications } from "@/hooks/use-job-notifications";
import { useAlertNotifications } from "@/hooks/use-alert-notifications";
import { useSupportNotifications } from "@/hooks/use-support-notifications";
import { useApprovalNotifications } from "@/hooks/use-approval-notifications";
import { useViewer } from "@/components/providers/viewer-provider";
import { useNotificationsMark } from "@/hooks/use-notifications-mark";
import { buildBell } from "@/components/notifications/bell-model";
import { BellPanel } from "@/components/notifications/bell-panel";

/** How far in from the sidebar's left edge the open panel starts, in px (the design's 8). */
const PANEL_INSET = 8;

/**
 * How far above the bell the panel ends, in px. The bell sits 4 px below the profile bar's top
 * border, and the design leaves 7 px between that border and the panel: 4 + 7.
 */
const PANEL_GAP = 11;

/**
 * Notifications bell + popover for the sidebar profile bar. Composes four live feeds — jobs
 * (`useJobNotifications`), support cases (`useSupportNotifications`), open alerts
 * (`useAlertNotifications`) and approvals (`useApprovalNotifications`) — into the bell's model
 * (`components/notifications/bell-model.ts`) and renders it with `BellPanel`, the 2026-12-31 redraw.
 * The dot on the bell is lit by anything unread or any open alert (an open alert keeps it lit until
 * it is resolved on Alerts; Mark all read leaves it). Read state is the person's server read mark
 * (`useNotificationsMark`): Mark all read moves it for every device; opening a row clears that row for
 * the rest of this visit only.
 */
export function NotificationsPopover() {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("shell.notifications");
	const mark = useNotificationsMark();
	const jobs = useJobNotifications(mark.isUnread);
	const support = useSupportNotifications(mark.isUnread);
	const alerts = useAlertNotifications();
	const approvals = useApprovalNotifications(mark.isUnread);
	const viewerId = useViewer().viewer?.id ?? null;

	const model = buildBell({ jobs, support, alerts, approvals });
	const { unreadCount, openAlerts } = model;

	// While the bell is open the toast stack beside it is hidden and its timers wait (SPEC §5.4): the
	// bell holds the durable copy of what the toasts said. Unmounting open must not leave it hidden.
	useEffect(() => () => setStackHidden(false), []);

	// WHERE THE PANEL SITS (the design: 8 px in from the sidebar's left edge, above the profile bar, in
	// the sidebar and in the menu drawer alike). The bell is near the sidebar's right edge, so the panel
	// is aligned to the trigger's start and moved left by the distance from the sidebar's edge. Read at
	// each placement, so a collapsed rail or the drawer gets its own edge.
	const triggerRef = useRef<HTMLButtonElement>(null);
	const alignOffset = useCallback((): number => {
		const trigger = triggerRef.current;
		const rail = trigger?.closest("aside, [role='dialog']");
		if (!trigger || !rail) return 0;
		return PANEL_INSET - (trigger.getBoundingClientRect().left - rail.getBoundingClientRect().left);
	}, []);

	return (
		<Popover onOpenChange={(open) => setStackHidden(open)}>
			<PopoverTrigger
				ref={triggerRef}
				render={
					<Button
						variant="ghost"
						size="icon"
						className="relative h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground data-[popup-open]:bg-accent data-[popup-open]:text-foreground"
					>
						<Bell className="h-4 w-4" />
						{(unreadCount > 0 || openAlerts > 0) && (
							<span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-foreground ring-2 ring-background" />
						)}
						{/* The unread dot is drawn, not spoken, so the count rides in the name — "Notifications, 3
						    unread" — or a screen reader hears the same name with or without anything new (S-13). */}
						<span className="sr-only">
							{openAlerts > 0
								? t("bellAlerts", { count: openAlerts })
								: unreadCount > 0
									? t("bellUnread", { count: unreadCount })
									: t("title")}
						</span>
					</Button>
				}
			/>
			{/* 24rem wide, never wider than a phone; the list inside grows with the window (Δ5). */}
			<PopoverContent
				className="w-[min(24rem,calc(100vw-2rem))] p-0"
				align="start"
				alignOffset={alignOffset}
				side="top"
				sideOffset={PANEL_GAP}
			>
				<BellPanel
					model={model}
					org={org}
					viewerId={viewerId}
					handlers={{
						onMarkAllRead: mark.markAllRead,
						onOpen: mark.markOpened,
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}
