"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT A PERSON CAN DO ABOUT A CLUSTER FOUND DELETED OUTSIDE ALETHIA (#6736).
//
// Alethia never changes a missing cluster's status by itself; it shows the evidence and offers three
// ways out, each of them a click:
//
//   · Redeploy — opens the environment on the architecture board, where its Deploy recreates the
//     cluster. The existing deploy, with its gates and approvals; nothing new is invented here.
//   · Tear down — the same board, whose environment settings hold the existing Destroy (the
//     `env.destroy` control), which runs the teardown job over whatever is left.
//   · Mark as destroyed — records the environment, its cluster and what ran inside the cluster as
//     destroyed, and flags managed services as possibly still existing (#9466), with NO cloud call
//     (app/server/actions/missing-cluster.ts), for a cluster that is gone for good. Its confirmation
//     says plainly what it does not do.
//
// Rendered by the cluster card and by the environment card, so both offer the same three.

import { Button } from "@repo/ui/button";
import Link from "next/link";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { markEnvironmentDestroyedAction } from "@/app/server/actions/missing-cluster";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import { envHref } from "@/lib/routing";

export interface MissingClusterActionsProps {
	orgSlug: string;
	/** The project's URL slug; without one there is no board to link to, and only the mark is offered. */
	projectSlug: string | null;
	projectId: string;
	environmentId: string;
	environmentName: string;
	className?: string;
}

/** The three ways to resolve a missing cluster: redeploy, tear down, or mark it destroyed. */
export function MissingClusterActions({
	orgSlug,
	projectSlug,
	projectId,
	environmentId,
	environmentName,
	className,
}: MissingClusterActionsProps) {
	const t = useTranslations("environments.missingCluster");
	const [confirming, setConfirming] = useState(false);
	const mark = useActionMutation(markEnvironmentDestroyedAction, {
		invalidates: [orpc.clusters.key(), orpc.environments.key(), orpc.workspace.environments.key()],
		successMessage: t("marked", { name: environmentName }),
	});
	const board = projectSlug ? envHref(orgSlug, projectSlug, environmentId) : null;

	return (
		<div data-slot="missing-cluster-actions" className={className}>
			<div className="flex flex-wrap items-center gap-2">
				{board && (
					<>
						<Button variant="outline" size="sm" nativeButton={false} render={<Link href={board} />}>
							{t("redeploy")}
						</Button>
						<Button variant="outline" size="sm" nativeButton={false} render={<Link href={board} />}>
							{t("tearDown")}
						</Button>
					</>
				)}
				<Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
					{t("mark")}
				</Button>
			</div>
			{board && (
				<p className="mt-1.5 text-ui-2xs text-text-tertiary">
					{t("hint")}
				</p>
			)}
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				title={t("confirmTitle", { name: environmentName })}
				description={t("description")}
				confirmLabel={t("mark")}
				pendingLabel={t("marking")}
				severity={{ level: "confirm" }}
				mutation={mark}
				variables={confirming ? { projectId, environmentId } : null}
			/>
		</div>
	);
}
