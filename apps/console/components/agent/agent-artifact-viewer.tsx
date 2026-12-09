"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { ChevronLeft, MessageSquarePlus, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { ArtifactSharePopover } from "@/components/agent/artifact-share-popover";
import { GALLERY_EMPTY } from "@/components/agent/gallery-empty";
import type { AgentArtifact } from "@/lib/db/schema";
import { WidgetBody } from "@/components/agent/widgets/widget-card";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { ScrollArea } from "@repo/ui/scroll-area";

/** Fixed row height (px) — matches the live grid so a saved artifact previews at true scale. */
const ROW_H = 88;

/**
 * Read-only view of a saved artifact.
 *
 * Clicking an artifact used to `startThread(name)` — it silently created a chat named after the
 * artifact, or dumped its widgets onto whatever conversation you happened to be in. Opening a
 * thing should never mutate a conversation. So: this previews the artifact's widgets exactly as
 * saved, and every side-effect is an explicit, named button.
 */
export function AgentArtifactViewer({
	artifact,
	hasActiveChat,
	owned = true,
	onBack,
	onAddToChat,
	onOpenInNewChat,
	onDelete,
	deleting = false,
}: {
	artifact: AgentArtifact;
	/** Whether a conversation is open to add this to (otherwise that action is disabled). */
	hasActiveChat: boolean;
	/** False for an artifact shared to you by a teammate — view-only (no add/delete/share). */
	owned?: boolean;
	onBack: () => void;
	onAddToChat: () => Promise<void>;
	onOpenInNewChat: () => Promise<void>;
	/**
	 * REQUESTS the delete — it does not perform one, and it does not wait. The gallery owns the
	 * confirmation and the mutation (#4280); `deleting` is how it says the request is outstanding,
	 * because nothing this component can await covers that window.
	 */
	onDelete: () => void;
	/**
	 * True from the moment the confirmation is raised until the delete has settled (either answer).
	 *
	 * It is a PROP rather than local `busy` state on purpose. Wrapping `onDelete` in `run()` gated
	 * only the microtask that raised the dialog: `busy` was back to `null` before the question was
	 * answered and for the whole time `deleteArtifact()` was in flight, so a second click could
	 * re-open the dialog and fire a second delete, and "Add to this chat" could materialise widgets
	 * from a row that was already going away.
	 */
	deleting?: boolean;
}) {
	const t = useTranslations("agent.viewer");
	const tg = useTranslations("agent.gallery");
	const [busy, setBusy] = useState<null | "add" | "new">(null);
	/** Every side-effect button is off while ANY of them is in flight — the delete included. */
	const gated = busy !== null || deleting;

	/** Run one explicit action, keeping the button in a busy state until it settles. */
	const run = async (kind: "add" | "new", fn: () => Promise<void>) => {
		setBusy(kind);
		try {
			await fn();
		} finally {
			setBusy(null);
		}
	};

	const widgets = artifact.spec.widgets;
	const rows = widgets.reduce(
		(m, w) => Math.max(m, w.position.y + w.size.rowspan),
		0,
	);

	return (
		<div data-testid="artifact-viewer" className="flex h-full min-h-0 flex-col">
			<div className="flex flex-none items-center gap-2 border-b border-border px-3 py-2.5">
				<button
					type="button"
					onClick={onBack}
					className="flex items-center gap-1 rounded-none px-1.5 py-1 text-ui-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
				>
					<ChevronLeft className="h-4 w-4" />
					{tg("title")}
				</button>
				<div className="mx-1 h-4 w-px bg-border" />
				<div
					title={artifact.name}
					className="min-w-0 truncate text-sm font-medium text-foreground"
				>
					{artifact.name}
				</div>
				<span className="flex-none font-mono text-ui-2xs uppercase text-muted-foreground">
					{artifact.kind} · {tg("widgets", { count: widgets.length })}
				</span>

				<div className="ml-auto flex items-center gap-1.5">
					{owned ? (
						<>
							<Button
								size="sm"
								variant="outline"
								className="gap-1.5 rounded-none"
								disabled={!hasActiveChat || gated}
								title={
									hasActiveChat
										? t("addTitle")
										: t("openConversationFirst")
								}
								pending={busy === "add"}
								onClick={() => void run("add", onAddToChat)}
							>
								<Plus className="h-3.5 w-3.5" />
								{busy === "add" ? t("adding") : t("add")}
							</Button>
							<Button
								size="sm"
								variant="outline"
								className="gap-1.5 rounded-none"
								disabled={gated}
								pending={busy === "new"}
								onClick={() => void run("new", onOpenInNewChat)}
							>
								<MessageSquarePlus className="h-3.5 w-3.5" />
								{busy === "new" ? t("opening") : t("openNew")}
							</Button>
							<ArtifactSharePopover artifactId={artifact.id} />
							<Button
								size="icon-sm"
								variant="ghost"
								aria-label={tg("delete", { name: artifact.name })}
								disabled={gated}
								pending={deleting}
								onClick={onDelete}
								className="rounded-none text-muted-foreground hover:bg-muted hover:text-foreground"
							>
								<Trash2 className="h-4 w-4" />
							</Button>
						</>
					) : (
						<span className="font-mono text-ui-2xs uppercase tracking-wide text-muted-foreground">
							{tg("shared")}
						</span>
					)}
				</div>
			</div>

			<ScrollArea className="min-h-0 flex-1">
				<div className="p-5">
					{widgets.length === 0 ? (
						<EmptyState
							className={GALLERY_EMPTY}
							title={t("noWidgets")}
						/>
					) : (
						<div
							className="grid grid-cols-5 gap-2"
							style={{
								gridAutoRows: `${ROW_H}px`,
								minHeight: rows * ROW_H,
							}}
						>
							{widgets.map((w, i) => (
								<div
									key={`${w.title}-${w.position.x}-${w.position.y}-${i}`}
									style={{
										gridColumn: `${w.position.x + 1} / span ${w.size.colspan}`,
										gridRow: `${w.position.y + 1} / span ${w.size.rowspan}`,
									}}
									className="flex min-h-0 flex-col overflow-hidden border border-border bg-background"
								>
									<div className="flex h-7 flex-none items-center border-b border-border px-2">
										<span
											title={w.title}
											className="min-w-0 flex-1 truncate font-mono text-ui-2xs uppercase tracking-wide text-muted-foreground"
										>
											{w.title}
										</span>
									</div>
									<div className="min-h-0 flex-1 overflow-auto">
										<WidgetBody widget={w} />
									</div>
								</div>
							))}
						</div>
					)}
				</div>
			</ScrollArea>
		</div>
	);
}
