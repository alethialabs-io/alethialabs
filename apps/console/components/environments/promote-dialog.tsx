"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Promote one environment's structural design changes onto another. Shows a live diff preview
// (adds/updates/removes) and an opt-in for applying removals, then queues the gated promotion.
//
// The preview is the `environments.promotionPreview` GET procedure (#6120, ADR 0005 D1) — a cached
// query keyed by the pair and the removals choice, so flipping back to a pair already seen paints at
// once — and the promotion is `promoteEnvironment` through `useActionMutation` (ADR 0005 D4).

import { useQuery } from "@tanstack/react-query";
import { ArrowRight, MinusCircle, PencilLine, PlusCircle } from "lucide-react";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { promoteEnvironment } from "@/app/server/actions/promotions";
import { RegionError } from "@repo/ui/region-error";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { ComponentChange } from "@/types/jsonb.types";
import { MarkLoader } from "@repo/brand/loader";
import { Button } from "@repo/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { ScrollArea } from "@repo/ui/scroll-area";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";
import { Switch } from "@repo/ui/switch";

interface EnvOption {
	id: string;
	name: string;
	stage: string;
}

const OP_ICON = {
	CREATE: PlusCircle,
	UPDATE: PencilLine,
	DELETE: MinusCircle,
} as const;

/** The identity of one promotion request: the pair and the removals choice. */
function requestKey(sourceId: string, targetId: string, includeRemovals: boolean): string {
	return `${sourceId}|${targetId}|${includeRemovals}`;
}

