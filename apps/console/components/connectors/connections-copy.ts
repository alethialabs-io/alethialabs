// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the connections list, keyed by value — a state, a kind, a health bucket each has its
// own message key, so the label is chosen in the interface language from the value, never by matching
// an English string. The tone a state is drawn in is here too, beside its words.

import type { StatusTier } from "@repo/ui/status-badge";
import type { useTranslations } from "next-intl";
import type { ConnectionHealth, ConnectionKind, ConnectionState } from "@/components/connectors/connections";

/** The connectors catalogue's translator, as the helpers take it. */
export type ConnectorsT = ReturnType<typeof useTranslations<"connectors">>;

/** A state that is not healthy: every state but `ok`, which the list leaves blank. */
type AttentionState = Exclude<ConnectionState, "ok">;

/**
 * The tone each non-healthy state is drawn in. `limited` reads as pending, not failed: the account
 * authenticated and is usable, it just cannot see everything Alethia provisions into.
 */
const STATE_TIER: Record<AttentionState, StatusTier> = {
	verifying: "pending",
	failed: "failed",
	limited: "caution",
	expired: "caution",
	not_installed: "caution",
	pending_owner: "pending",
	suspended: "failed",
	paused: "disabled",
};

/** A non-healthy state's label and tone; null for `ok`, which the list leaves blank. */
export function stateBadge(t: ConnectorsT, state: ConnectionState): { label: string; tier: StatusTier } | null {
	if (state === "ok") return null;
	return { label: t(`state.${state}`), tier: STATE_TIER[state] };
}

/** A kind's label. */
export function kindLabel(t: ConnectorsT, kind: ConnectionKind): string {
	return t(`kinds.${kind}`);
}

/** A health bucket's label. */
export function healthLabel(t: ConnectorsT, health: ConnectionHealth): string {
	return t(`health.${health}`);
}
