"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ToolPartLabel } from "@/components/agent/render-tool-parts/tool-part-label";
import type { ToolUIPart } from "ai";
import { Check, Telescope } from "lucide-react";
import Link from "next/link";
import { z } from "zod";
import type { RenderToolPart } from "@/components/agent/agent-chat";
import {
	TOOL_VIEW_TYPES,
	ToolView,
} from "@/components/agent/agent-tool-views";
import { ApprovalCard, fitClientToolText } from "@/components/agent/approval-card";
import { renderApprovalRequestPart } from "@/components/agent/approval/approval-request-part";
import { DashboardPinnedCard } from "@/components/agent/render-tool-parts/dashboard-pinned";
import { ToolResultFrame } from "@/components/agent/tool-result-frame";
import type { AddToolResult } from "@/components/agent/use-agent-chat";
import { VerifyBlock } from "@/components/agent/artifact-panel";
import { applyProposal } from "@/components/design-project/canvas/ai/apply-proposal";
import { ProposalDiff } from "@/components/design-project/canvas/ai/proposal-diff";
import { proposeOperationInputSchema } from "@/lib/ai/operation";
import { proposeChangesOutputSchema } from "@/lib/ai/client-tools";
import { proposeChangesInputSchema } from "@/lib/ai/proposal";
import type { Artifact, ArtifactTab } from "@/lib/stores/use-artifact-store";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";

const scanResultSchema = z.object({ openInCanvasUrl: z.string().optional() });

const verifyStatus = z.enum(["pass", "fail", "warn", "not_evaluable"]);
/** Mirrors the VerifyReport JSON shape (jsonb.types) so a tool output parses without `as`. */
const verifyReportSchema = z.object({
	verdict: verifyStatus,
	catalog_version: z.string(),
	provider: z.string(),
	controls: z.array(
		z.object({
			id: z.string(),
			title: z.string(),
			severity: z.enum(["high", "medium", "low"]),
			status: verifyStatus,
			frameworks: z.array(z.string()).optional(),
			provider: z.string(),
			findings: z
				.array(z.object({ address: z.string(), message: z.string() }))
				.optional(),
			coverage: z.string().optional(),
		}),
	),
	summary: z.object({
		pass: z.number(),
		fail: z.number(),
		warn: z.number(),
		not_evaluable: z.number(),
	}),
});
const planResultSchema = z.object({
	verify_result: verifyReportSchema.nullish(),
});

/** What the user decided about one design proposal. */
export type ProposalDecision = "accepted" | "dismissed";

interface ProjectToolPartsDeps {
	/** Decided-proposal map (id → accepted | dismissed) so re-renders keep the decision. */
	decisions: Record<string, ProposalDecision>;
	setDecisions: (
		updater: (d: Record<string, ProposalDecision>) => Record<string, ProposalDecision>,
	) => void;
	/** Feed a HITL tool's outcome back to the model so it continues after approval. */
	addToolResult: AddToolResult;
	/** Open the inspector panel (config/plan/cost/logs) for a project/job. */
	openArtifact: (artifact: Artifact, tab: ArtifactTab) => void;
	/** Reveal the split pane's widget grid (maximizing a docked panel first). */
	openGrid: () => void;
}

/**
 * The project-assistant tool-render lanes: design proposal → Accept (applies to the
 * canvas) or Dismiss (leaves it as it was), plan/deploy proposal → approval card, plan result → inline elench verdict
 * (VerifyBlock), repo scan → review link, and polished tables/chips for list_* tools.
 * Extracted from the docked assistant so the shared Elench surface selects it by context.
 */
