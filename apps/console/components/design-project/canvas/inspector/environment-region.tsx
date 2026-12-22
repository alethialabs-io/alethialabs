"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The environment's region, in the cluster settings (beta run 2026-12-22): the region was fixed at
// project creation and a capacity failure had no way out but destroy and re-create. The value is the
// design's `project.region`, which every design write reads as THIS environment's region
// (lib/projects/region-move.ts); changing it is a draft edit like any other, listed in the review and
// planned before anything moves. The picker is the New project one: same catalog, same marking of
// the regions this account cannot use.

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { SectionHeading } from "@repo/ui/section-heading";
import { RegionSelect } from "@/components/create-project/region-select";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import { useEnvironmentStatus } from "@/lib/canvas/environment-status-context";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import { useDesignNodes } from "@/lib/canvas/store/use-board";
import { canMoveWithResources, footprintOfStatus } from "@/lib/projects/region-move";
import { orpc } from "@/lib/rpc/client";
import { nodeOfKind } from "../graph/types";

/** The environment's region picker, with what a change of it does to what is already deployed. */
export function EnvironmentRegionSetting({ provider }: { provider: CloudProviderSlug | null }) {
	const t = useTranslations("design.environmentRegion");
	const board = useBoard();
	const nodes = useDesignNodes();
	const env = useEnvironmentStatus();
	const project = nodeOfKind(
		nodes.find((n) => n.id === PROJECT_NODE_ID),
		"project",
	);
	const identityId = project?.data.cloud_identity_id ?? null;
	const availability = useQuery({
		...orpc.connectors.regionAvailability.queryOptions({ input: { identityId: identityId ?? "" } }),
		enabled: identityId !== null,
	});
	if (!project || !provider) return null;

	const region = project.data.config.region ?? "";
	const footprint = footprintOfStatus(env);
	// A cloud whose plan cannot see the old region would strand what is there (region-move.ts): the
	// server refuses the save, so the picker says why before anyone tries.
	const locked = footprint !== "none" && !canMoveWithResources(provider);

	return (
		<section className="space-y-2" data-field-key="region" data-testid="environment-region">
			<SectionHeading level={3} title={t("title")} description={t("description")} />
			<RegionSelect
				provider={provider}
				value={region}
				disabled={locked}
				unavailable={availability.data?.unavailable ?? []}
				onChange={(next) => board.document.getState().updateNodeConfig(project.id, { region: next })}
			/>
			{locked ? (
				<p className="text-ui-sm text-text-secondary">{t("destroyFirst", { region })}</p>
			) : footprint !== "none" ? (
				<p className="text-ui-sm text-text-secondary">{t("recreates")}</p>
			) : null}
		</section>
	);
}
