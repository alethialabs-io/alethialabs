// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why Deploy is disabled, in the interface language. `changeset-status.ts` decides the block — its
// `code`, the `values` the sentence needs, and an English `reason` that tests and logs read — and
// this says it from the catalogue (`design.deployBlock`), so a Bulgarian reader is not handed the
// English sentence. Its own module, with no React in it, so a test can load it as it stands.

import type { useTranslations } from "next-intl";
import type { DeployBlock } from "./changeset-status";

/** The translator for why Deploy is disabled. */
type DeployBlockT = ReturnType<typeof useTranslations<"design.deployBlock">>;

/**
 * Why Deploy is disabled, in the interface language: the catalogue sentence for the block's `code`,
 * built from its `values`. `changeset-status.ts` decides the block and keeps an English `reason` for
 * tests and logs; this is what the screen says.
 */
export function deployBlockReason(t: DeployBlockT, block: DeployBlock): string {
	const v = block.values ?? {};
	const count = v.count ?? 0;
	switch (block.code) {
		case "released":
			return v.message ?? block.reason;
		case "cloud-not-offered":
			return t("cloudNotOffered", { message: v.message ?? "" });
		case "job-running":
			return t("jobRunning", { operation: v.operation ?? "", waiting: v.waiting ? "yes" : "no" });
		case "issues":
			return t("issues", { count });
		case "unsaved-edits":
			return t("unsavedEdits", { count });
		case "staged-operations":
			return t("stagedOperations", { count });
		case "plan-loading":
			return v.justSaved ? t("justSaved") : t("planLoading");
		case "plan-unknown":
			return t("planUnknown");
		case "no-plan":
			return t("noPlan");
		case "plan-waiting":
			return t("planWaiting");
		case "plan-running":
			return t("planRunning");
		case "plan-failed":
			return t("planFailed");
		case "plan-cancelled":
			return t("planCancelled");
		case "design-changed":
			return t("designChanged");
		case "run-since-plan":
			return t("runSincePlan");
		case "plan-deployed":
			return t("planDeployed");
		case "not-reviewed":
			return t("notReviewed");
	}
}
