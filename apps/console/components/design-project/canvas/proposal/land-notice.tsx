"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the board says the moment a project made from a repository scan opens on it (create-project
// mockup, states land-ok and land-partial):
//
//   ok       "Created checkout. The scan proposed 7 components, drawn dashed, and links its
//            repository to the project. Accept or edit each one, then plan." · Review 8 changes
//   partial  the project was made, but its proposal could not be attached: the board is empty, the
//            scan is fine, and attaching again is safe (the server's attach is idempotent)
//
// The hand-off seed only says which notice to consider. Whether to say "Created …" at all is the
// SERVER's answer (`landing` on the board's proposal read): only for the person who made the
// project, shortly after, with the proposal of its own scans or none yet. A link reopened later, or
// crafted for another project, says nothing.
//
// The count is the proposal's own: its undecided changes, the same number the proposal bar shows.
// A change with no board kind (the link from the project to a scanned repository) is not drawn, so
// the sentence names it apart from the drawn components rather than counting it as one of them.

import { useTranslations } from "next-intl";
import { Notice } from "@repo/ui/notice";
import { attachScanProposalAction } from "@/app/server/actions/proposals";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { ProjectLanding, ProposalChangeset } from "@/lib/proposals/contract";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import { kindOfChange, undecided } from "./proposal-model";
import { projectProposalQuery, useProjectLanding, useProjectProposal } from "./use-project-proposal";

/** How the project landed on the board, as the create hand-off said. */
export type Landing =
	| { readonly kind: "ok"; readonly proposalId: string }
	| { readonly kind: "partial"; readonly scanJobIds: readonly string[] };

/** A proposal's undecided changes, split into the components the board draws and the rest. */
export function landCounts(changeset: ProposalChangeset): { components: number; links: number; changes: number } {
	const left = undecided(changeset).filter((c) => c.op !== "DELETE");
	const components = left.filter((c) => kindOfChange(c) !== null).length;
	return { components, links: left.length - components, changes: left.length };
}

/** Whether two sets of scan job ids are the same set. */
function sameScans(a: readonly string[], b: readonly string[]): boolean {
	const left = [...new Set(a)].sort();
	const right = [...new Set(b)].sort();
	return left.length === right.length && left.every((id, i) => id === right[i]);
}

/**
 * Which notice `landing` earns, given the server's `server` answer: `ok` when the project carries the
 * proposal the hand-off names, `partial` when it was just made and carries none, else nothing.
 */
export function landingNotice(landing: Landing, server: ProjectLanding): "ok" | "partial" | null {
	if (server.state === "not_new") return null;
	if (server.state === "unattached") return landing.kind === "partial" ? "partial" : null;
	if (landing.kind === "ok") return server.proposal_id === landing.proposalId ? "ok" : null;
	// A replayed attach link on a project that is attached since: the ordinary landing, not a failure.
	return sameScans(server.scan_job_ids, landing.scanJobIds) ? "ok" : null;
}

/** The landing notice for a project just created, or nothing once it is dismissed or not earned. */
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
	const server = useProjectLanding(projectId);
	const attach = useActionMutation(attachScanProposalAction, {
		invalidates: [projectProposalQuery(projectId).queryKey],
		outcome: { on: "screen" },
		onSuccess: (result) => {
			if (!result.ok && result.reason === "not_new") onDismiss();
		},
	});

	if (server === undefined) return null;
	const shown = landingNotice(landing, server);
	if (shown === null) return null;

	if (shown === "partial") {
		const failed = attach.isSuccess && !attach.data.ok;
		return (
			<Notice
				tone="problem"
				raised={failed}
				onDismiss={onDismiss}
				action={{
					label: t("attach"),
					pending: attach.isPending,
					onSelect: () => attach.submit({ project_id: projectId, scan_job_ids: [...scansOf(landing)] }),
				}}
			>
				{failed ? t("partialAgain", { name: projectName }) : t("partial", { name: projectName })}
			</Notice>
		);
	}

	// Attached, but not on the account the project runs on: say so rather than claim it is placed.
	if (attach.isSuccess && attach.data.ok && attach.data.placement === "not_placed") {
		return (
			<Notice tone="condition" onDismiss={onDismiss}>
				{t("notPlaced", { name: projectName })}
			</Notice>
		);
	}
	if (!view || view.state !== "ready") {
		return <Notice onDismiss={onDismiss}>{t("created", { name: projectName })}</Notice>;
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

/** The scans a landing names: a partial landing's own, none for an ordinary one. */
function scansOf(landing: Landing): readonly string[] {
	return landing.kind === "partial" ? landing.scanJobIds : [];
}
