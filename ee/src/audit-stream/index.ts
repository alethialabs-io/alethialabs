// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Audit-log streaming (EDN-E8): an organization's activity log is delivered, at least once and in
// order, to a destination it owns — a signed HTTPS webhook, Splunk HEC, Datadog Logs, or S3 through
// a role assumed with Alethia's OIDC issuer (editions identity spec §7).
//
// The module provides one member: the delivery worker (./worker), which core's
// `startEnterpriseWorkers()` starts once per process. Destinations are configured through the
// console's server actions (apps/console/app/server/actions/audit-stream.ts), which decide the
// `auditStream` entitlement; the worker decides none, so a lapsed plan keeps streaming (Q20, Q36).

import type { EnterpriseFeature } from "../feature";
import { depsFromCore, startAuditStreamWorker } from "./worker";

/** This module's registry entry. */
export const feature: EnterpriseFeature = {
  id: "audit-stream",
  built: true,
  authPlugins: () => [],
  start: (ctx) => startAuditStreamWorker(ctx.core, depsFromCore(ctx.core)),
};
