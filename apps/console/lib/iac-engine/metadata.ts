// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one reader of `execution_metadata.iac_engine` (IAC-P2f, docs/design/iac-engine-selection.md
// §4.3–§4.4). The runner writes that object unsigned, so every surface that shows it — the run page,
// MCP `get_plan_result`, the audit row — reads it through this parser and never off the raw blob: a
// malformed or partial object becomes `null` or a field-level default here, once, instead of a
// different guess in each reader.
//
// A job from before the resolver (IAC-P0a) carries only `requested`, `ran`, `source` and, when the two
// disagreed, `reason`. It maps `resolved` from `ran` and `step` to null, as the spec says.

import { z } from "zod";
import type {
	IacEngineAuditedCode,
	IacEngineStep,
	IacEngineWarning,
} from "@/types/jsonb.types";

/** Every deciding step the resolver can report, in the spec's order. */
export const IAC_ENGINE_STEPS = [
	"pin",
	"version_file",
	"required_version",
	"default",
	"held",
	"plan",
] as const satisfies readonly IacEngineStep[];

/** The warning-level codes the audit row records (`engine_raised` is a notice and is not audited). */
export const IAC_ENGINE_AUDITED_CODES = [
	"engine_eol",
	"engine_flagged",
	"engine_unlisted",
] as const satisfies readonly IacEngineAuditedCode[];

const stepSchema = z.enum(IAC_ENGINE_STEPS);
const auditedCodeSchema = z.enum(IAC_ENGINE_AUDITED_CODES);

/** A string the runner may have left out or sent empty: both read as absent (null). */
function text(v: string | undefined): string | null {
	return v !== undefined && v.trim() !== "" ? v : null;
}

const warningSchema = z.object({
	code: z.string().min(1),
	level: z.enum(["warning", "notice"]),
	message: z.string().min(1),
});

const engineSchema = z.object({
	requested: z.string().optional(),
	resolved: z.string().optional(),
	ran: z.string().optional(),
	source: z.string().optional(),
	step: z.string().optional(),
	reason: z.string().optional(),
	raised: z.boolean().optional(),
	// A finding that does not parse is dropped on its own; it does not discard the whole engine.
	warnings: z.array(z.unknown()).optional(),
});

/** The engine of one job, normalised for display and for MCP. */
export interface IacEngineView {
	/** What the deciding step asked for. */
	requested: string;
	/** What the job ran with (after the ratchet); a pre-P2 job's `ran`. */
	resolved: string;
	/** What the binary reported, or null when it was not read. */
	ran: string | null;
	/** Where the binary came from (baked | path | cache | download), or null when unrecorded. */
	source: string | null;
	/** The deciding step, or null on a pre-P2 job (or a step this console does not know). */
	step: IacEngineStep | null;
	/** The one-line why; empty when the runner recorded none. */
	reason: string;
	/** True when the ratchet raised `requested` to the engine that last applied the environment. */
	raised: boolean;
	/** The resolver's findings, in the runner's order. */
	warnings: IacEngineWarning[];
}

/**
 * Parse `execution_metadata.iac_engine` into its view, or null when the job recorded no engine (or
 * recorded something that names no version at all).
 */
export function parseIacEngine(metadata: { iac_engine?: unknown } | null | undefined): IacEngineView | null {
	const raw = metadata?.iac_engine;
	if (raw === undefined || raw === null) return null;
	const parsed = engineSchema.safeParse(raw);
	if (!parsed.success) return null;
	const e = parsed.data;
	const ran = text(e.ran);
	const resolved = text(e.resolved) ?? ran ?? text(e.requested);
	const requested = text(e.requested) ?? resolved;
	if (!requested || !resolved) return null;
	const step = stepSchema.safeParse(e.step);
	const warnings: IacEngineWarning[] = [];
	for (const w of e.warnings ?? []) {
		const one = warningSchema.safeParse(w);
		if (one.success) warnings.push(one.data);
	}
	return {
		requested,
		resolved,
		ran,
		source: text(e.source),
		step: step.success ? step.data : null,
		reason: text(e.reason) ?? "",
		raised: e.raised === true,
		warnings,
	};
}

/**
 * The audited codes among an engine's warning-level findings, de-duplicated, in the runner's order.
 * Empty when the engine carries none: such a job writes no audit row.
 */
export function auditedWarningCodes(engine: IacEngineView): IacEngineAuditedCode[] {
	const out: IacEngineAuditedCode[] = [];
	for (const w of engine.warnings) {
		if (w.level !== "warning") continue;
		const code = auditedCodeSchema.safeParse(w.code);
		if (code.success && !out.includes(code.data)) out.push(code.data);
	}
	return out;
}

/** The MCP `get_plan_result.iac_engine` shape: the view without the binary's source. */
export type PlanIacEngine = Omit<IacEngineView, "source">;

/** The engine `get_plan_result` reports for a job's metadata, or null when it recorded none. */
export function planIacEngine(metadata: { iac_engine?: unknown } | null | undefined): PlanIacEngine | null {
	const view = parseIacEngine(metadata);
	if (!view) return null;
	return {
		requested: view.requested,
		resolved: view.resolved,
		ran: view.ran,
		step: view.step,
		reason: view.reason,
		raised: view.raised,
		warnings: view.warnings,
	};
}
