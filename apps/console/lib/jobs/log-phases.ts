// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The structure the Log tab draws over a job's log: its PHASES, read from the markers the runner
// writes on the SYSTEM stream (Jobs S6, packages/core/jobctl), and the lines worth a tick on the
// match strip (errors and warnings). Pure: the tab hands in the lines it holds.
//
// The marker format is the runner's (`jobctl.Marker` / `jobctl.EndMarker`):
//
//     ::phase <slug> <RFC 3339 time>
//     ::phase end <RFC 3339 time> <succeeded|failed|cancelled>
//
// A log with no markers (a job run before S6, or a runner not yet updated) is one unnamed section,
// so the tab draws it as it always did.

/** The fields of a log line this module reads. */
export interface PhaseLogLine {
	text: string;
	stream_type: string | null;
}

/** The phases the runner names, in the order a job passes through them. */
export const LOG_PHASES = ["prepare", "plan", "verify", "apply", "configure"] as const;

/** One phase slug. */
export type LogPhase = (typeof LOG_PHASES)[number];

/** How a job ended, as its end marker says. */
export type LogOutcome = "succeeded" | "failed" | "cancelled";

/** A parsed marker line. */
export type PhaseMarker = { kind: "phase"; phase: LogPhase; at: string } | { kind: "end"; at: string; outcome: LogOutcome };

/** One stretch of the log under one phase. Indexes are positions in the lines handed in. */
export interface LogSection {
	/** The phase, or null for the lines before the first marker (or a log with none). */
	phase: LogPhase | null;
	/** The first line of the section (the line after its marker). */
	start: number;
	/** One past its last line. */
	end: number;
	/** When the phase began, from its marker; null for the unnamed section. */
	startedAt: string | null;
	/** When it ended: the next marker's time; null while it is still running. */
	endedAt: string | null;
}

/** What {@link buildLogSections} finds. */
export interface LogStructure {
	sections: LogSection[];
	/** The positions of the marker lines themselves, which the tab does not draw as text. */
	markers: ReadonlySet<number>;
	/** How the job ended, when its end marker is in the log. */
	outcome: LogOutcome | null;
}

/** Whether `slug` is one of the phases. */
function isPhase(slug: string): slug is LogPhase {
	return LOG_PHASES.some((p) => p === slug);
}

/** Whether `word` is one of the outcomes an end marker names. */
function isOutcome(word: string): word is LogOutcome {
	return word === "succeeded" || word === "failed" || word === "cancelled";
}
const MARKER = /^::phase (\S+) (\S+)(?: (\S+))?$/;

/** The marker a line carries, or null. Only the SYSTEM stream carries markers: a job's own output cannot forge one. */
export function parsePhaseMarker(line: PhaseLogLine): PhaseMarker | null {
	if ((line.stream_type ?? "").toUpperCase() !== "SYSTEM") return null;
	const m = MARKER.exec(line.text.trim());
	if (!m) return null;
	const [, slug, at, outcome] = m;
	if (!slug || !at || Number.isNaN(Date.parse(at))) return null;
	if (slug === "end") {
		return outcome !== undefined && isOutcome(outcome) ? { kind: "end", at, outcome } : null;
	}
	if (outcome !== undefined || !isPhase(slug)) return null;
	return { kind: "phase", phase: slug, at };
}

/** The sections and markers of a log. */
export function buildLogSections(lines: readonly PhaseLogLine[]): LogStructure {
	const sections: LogSection[] = [];
	const markers = new Set<number>();
	let outcome: LogOutcome | null = null;
	let current: LogSection = { phase: null, start: 0, end: 0, startedAt: null, endedAt: null };
	lines.forEach((line, i) => {
		const marker = parsePhaseMarker(line);
		if (marker === null) return;
		markers.add(i);
		current.end = i;
		if (current.phase !== null) current.endedAt = marker.at;
		if (current.phase !== null || current.end > current.start) sections.push(current);
		if (marker.kind === "end") {
			outcome = marker.outcome;
			current = { phase: null, start: i + 1, end: i + 1, startedAt: null, endedAt: null };
			return;
		}
		current = { phase: marker.phase, start: i + 1, end: i + 1, startedAt: marker.at, endedAt: null };
	});
	current.end = lines.length;
	if (current.phase !== null || current.end > current.start || sections.length === 0) sections.push(current);
	return { sections, markers, outcome };
}

/** The kind of a line worth a tick on the match strip. */
export type LogTickKind = "error" | "warning";

const ERROR_LINE = /^[\s│|]*(error:|fatal:|panic:)/i;
const WARNING_LINE = /^[\s│|]*warning:/i;

/** Whether a line is an error or a warning, by its stream and its first word. */
export function tickKindOf(line: PhaseLogLine): LogTickKind | null {
	if ((line.stream_type ?? "").toUpperCase() === "STDERR" || ERROR_LINE.test(line.text)) return "error";
	if (WARNING_LINE.test(line.text)) return "warning";
	return null;
}

/** The positions of the error and warning lines, in order. */
export function logTicks(lines: readonly PhaseLogLine[]): { index: number; kind: LogTickKind }[] {
	const ticks: { index: number; kind: LogTickKind }[] = [];
	lines.forEach((line, index) => {
		const kind = tickKindOf(line);
		if (kind !== null) ticks.push({ index, kind });
	});
	return ticks;
}
