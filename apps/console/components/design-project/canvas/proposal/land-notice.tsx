"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the board says the moment a project made from a repository scan opens on it (create-project
// mockup, states land-ok and land-partial):
//
//   ok       "Created checkout. The scan proposed 7 components, drawn dashed, and links its
//            repository to the project. Accept or edit each one, then plan." · Review 8 changes
//   partial  the project was made, but its proposal could not be attached: the board is empty, the
//            scan is fine, and attaching again is safe (the attach is idempotent)
//
// The count is the proposal's own: its undecided changes, the same number the proposal bar shows.
// A change with no board kind (the link from the project to a scanned repository) is not drawn, so
// the sentence names it apart from the drawn components rather than counting it as one of them.

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Notice } from "@repo/ui/notice";
import { attachScanProposalAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ProposalChangeset } from "@/lib/proposals/contract";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { kindOfChange, undecided } from "./proposal-model";
import { projectProposalQuery, useProjectProposal } from "./use-project-proposal";

/** How the project landed on the board, as the create hand-off said. */
export type Landing =
	| { readonly kind: "ok" }
	| {
			readonly kind: "partial";
			readonly scanJobIds: readonly string[];
			readonly identityId: string | null;
			readonly region: string;
	  };

/** A proposal's undecided changes, split into the components the board draws and the rest. */
export function landCounts(changeset: ProposalChangeset): { components: number; links: number; changes: number } {
	const left = undecided(changeset).filter((c) => c.op !== "DELETE");
	const components = left.filter((c) => kindOfChange(c) !== null).length;
	return { components, links: left.length - components, changes: left.length };
}

/** The landing notice for a project just created, or nothing once it is dismissed. */
export function LandNotice({
	projectId,
	projectName,
	landing,
	onDismiss,
}: {
	projectId: string;
	projectName: string;
	landing: Landing;
	onDismiss: () => void;
}) {
	const t = useTranslations("design.land");
	const board = useBoard();
	const view = useProjectProposal(projectId);
	const queryClient = useQueryClient();
	// A partial landing that attached on a second try reads as an ordinary one from then on.
	const [attached, setAttached] = useState(false);
	const attach = useActionMutation(attachScanProposalAction, {
		outcome: { on: "screen" },
		onSuccess: (result) => {
			if (!result.ok) return;
			setAttached(true);
			void queryClient.invalidateQueries({ queryKey: projectProposalQuery(projectId).queryKey });
		},
	});

	if (landing.kind === "partial" && !attached) {
		const failed = attach.isSuccess && !attach.data.ok;
		return (
			<Notice
				tone="problem"
				raised={failed}
				onDismiss={onDismiss}
				action={{
					label: t("attach"),
					pending: attach.isPending,
					onSelect: () =>
						attach.submit({
							project_id: projectId,
							scan_job_ids: [...landing.scanJobIds],
							identity_id: landing.identityId,
							region: landing.region,
						}),
				}}
			>
				{failed ? t("partialAgain", { name: projectName }) : t("partial", { name: projectName })}
			</Notice>
		);
	}

	if (!view || view.state !== "ready") {
		return (
			<Notice onDismiss={onDismiss}>{t("created", { name: projectName })}</Notice>
		);
	}
	const { components, links, changes } = landCounts(view.changeset);
	if (changes === 0) return <Notice onDismiss={onDismiss}>{t("created", { name: projectName })}</Notice>;
	return (
		<Notice
			onDismiss={onDismiss}
			action={{
				label: t("review", { count: changes }),
				onSelect: () => {
					board.view.getState().setSubject({ kind: "proposal" });
					onDismiss();
				},
			}}
		>
			{t("ok", { name: projectName, count: components, links })}
		</Notice>
	);
}
