"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { StatusBadge } from "@repo/ui/status-badge";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useEnvironmentStatus } from "@/lib/canvas/environment-status-context";
import {
	destructiveCount,
	isJobWaiting,
	planCountsSentence,
	type DeployBlock,
} from "./changeset-status";
import { deployBlockReason } from "./deploy-block-reason";
import { JobLink } from "./job-link";
import type { ReviewController } from "./use-review";

/** How many destroyed resources the confirmation names before it counts the rest. */
const NAMED_IN_CONFIRMATION = 6;

/**
 * Step three of the review: Deploy.
 *
 * The button is enabled only while the controller hands over a commit for the reviewed plan, which
 * it does only when the store's gate allows one. While it is disabled, the reason is on screen as a
 * sentence, beside the one action that removes it — never a dead button.
 *
 * A deploy that has been queued and not started is shown as waiting, with where to look. A plan
 * that destroys or replaces resources is deployed only after the environment's name is typed.
 */
export function ReviewDeployStep({
	review,
	environmentName,
	onShowIssues,
	onShowChanges,
}: {
	review: ReviewController;
	environmentName: string;
	/** Bring the issues list into view. */
	onShowIssues: () => void;
	/** Bring the changes list into view. */
	onShowChanges: () => void;
}) {
	const t = useTranslations("design.reviewDeploy");
	const tBlock = useTranslations("design.deployBlock");
	const env = useEnvironmentStatus();
	const [confirming, setConfirming] = useState(false);
	const blocked = review.deployBlocked;
	const blockedReason = blocked ? deployBlockReason(tBlock, blocked) : null;
	const destroys = destructiveCount(review.server?.summary ?? null);
	const deployJob = env.activeJob?.type === "DEPLOY" ? env.activeJob : null;

	/** Deploys, or asks first when the plan destroys something. */
	const onDeploy = () => {
		if (!review.commitInput) return;
		if (destroys > 0) {
			review.clearDeployRefusal();
			setConfirming(true);
			return;
		}
		review.deploy();
	};

	const destroyed =
		review.resources.state === "ready"
			? review.resources.resources.filter((r) => r.action === "delete" || r.action === "replace")
			: [];
	const consequences = [
		...destroyed
			.slice(0, NAMED_IN_CONFIRMATION)
			.map((r) =>
				t(r.action === "delete" ? "consequence.destroys" : "consequence.replaces", {
					name: r.displayName,
					address: r.address,
				}),
			),
		...(destroyed.length > NAMED_IN_CONFIRMATION
			? [t("consequence.more", { count: destroyed.length - NAMED_IN_CONFIRMATION })]
			: []),
		...(destroyed.length === 0
			? [t("consequence.unnamed", { count: destroys })]
			: []),
	];

	return (
		<div className="space-y-3">
			{deployJob && (
				<div className="flex items-start gap-2.5" data-testid="deploy-in-flight">
					<span className="mt-0.5 shrink-0">
						{isJobWaiting(deployJob.status) ? (
							<StatusBadge status="queued" label={t("waitingBadge")} />
						) : (
							<StatusBadge status="deploying" tier="live" label={t("deployingBadge")} />
						)}
					</span>
					<div className="min-w-0 flex-1 space-y-1.5">
						<p className="text-ui-md">
							{isJobWaiting(deployJob.status)
								? t("waiting", { explanation: t("waitingExplanation") })
								: t("running")}
						</p>
						<JobLink jobId={deployJob.id}>
							{isJobWaiting(deployJob.status) ? t("openJob") : t("viewLog")}
						</JobLink>
					</div>
				</div>
			)}

			{review.deployRefusal && (
				<Alert variant="destructive">
					<AlertDescription>{t("notQueued", { reason: review.deployRefusal })}</AlertDescription>
				</Alert>
			)}

			{!deployJob && (
				<p className="text-ui-md" data-testid="deploy-reason" data-block={blocked?.code ?? "ready"}>
					{blockedReason !== null
						? blockedReason
						: review.server?.summary
							? t("readyWith", { counts: planCountsSentence(review.server.summary) })
							: t("ready")}
					{!blocked && destroys > 0
						? t("willConfirm", { count: destroys })
						: null}
				</p>
			)}

			<div className="flex flex-wrap items-center justify-end gap-2">
				{blocked && !deployJob && (
					<BlockFixAction
						blocked={blocked}
						review={review}
						onShowIssues={onShowIssues}
						onShowChanges={onShowChanges}
					/>
				)}
				<DisabledReason
					reason={
						blockedReason !== null
							? blockedReason
							: review.commitInput
								? null
								: t("noPlan")
					}
				>
					<Button
						type="button"
						size="sm"
						variant={blocked ? "outline" : "default"}
						aria-busy={review.deployPending}
						disabled={review.deployPending}
						onClick={onDeploy}
					>
						{review.deployPending ? t("queueing") : t("deploy")}
					</Button>
				</DisabledReason>
			</div>

			<ConfirmAction
				// A refused deploy closes the question: the reason is shown above, in the view.
				open={confirming && review.deployRefusal === null && review.commitInput !== null}
				onOpenChange={setConfirming}
				title={t("confirm.title")}
				description={t("confirm.description", { count: destroys, environment: environmentName })}
				confirmLabel={t("deploy")}
				pendingLabel={t("queueing")}
				severity={{ level: "destroy", subject: environmentName || "deploy", consequences }}
				mutation={review.commit}
				variables={review.commitInput}
			/>
		</div>
	);
}

/** The one action that removes the reason Deploy is disabled. Nothing when the person can only wait. */
function BlockFixAction({
	blocked,
	review,
	onShowIssues,
	onShowChanges,
}: {
	blocked: DeployBlock;
	review: ReviewController;
	onShowIssues: () => void;
	onShowChanges: () => void;
}) {
	const t = useTranslations("design.reviewDeploy");
	switch (blocked.fix) {
		case "run-plan":
			return (
				<DisabledReason reason={review.planBlocked?.reason}>
					<Button
						type="button"
						size="sm"
						aria-busy={review.planPending}
						disabled={review.planPending}
						onClick={review.runPlan}
					>
						{review.planPending ? t("fix.saving") : t("fix.runPlan")}
					</Button>
				</DisabledReason>
			);
		case "use-plan":
			return (
				<Button type="button" size="sm" onClick={review.acceptPlan}>
					{t("fix.usePlan")}
				</Button>
			);
		case "view-job":
			return blocked.jobId ? <JobLink jobId={blocked.jobId}>{t("viewLog")}</JobLink> : null;
		case "show-issues":
			return (
				<Button type="button" size="sm" onClick={onShowIssues}>
					{t("fix.showIssues")}
				</Button>
			);
		case "apply-operations":
			return (
				<>
					<Button type="button" size="sm" variant="ghost" onClick={onShowChanges}>
						{t("fix.showChanges")}
					</Button>
					<Button
						type="button"
						size="sm"
						aria-busy={review.operationsPending}
						disabled={review.operationsPending}
						onClick={review.applyOperations}
					>
						{review.operationsPending ? t("fix.deploying") : t("fix.deployNow")}
					</Button>
				</>
			);
		case "retry-read":
			return (
				<Button type="button" size="sm" onClick={review.retryRead}>
					{t("fix.retry")}
				</Button>
			);
		case null:
			return null;
	}
}