/** Dialog to promote `source` → `target` within a project. */
export function PromoteDialog({
	open,
	onOpenChange,
	projectId,
	envs,
	onPromoted,
}: {
	open: boolean;
	onOpenChange: (v: boolean) => void;
	projectId: string;
	envs: EnvOption[];
	onPromoted: () => void | Promise<void>;
}) {
	const t = useTranslations("environments.promote");
	const tOp = useTranslations("environments.promotion.op");
	const sourceLabelId = useId();
	const targetLabelId = useId();
	const removalsLabelId = useId();
	const removalsDescId = useId();
	const [sourceId, setSourceId] = useState("");
	const [targetId, setTargetId] = useState("");
	const [includeRemovals, setIncludeRemovals] = useState(false);
	const request = requestKey(sourceId, targetId, includeRemovals);

	// The diff preview for the chosen pair; asked only while the dialog is open on two distinct envs.
	const pairChosen = open && !!sourceId && !!targetId && sourceId !== targetId;
	const preview = useQuery({
		...orpc.environments.promotionPreview.queryOptions({
			input: { projectId, sourceId, targetId, includeRemovals },
		}),
		enabled: pairChosen,
	});
	const diff = pairChosen ? (preview.data?.diff ?? null) : null;
	const previewing = pairChosen && preview.isPending;
	const previewFailed = pairChosen && preview.isError;

	const shown = diff?.changes.filter(
		(c) => c.op !== "DELETE" || includeRemovals,
	);
	const nothingToDo = !!diff && (shown?.length ?? 0) === 0;
	// What the preview is comparing, for the line under the loader: the two environments by name,
	// and whether removals are counted.
	const envName = (id: string): string => envs.find((e) => e.id === id)?.name ?? id;
	const previewFacts = t(includeRemovals ? "computingFactsRemovals" : "computingFacts", {
		source: envName(sourceId),
		target: envName(targetId),
	});

	const promote = useActionMutation(promoteEnvironment, {
		// A promotion writes the target's design and records itself: the page's read (the promotions
		// history, the active-promotion panel, the consistency matrix) shows both.
		invalidates: [orpc.environments.key()],
		outcome: { on: "elsewhere", say: () => t("queued") },
		// A refusal the user can act on stays in the dialog (below), where the pair can be changed and
		// Promote pressed again — handed here so it is not ALSO toasted.
		onRefusal: () => {},
		onSuccess: () => {
			handleOpenChange(false);
			void onPromoted();
		},
	});
	const submitting = promote.isPending;

	/** Forwards an open/close to the caller, and drops a shown refusal when the dialog closes. */
	function handleOpenChange(v: boolean) {
		if (!v) promote.reset();
		onOpenChange(v);
	}

	// The sentence of a refusal `promoteEnvironment` answered (#5454), shown beside the button that
	// was pressed — and only while the pair and the removals choice are still the request it answered.
	// That request is the mutation's own VARIABLES, not this render's selection: a pair changed while
	// the promotion was in flight must not inherit a refusal meant for the pair that was sent.
	const refusalId = useId();
	const failure = promote.error?.error;
	const sent = promote.variables;
	const refusal =
		failure &&
		(failure.kind === "conflict" || failure.kind === "not-found" || failure.kind === "forbidden") &&
		sent &&
		requestKey(sent.sourceEnvId, sent.targetEnvId, sent.includeRemovals ?? false) === request
			? failure.message
			: null;

	/** Sends the promotion for the chosen pair (a pending one is never sent twice). */
	function submit() {
		if (!sourceId || !targetId || submitting) return;
		promote.mutate({ projectId, sourceEnvId: sourceId, targetEnvId: targetId, includeRemovals });
	}

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>
						{t("description")}
					</DialogDescription>
				</DialogHeader>

				<div className="flex items-end gap-2">
					<div className="flex-1 space-y-1.5">
						{/* The label carries an id and the trigger points at it: base-ui's Select renders a
						    button, and a `<label>` that neither wraps it nor names it in `htmlFor` names
						    nothing at all. */}
						<label id={sourceLabelId} className="text-xs font-medium">
							{t("from")}
						</label>
						<Select value={sourceId} onValueChange={setSourceId}>
							<SelectTrigger aria-labelledby={sourceLabelId} className="h-9 text-sm">
								<SelectValue placeholder={t("source")} />
							</SelectTrigger>
							<SelectContent>
								{envs.map((e) => (
									<SelectItem key={e.id} value={e.id} disabled={e.id === targetId}>
										{e.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<ArrowRight className="mb-2 h-4 w-4 shrink-0 text-muted-foreground" />
					<div className="flex-1 space-y-1.5">
						<label id={targetLabelId} className="text-xs font-medium">
							{t("to")}
						</label>
						<Select value={targetId} onValueChange={setTargetId}>
							<SelectTrigger aria-labelledby={targetLabelId} className="h-9 text-sm">
								<SelectValue placeholder={t("target")} />
							</SelectTrigger>
							<SelectContent>
								{envs.map((e) => (
									<SelectItem key={e.id} value={e.id} disabled={e.id === sourceId}>
										{e.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</div>

				{/* Diff preview */}
				<div className="min-h-[3rem]">
					{previewing ? (
						// A diff of unknown size computed on the server: the region mark, with the pair it
						// is comparing as the facts line — never a percentage, nothing knows how far along it is.
						<MarkLoader
							size="region"
							label={t("computing")}
							status={previewFacts}
							className="py-4"
						/>
					) : previewFailed ? (
						// A failed preview is not "nothing to promote" and not "pick a pair" (RUBRIC B4).
						<RegionError
							title={t("failedTitle")}
							description={t("failedDescription")}
							onRetry={() => void preview.refetch()}
						/>
					) : diff ? (
						nothingToDo ? (
							<p className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
								{t("aligned")}
							</p>
						) : (
							<div>
								<div className="mb-2 flex items-baseline justify-between">
									<span className="font-mono text-ui-2xs uppercase tracking-[0.14em] text-text-tertiary">
										{t("planPreview")}
									</span>
									<span className="font-mono text-ui-xs text-text-secondary">
										{diff.summary.join(" · ")}
									</span>
								</div>
								<ScrollArea className="max-h-56 rounded-md border border-border">
									<ul className="divide-y divide-border">
										{shown?.map((c: ComponentChange, i) => {
										const Icon = OP_ICON[c.op];
										return (
											<li key={`${c.component_type}-${c.key}-${i}`} className="flex items-start gap-2.5 p-2.5">
												<Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
												<div className="min-w-0 text-xs">
													<span className="font-mono text-ui-2xs uppercase tracking-wide text-muted-foreground">
														{tOp(c.op)}
													</span>{" "}
													<span className="text-foreground">{c.component_type}</span>{" "}
													<span className="font-mono">{c.key}</span>
													{c.fields && (
														<div className="mt-0.5 text-muted-foreground">
															{Object.entries(c.fields)
																.map(([f, ch]) => `${f}: ${String(ch.from)} → ${String(ch.to)}`)
																.join(", ")}
														</div>
													)}
												</div>
											</li>
										);
									})}
									</ul>
								</ScrollArea>
							</div>
						)
					) : (
						<p className="text-xs text-muted-foreground">
							{t("pickPair")}
						</p>
					)}
				</div>

				{/*
				  Removals opt-in — only relevant when the target has components the source lacks.

				  A `<div>`, not a `<label>`: `@repo/ui/switch` renders a `<span role="switch">`, which
				  is not a labelable element, so the `<label>` that used to wrap this row named nothing
				  and the switch reached a screen reader unnamed — the same defect as the three
				  promotion gates in protection-rules-dialog.tsx (#4630).
				*/}
				{diff && diff.changes.some((c) => c.op === "DELETE") && (
					<div className="flex items-center justify-between rounded-md border border-border p-2.5">
						<span className="text-xs">
							<span id={removalsLabelId}>{t("removals")}</span>
							<span id={removalsDescId} className="block text-ui-xs text-muted-foreground">
								{t("removalsDescription")}
							</span>
						</span>
						<Switch
							aria-labelledby={removalsLabelId}
							aria-describedby={removalsDescId}
							checked={includeRemovals}
							onCheckedChange={setIncludeRemovals}
						/>
					</div>
				)}

				{refusal && (
					<p
						id={refusalId}
						role="alert"
						className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
					>
						{refusal}
					</p>
				)}

				<DialogFooter>
					<Button variant="outline" onClick={() => handleOpenChange(false)} disabled={submitting}>
						{t("cancel")}
					</Button>
					<Button
						onClick={submit}
						aria-describedby={refusal ? refusalId : undefined}
						pending={submitting}
						disabled={!sourceId || !targetId || sourceId === targetId || nothingToDo}
					>
						{submitting ? t("promoting") : t("submit")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
