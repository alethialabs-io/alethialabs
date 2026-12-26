// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { StatusTier } from "@repo/ui/status-badge";
import type { AlertSeverity } from "@/lib/db/schema/enums";

/** How a severity reads as a dot: shape and luminance, never a hue (alerts final design §5). */
export const SEVERITY_TIER: Record<AlertSeverity, StatusTier> = { critical: "failed", warning: "caution", info: "idle" };
