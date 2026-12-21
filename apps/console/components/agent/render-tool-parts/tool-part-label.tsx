"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the tool-part renderers. `orgRenderToolPart` / `projectRenderToolPart` return a
// renderer FUNCTION the transcript calls per part, so they cannot call a hook themselves; each word
// they place is this component instead, which reads the interface language where it renders.

import { useTranslations } from "next-intl";

/** A key of `agent.toolParts` that takes no argument. */
type ToolPartLabelKey =
	| "proposal"
	| "changes"
	| "openInArchitecture"
	| "openInPanel"
	| "reviewProposed"
	| "applied"
	| "dismissed"
	| "dismiss"
	| "accept";

/** One of the tool-part renderers' labels, in the interface language. */
export function ToolPartLabel({ name }: { name: ToolPartLabelKey }) {
	const t = useTranslations("agent.toolParts");
	return <>{t(name)}</>;
}