export function projectRenderToolPart({
	decisions,
	setDecisions,
	addToolResult,
	openArtifact,
	openGrid,
}: ProjectToolPartsDeps): RenderToolPart {
	return function renderProjectToolPart(part: ToolUIPart) {
		// A deploy or destroy request (request_apply / request_destroy) → the approval card, where a
		// person decides it and the requester starts the approved job.
		const approvalRequest = renderApprovalRequestPart(part);
		if (approvalRequest) return approvalRequest;

		// Generative dashboard ready → its blocks auto-pin to the grid; the transcript
		// shows the framed receipt with an "Open grid" action.
		if (
			part.type === "tool-build_dashboard" &&
			part.state === "output-available"
		) {
			return <DashboardPinnedCard part={part} openGrid={openGrid} />;
		}

		// Design proposal → accept/dismiss lane (HITL: Accept applies to the canvas; either
		// decision feeds its outcome back so the model continues knowing what the user chose).
		if (part.type === "tool-propose_changes") {
			if (part.state === "input-streaming")
				return <ToolResultFrame part={part} title={<ToolPartLabel name="changes" />} />;
			const parsed = proposeChangesInputSchema.safeParse(part.input);
			if (!parsed.success) return null;
			const proposal = { id: part.toolCallId, ...parsed.data };
			// This mount's click wins; otherwise the stored output (a reloaded thread) decides, so a
			// proposal already accepted or dismissed is not offered again.
			const stored =
				part.state === "output-available"
					? proposeChangesOutputSchema.safeParse(part.output).data?.status
					: undefined;
			const decision = decisions[proposal.id] ?? stored;
			return (
				<ToolResultFrame part={part} title={<ToolPartLabel name="changes" />}>
					<div className="w-full border border-border">
						<div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
							<span className="font-mono text-xs">{proposal.label}</span>
							{decision === "accepted" ? (
								<StatusBadge status="active" label={<ToolPartLabel name="applied" />} />
							) : decision === "dismissed" ? (
								<StatusBadge status="skipped" label={<ToolPartLabel name="dismissed" />} />
							) : (
								<div className="flex flex-none gap-1.5">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										className="h-6 px-2 text-ui-xs"
										onClick={() => {
											// Nothing touches the canvas: the proposal is declined as a whole.
											setDecisions((d) => ({ ...d, [proposal.id]: "dismissed" }));
											addToolResult({
												tool: "propose_changes",
												toolCallId: part.toolCallId,
												output: { status: "dismissed" },
											});
										}}
									>
										<ToolPartLabel name="dismiss" />
									</Button>
									<Button
										type="button"
										size="sm"
										className="h-6 px-2 text-ui-xs"
										onClick={() => {
											applyProposal(proposal);
											setDecisions((d) => ({ ...d, [proposal.id]: "accepted" }));
											addToolResult({
												tool: "propose_changes",
												toolCallId: part.toolCallId,
												// The label is the model's; cut to the stored output's bounds.
												output: {
													status: "accepted",
													label: fitClientToolText("propose_changes", proposal.label, (l) => ({
														status: "accepted",
														label: l,
													})),
												},
											});
										}}
									>
										<Check className="mr-1 h-3 w-3" />
										<ToolPartLabel name="accept" />
									</Button>
								</div>
							)}
						</div>

						{/* WHAT ACCEPT WILL ACTUALLY DO. The card used to show only the model's own
						    one-line label while Accept applied a list of actions the user never saw —
						    you were asked to approve a summary and the payload got applied. */}
						<ProposalDiff actions={proposal.actions} />
					</div>
				</ToolResultFrame>
			);
		}

		// Plan proposal → approval card (HITL: queues the plan on the user's click, then feeds the
		// outcome back so the model continues). A deploy is a request_apply card, above.
		if (part.type === "tool-propose_operation") {
			if (part.state === "input-streaming")
				return <ToolResultFrame part={part} title={<ToolPartLabel name="proposal" />} />;
			const parsed = proposeOperationInputSchema.safeParse(part.input);
			if (!parsed.success) return null;
			return (
				<ToolResultFrame part={part} title={<ToolPartLabel name="proposal" />}>
					<ApprovalCard
						proposal={{ id: part.toolCallId, ...parsed.data }}
						onResolve={(output) =>
							addToolResult({
								tool: "propose_operation",
								toolCallId: part.toolCallId,
								output,
							})
						}
					/>
				</ToolResultFrame>
			);
		}

		// Plan result → render the elench verification verdict inline (the proof beat),
		// so the user sees pass/fail per control before approving a deploy.
		if (
			part.type === "tool-get_plan_result" &&
			part.state === "output-available"
		) {
			const parsed = planResultSchema.safeParse(part.output);
			if (parsed.success && parsed.data.verify_result) {
				return (
					<ToolResultFrame part={part}>
						<VerifyBlock report={parsed.data.verify_result} />
					</ToolResultFrame>
				);
			}
		}

		// Repo scan ready → a link to review the proposed project in the design surface.
		if (
			part.type === "tool-get_scan_result" &&
			part.state === "output-available"
		) {
			const parsed = scanResultSchema.safeParse(part.output);
			if (parsed.success && parsed.data.openInCanvasUrl) {
				return (
					<ToolResultFrame
						part={part}
						actions={
							<Button
								variant="outline"
								size="sm"
								className="h-6 gap-1.5 rounded-none px-2 text-ui-xs"
								nativeButton={false}
								render={<Link href={parsed.data.openInCanvasUrl} />}
							>
								<Telescope className="h-3 w-3" />
								<ToolPartLabel name="reviewProposed" />
							</Button>
						}
					/>
				);
			}
		}

		// Polished tables/chips for list_* + catalog tools; else the default card.
		if (TOOL_VIEW_TYPES.has(part.type)) return <ToolView part={part} />;
		return undefined;
	};
}
