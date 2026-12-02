// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one rule that decides whether a ui → git switch's first sync flips the project (#8485; spec
// git-app-pr-loop.md §4.3: "the mode flips only when that PR merges and the first sync plans no
// change"). Read by the end of that sync (switch.ts) and by the state a client shows
// (lib/management-mode/switch.ts), so the reason a client reads is the one the sync acted on.

import { type DesignFilePlanResult, newEnvironmentNames } from "@/lib/git/pr-loop/candidate";
import type { SwitchRefusal } from "./summary";

/** Why plan result `result` (null when the job did not produce one) does not flip a switch, or null when it does. */
export function switchRefusalOf(result: DesignFilePlanResult | null): SwitchRefusal | null {
	if (!result) return "design_failed";
	if (result.refusal !== "") return "design_refused";
	if (newEnvironmentNames(result).length > 0) return "new_environment";
	if (result.has_changes) return "plans_change";
	return null;
}
