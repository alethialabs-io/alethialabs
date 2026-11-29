// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The contract between the console's `/api/health` route and the status page that polls it: what
 * the page measures and how it judges each answer (`probes`), and the public summary payload it
 * serves (`summary`). Pure: no I/O, no Cloudflare or Node APIs.
 */

export {
	assertAuthorization,
	assertConsole,
	assertDatabase,
	assertInstaller,
	COMPONENTS,
	ENDPOINTS,
	INSTALLER_MARKERS,
	INSTALLER_SHEBANG,
	NO_CREDENTIAL,
	ORIGIN,
	readConsoleHealth,
	rollUp,
	statusOnly,
	type ComponentSpec,
	type ConsoleHealthBody,
	type EndpointResult,
	type EndpointSpec,
	type Health,
	type OverallState,
	type ProbeEnv,
	type Verdict,
} from "./probes";
export {
	FORCED_REFRESH_MS,
	SUMMARY_VERSION,
	type ComponentSummary,
	type DayRollup,
	type IncidentSummary,
	type Summary,
} from "./summary";
