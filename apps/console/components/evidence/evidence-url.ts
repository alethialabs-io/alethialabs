// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page's view state in the address (SPEC §5): which environment is selected (`env`) and
// which window is open over it (`open`, with `phase`, `check`, `mode`, `apply`). The filters are the
// filter store's (`search`, `state`, `project`, `cloud`, useFilterUrlSync). Every window is
// deep-linkable — `?env=billing/prod&open=controls&phase=attempt` is what the stopped-deploy alert
// links to — and a value this module does not know reads as absent, never as a crash.
//
// Pure and client-safe: it reads a `URLSearchParams`-like and returns patches for
// `hrefWithParamPatch` (lib/query/view-url-params.ts).

import { isDay } from "@/lib/evidence/as-of";
import { type CheckKey, isCheckKey } from "@/lib/evidence/check-names";
import type { ParamPatch } from "@/lib/query/view-url-params";

/** The windows the page opens (`open=`). */
export const MODALS = ["receipt", "controls", "drift", "exception", "history", "export"] as const;

/** One window. */
export type ModalKey = (typeof MODALS)[number];

/** Which checks the Checks window shows (`phase=`). */
export type CheckPhase = "before" | "after" | "attempt";

/** The drift window's step (`mode=`): the detail, or the redeploy explanation. */
export type DriftMode = "detail" | "redeploy";

/** What the Export window bundles: this environment, every production one, or everything visible. */
export type ExportScope = "env" | "prod" | "all";

/** The Exception window's step: the exception itself, granting one (`mode=new`), or ending it (`mode=end`). */
export type ExceptionMode = "view" | "new" | "end" | "renew";

/** Everything the address says about the view. */
export interface EvidenceView {
	/** `<project slug or id>/<environment name>`, or null for "the first row". */
	env: string | null;
	open: ModalKey | null;
	phase: CheckPhase;
	check: CheckKey | null;
	/** For the exception window: the job whose exception is shown. */
	exception: string | null;
	driftMode: DriftMode;
	/** For the exception window: which step (`mode=new|end`; the exception itself otherwise). */
	exceptionMode: ExceptionMode;
	/** For the Export window: what to include (`scope=`). */
	exportScope: ExportScope;
	/** History → Receipt: the window was reached from History, so it shows "‹ History". */
	fromHistory: boolean;
	/**
	 * "As of" a day (`at=YYYY-MM-DD`, SPEC §2.6): the chain as it stood at the end of that day in the
	 * reader's time zone. Null is today. Not a window's param, so it stays while windows open and close.
	 */
	at: string | null;
}

/** The params this module owns — cleared together when a window closes. */
const MODAL_PARAMS = ["open", "phase", "check", "mode", "apply", "job", "from", "scope"] as const;

/** A reader over search params (`URLSearchParams` or Next's `ReadonlyURLSearchParams`). */
interface ParamReader {
	get(name: string): string | null;
}

/** Narrows `open=` to a window. */
function isModal(value: string | null): value is ModalKey {
	return MODALS.some((m) => m === value);
}

/** Reads the view from the address. */
export function readView(params: ParamReader): EvidenceView {
	const open = params.get("open");
	const phase = params.get("phase");
	const check = params.get("check");
	return {
		env: params.get("env"),
		open: isModal(open) ? open : null,
		phase: phase === "after" || phase === "attempt" ? phase : "before",
		check: isCheckKey(check) ? check : null,
		exception: params.get("job"),
		driftMode: params.get("mode") === "redeploy" ? "redeploy" : "detail",
		exceptionMode: exceptionModeOf(params.get("mode")),
		exportScope: params.get("scope") === "prod" ? "prod" : params.get("scope") === "all" ? "all" : "env",
		fromHistory: params.get("from") === "history",
		at: isDay(params.get("at")) ? params.get("at") : null,
	};
}

/** The `env=` value for an environment: its project's slug (else id) and its name. */
export function envParam(row: { projectSlug: string | null; projectId: string; environmentName: string }): string {
	return `${row.projectSlug ?? row.projectId}/${row.environmentName}`;
}

/** Selects an environment, closing any window (a window belongs to the environment it opened on). */
export function selectPatch(env: string): ParamPatch {
	return { env, ...closePatch() };
}

/** Closes the open window. */
export function closePatch(): ParamPatch {
	return Object.fromEntries(MODAL_PARAMS.map((p) => [p, null]));
}

/** Opens a window, replacing whatever was open. Extra params are the window's own (`phase`, `job`, …). */
export function openPatch(open: ModalKey, extra: ParamPatch = {}): ParamPatch {
	return { ...closePatch(), open, ...extra };
}

/** Shows the chain as of `day`, closing any window; null goes back to today. */
export function atPatch(day: string | null): ParamPatch {
	return { ...closePatch(), at: day };
}

/** The Exception window's step from its `mode` param; anything unknown is the view. */
function exceptionModeOf(mode: string | null): ExceptionMode {
	return mode === "end" || mode === "new" || mode === "renew" ? mode : "view";
}
