// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect } from "react";
import { useTranslations } from "next-intl";
import { useSystemBanner } from "@repo/ui/system-banner";
import { useViewer } from "@/components/providers/viewer-provider";
import { useRealtimeConnection } from "@/hooks/use-realtime";
import { markVersionSkew } from "@/lib/actions/version-skew";
import { currentBuildId, isBuildSkew } from "@/lib/build-id";
import { setMaintenanceNotice } from "@/lib/maintenance-store";
import { getQueryClient } from "@/lib/query/client";
import { startRealtime } from "@/lib/realtime/client/runtime";
import { tenantSegment } from "@/lib/rpc/client";
import { endSession, useSessionState } from "@/lib/stores/use-session-state";
import { SessionEnded } from "./session-ended";

/**
 * The single mount point for the org's real-time stream (ADR 0005 D3, #6115). #6113 placed it in
 * `AppShell` so the bus is wired in by editing THIS file only, and the shell lane (#6114) and the
 * bus never co-edit `app-shell.tsx` (stress test R10).
 *
 * The runtime is keyed on the signed-in person and the address's org segment: switching org (or
 * account) stops the old stream and starts the new one, and two accounts signed in to one browser
 * never share an election or a relay. A remount starts from a first connect, so a `removed` from
 * before does not stick. The org's QueryClient is captured when it STARTS, so a hint that arrives
 * late for the org just left can only ever invalidate that org's cache, never the new one's.
 *
 * It also mounts the shell's one session-ended dialog (`SessionEnded`), and is the third of the
 * three sources that end the session state: the stream reaching `signed-out`.
 */
export function RealtimeMount() {
	const tenant = tenantSegment(usePathname());
	const userId = useViewer().viewer?.id ?? null;
	// The App Router's router object is stable across renders, so it does not restart the stream.
	const router = useRouter();

	useEffect(() => {
		if (userId === null) return; // nobody signed in: nothing to stream
		return startRealtime({
			userId,
			tenant,
			queryClient: getQueryClient(tenant),
			// The address is no longer ours to read: let the server decide what to render instead.
			onRemoved: () => router.refresh(),
			// The handshake names the server's build: a different one from this page's means Alethia
			// was updated under it (the new-version banner, and `stale-client` failures, #10094).
			onServerBuild: (build) => markVersionSkew(isBuildSkew(currentBuildId(), build)),
			// …and announces a maintenance window, which the banner slot shows (#10094).
			onMaintenance: (notice) => setMaintenanceNotice(notice ?? null),
		});
	}, [userId, tenant, router]);

	return (
		<>
			<ConnectionIndicator />
			<SessionEnded />
		</>
	);
}

/**
 * "Live updates paused", raised into the shell's one banner slot at its lowest priority (SPEC §5.6,
 * which closes the design question #6115 left open). It used to be a fixed pill under the header on
 * the toast rung; the slot is in the document flow, so it covers nothing, and its status region is
 * present from page load, so the sentence is announced politely when it appears. Reload is its action.
 *
 * A stream that reports `signed-out` ends the session state, and the banner then says nothing: the
 * session-ended dialog is what the person is shown, whichever source ended the session, and a
 * "paused" line behind it would be about a stream that cannot come back.
 */
function ConnectionIndicator() {
	const { state, hasBeenLive, noticeable } = useRealtimeConnection();
	const t = useTranslations("shell.realtime");
	const words = useTranslations("shell.banner");
	const sessionEnded = useSessionState((session) => session.status === "ended");
	useEffect(() => {
		if (state === "signed-out") endSession();
	}, [state]);
	const reload = useCallback(() => window.location.reload(), []);
	const quiet = !noticeable || sessionEnded || state === "signed-out";
	useSystemBanner(
		"live-paused",
		quiet
			? null
			: hasBeenLive
				? { message: t("paused"), action: { label: words("reload"), onSelect: reload } }
				: { message: t("connecting") }, // nothing was live yet, so nothing is "paused"
	);
	return null;
}
