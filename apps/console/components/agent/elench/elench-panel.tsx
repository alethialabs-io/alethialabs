"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Maximize2, Plus, X } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { SHELL_HEADER } from "@/components/shell/shell-metrics";
import type { AgentThread } from "@/lib/db/schema";
import { useElenchStore } from "@/lib/stores/use-elench-store";
import { ElenchConversationSwitcher } from "./elench-conversation-switcher";

/**
 * Docked-panel width — the assistant drawer squeezes the workspace by exactly this much. 392 is
 * the workspace rail's width, so the two docks that can sit on the right edge are the same size.
 */
export const ELENCH_PANEL_W = 392;

/** The faint grayscale dot-grid the panel content sits on. */
const DOT_GRID: CSSProperties = {
	backgroundImage:
		"radial-gradient(circle, color-mix(in oklab, var(--foreground) 7%, transparent) 1px, transparent 1.4px)",
	backgroundSize: "15px 15px",
};

/**
 * The Elench panel chrome — an in-flow docked drawer on the right of the workspace. It is a
 * real flex child of the app shell (not a fixed overlay), so opening it animates its width
 * from 0 and squeezes the main column — the seam border is drawn at the true edge, exactly
 * like the canvas inspector dock. Header: conversation switcher + new-chat + maximize
 * (→ modal) + close. The chat body (with its docked composer) renders on a faint dot-grid.
 */
export function ElenchPanel({
	isOrg,
	threads,
	activeId,
	onSelectThread,
	onNewChat,
	children,
}: {
	isOrg: boolean;
	threads: AgentThread[];
	activeId: string | null;
	onSelectThread: (id: string) => void;
	onNewChat: () => void;
	children: ReactNode;
}) {
	const t = useTranslations("agent.panelShell");
	const maximize = useElenchStore((s) => s.maximize);
	const close = useElenchStore((s) => s.close);

	return (
		// `elench-panel-in` (app/globals.css) grows this from zero width to the width set here.
		<div
			style={{ width: ELENCH_PANEL_W }}
			className="elench-panel-in h-full max-w-full shrink-0 overflow-hidden"
		>
			<div
				role="dialog"
				aria-label={t("label")}
				style={{ width: ELENCH_PANEL_W }}
				className="flex h-full max-w-full flex-col border-l border-border bg-background"
			>
				<header className={`flex ${SHELL_HEADER} flex-none items-center gap-2 border-b border-border px-3.5`}>
					<ElenchConversationSwitcher
						isOrg={isOrg}
						threads={threads}
						activeId={activeId}
						onSelectThread={onSelectThread}
						onNewChat={onNewChat}
					/>
					<div className="ml-auto flex items-center gap-0.5 text-muted-foreground">
						<button
							type="button"
							aria-label={t("newConversation")}
							onClick={onNewChat}
							className="flex size-8 items-center justify-center rounded-none transition-colors hover:bg-muted hover:text-foreground"
						>
							<Plus className="h-4 w-4" />
						</button>
						<button
							type="button"
							aria-label={t("expand")}
							onClick={maximize}
							className="flex size-8 items-center justify-center rounded-none transition-colors hover:bg-muted hover:text-foreground"
						>
							<Maximize2 className="h-4 w-4" />
						</button>
						<button
							type="button"
							aria-label={t("close")}
							onClick={close}
							className="flex size-8 items-center justify-center rounded-none transition-colors hover:bg-muted hover:text-foreground"
						>
							<X className="h-4 w-4" />
						</button>
					</div>
				</header>

				<div className="flex min-h-0 flex-1 flex-col" style={DOT_GRID}>
					{children}
				</div>
			</div>
		</div>
	);
}
