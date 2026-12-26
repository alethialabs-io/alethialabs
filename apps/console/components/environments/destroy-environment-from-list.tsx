"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { destroyEnvironmentAction } from "@/app/server/actions/canvas-writes";
import {
	DestroyEnvironmentDialog,
	type DestroyTreeState,
} from "@/components/design-project/canvas/cards/destroy-environment-dialog";
import type { DestroyOptions } from "@/components/design-project/canvas/cards/destroy-tree-view";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { environmentStatusInput } from "@/lib/query/use-environment-status-query";
import { DESTROY_HOLD_KEY } from "@/lib/query/topics";
import { envHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";

/** The environment the list asked to destroy. */
export interface DestroyTarget {
	id: string;
	name: string;
}

/**
 * Destroy, offered from the Environments list (beta run 2026-12-21): the row's menu opens the SAME
 * confirmation the environment's settings card opens — `DestroyEnvironmentDialog` over the
 * environment's destroy tree (#5261), read fresh when it opens — and queues the same
 * `destroyEnvironmentAction`. Before this, the only way to it was Architecture → More → Environment
 * settings → the Danger zone at the bottom.
 *
 * "Destroy the environments on its cluster first" leaves the list for the first of them on the
 * Architecture page, where its own Destroy is, because the list has no place to keep that sequence.
 */
export function DestroyEnvironmentFromList({
	org,
	project,
	projectId,
	target,
	onClose,
}: {
	org: string;
	project: string;
	projectId: string;
	/** The environment to destroy; null while the confirmation is closed. */
	target: DestroyTarget | null;
	onClose: () => void;
}) {
	const t = useTranslations("environments.destroyFromList");
	const queryClient = useQueryClient();
	const router = useRouter();
	const [tree, setTree] = useState<DestroyTreeState>({ phase: "loading" });
	const destroyEnv = useActionMutation(destroyEnvironmentAction, {
		invalidates: [
			orpc.canvas.environmentStatus.key(),
			orpc.canvas.environmentJobs.key(),
			[...DESTROY_HOLD_KEY],
			orpc.environments.key(),
			orpc.workspace.environments.key(),
		],
		// The destroy runs as a job, which is not on this list.
		outcome: { on: "elsewhere", say: (data) => (data.queued > 1 ? t("queuedMany", { count: data.queued }) : t("queued")) },
	});
	const targetId = target?.id ?? null;

	// Read what destroying it would take with it, every time it opens: a tenant placed since the last
	// read must be seen before the confirmation is given. The page mounts this keyed by the target, so
	// each opening starts from `loading` without resetting state inside the effect.
	useEffect(() => {
		if (targetId === null) return;
		let live = true;
		queryClient
			.fetchQuery({
				...orpc.canvas.destroyTree.queryOptions({ input: environmentStatusInput(projectId, targetId) }),
				staleTime: 0,
			})
			.then(({ tree: t }) => {
				if (live) setTree({ phase: "ready", tree: t });
			})
			.catch(() => {
				if (live) setTree({ phase: "error" });
			});
		return () => {
			live = false;
		};
	}, [queryClient, projectId, targetId]);

	/** Queue the destroy of the environment the tree named, then close. */
	const destroy = useCallback(
		async ({ cascade, environmentId }: DestroyOptions) => {
			try {
				await destroyEnv.mutateAsync({ projectId, environmentId, cascade });
				onClose();
			} catch {
				// Already said by the mutation, in one toast; the confirmation stays for another try.
			}
		},
		[destroyEnv, projectId, onClose],
	);

	return (
		<DestroyEnvironmentDialog
			open={target !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			state={tree}
			// The cascade then asks for the target environment's name (the dialog's own fallback):
			// the list holds the project's slug, not its name.
			projectName={null}
			onDestroy={(options) => void destroy(options)}
			onChildrenFirst={(tenants) => {
				onClose();
				const first = tenants[0];
				if (first) router.push(`${envHref(org, project, first.environment_id)}&card=env-settings`);
			}}
		/>
	);
}
