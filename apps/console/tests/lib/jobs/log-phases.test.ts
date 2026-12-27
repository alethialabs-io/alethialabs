// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { expandLogLines, splitLogChunk } from "@/lib/jobs/log-lines";
import { buildLogSections, logTicks, parsePhaseMarker, tickKindOf } from "@/lib/jobs/log-phases";

const sys = (text: string) => ({ text, stream_type: "SYSTEM" });
const out = (text: string) => ({ text, stream_type: "STDOUT" });

describe("splitLogChunk / expandLogLines — a row is a chunk, the tab draws lines", () => {
	it("drops ONE trailing newline and splits on the rest (the server's rule too)", () => {
		expect(splitLogChunk("a\nb\n")).toEqual(["a", "b"]);
		expect(splitLogChunk("a\n\n")).toEqual(["a", ""]);
		expect(splitLogChunk("no newline")).toEqual(["no newline"]);
	});

	it("numbers lines across chunks and keys them by chunk and place", () => {
		const lines = expandLogLines([
			{ id: 7, log_chunk: "one\ntwo\n", stream_type: "STDOUT", created_at: "t" },
			{ id: 9, log_chunk: "three", stream_type: "STDERR", created_at: "u" },
		]);
		expect(lines.map((l) => [l.key, l.text, l.stream_type])).toEqual([
			["7:1", "one", "STDOUT"],
			["7:2", "two", "STDOUT"],
			["9:1", "three", "STDERR"],
		]);
	});
});

describe("parsePhaseMarker — the runner's ::phase lines (Jobs S6)", () => {
	it("reads a phase and an end marker", () => {
		expect(parsePhaseMarker(sys("::phase apply 2026-12-26T13:03:05Z"))).toEqual({ kind: "phase", phase: "apply", at: "2026-12-26T13:03:05Z" });
		expect(parsePhaseMarker(sys("::phase end 2026-12-26T13:09:00.5Z failed\n"))).toEqual({
			kind: "end",
			at: "2026-12-26T13:09:00.5Z",
			outcome: "failed",
		});
	});

	it("refuses anything else — and anything not on the SYSTEM stream, which the job cannot write", () => {
		for (const line of [
			out("::phase apply 2026-12-26T13:03:05Z"),
			sys("::phase nope 2026-12-26T13:03:05Z"),
			sys("::phase apply yesterday"),
			sys("::phase apply 2026-12-26T13:03:05Z extra"),
			sys("::phase end 2026-12-26T13:03:05Z exploded"),
			sys("::phase end 2026-12-26T13:03:05Z"),
			sys("▸ Job claimed"),
		]) {
			expect(parsePhaseMarker(line)).toBeNull();
		}
	});
});

describe("buildLogSections", () => {
	it("cuts the log at its markers, with times, and leaves the markers out of the text", () => {
		const s = buildLogSections([
			out("▸ Job claimed"),
			sys("::phase prepare 2026-12-26T13:00:00Z"),
			out("init"),
			sys("::phase plan 2026-12-26T13:01:00Z"),
			out("plan 1"),
			out("plan 2"),
			sys("::phase end 2026-12-26T13:02:00Z succeeded"),
		]);
		expect(s.sections).toEqual([
			{ phase: null, start: 0, end: 1, startedAt: null, endedAt: null },
			{ phase: "prepare", start: 2, end: 3, startedAt: "2026-12-26T13:00:00Z", endedAt: "2026-12-26T13:01:00Z" },
			{ phase: "plan", start: 4, end: 6, startedAt: "2026-12-26T13:01:00Z", endedAt: "2026-12-26T13:02:00Z" },
		]);
		expect([...s.markers]).toEqual([1, 3, 6]);
		expect(s.outcome).toBe("succeeded");
	});

	it("a running phase has no end yet", () => {
		const s = buildLogSections([sys("::phase apply 2026-12-26T13:00:00Z"), out("Creating…")]);
		expect(s.sections).toEqual([{ phase: "apply", start: 1, end: 2, startedAt: "2026-12-26T13:00:00Z", endedAt: null }]);
		expect(s.outcome).toBeNull();
	});

	it("a log with no markers is one unnamed section, so it is drawn as before", () => {
		expect(buildLogSections([out("a"), out("b")]).sections).toEqual([{ phase: null, start: 0, end: 2, startedAt: null, endedAt: null }]);
		expect(buildLogSections([]).sections).toEqual([{ phase: null, start: 0, end: 0, startedAt: null, endedAt: null }]);
	});
});

describe("tickKindOf / logTicks — the match strip's error and warning ticks", () => {
	it("marks stderr and error lines as errors, warning lines as warnings", () => {
		expect(tickKindOf({ text: "anything", stream_type: "STDERR" })).toBe("error");
		expect(tickKindOf(out("│ Error: creating EC2 Instance"))).toBe("error");
		expect(tickKindOf(out("panic: runtime error"))).toBe("error");
		expect(tickKindOf(out("Warning: deprecated attribute"))).toBe("warning");
		expect(tickKindOf(out("no errors here"))).toBeNull();
		expect(logTicks([out("ok"), out("Error: x"), out("Warning: y")])).toEqual([
			{ index: 1, kind: "error" },
			{ index: 2, kind: "warning" },
		]);
	});
});
