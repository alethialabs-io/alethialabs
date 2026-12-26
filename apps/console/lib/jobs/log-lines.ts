// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A job log's LINES, from its chunks. A `job_logs` row is what the runner buffered in about a
// second (apps/runner/internal/agent/logger.go), so one row can hold many lines, and the Log tab
// numbers, finds and draws lines. The rule is one, and the server's find, window read and download
// use it too (lib/jobs/log-reads.ts, app/api/stream/jobs/[id]/download/route.ts): a chunk minus ONE
// trailing newline, split on newlines.

/** The fields of a log row a line is cut from. */
export interface LogChunk {
	id: number;
	log_chunk: string;
	stream_type: string | null;
	created_at: string;
}

/** One line of a job's log. */
export interface LogLine {
	/** Unique in the log: the chunk's id and the line's place in it. */
	key: string;
	/** The chunk's id: lines of one chunk share it. */
	id: number;
	text: string;
	stream_type: string | null;
	created_at: string;
}

/** The lines of one chunk's text. */
export function splitLogChunk(chunk: string): string[] {
	return (chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk).split("\n");
}

/** Every line of `chunks`, in order. */
export function expandLogLines(chunks: readonly LogChunk[]): LogLine[] {
	const lines: LogLine[] = [];
	for (const chunk of chunks) {
		splitLogChunk(chunk.log_chunk).forEach((text, i) => {
			lines.push({ key: `${chunk.id}:${i + 1}`, id: chunk.id, text, stream_type: chunk.stream_type, created_at: chunk.created_at });
		});
	}
	return lines;
}
