// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job log read by LINE NUMBER (Jobs S7): find over the whole log on the server, and a window
// read at any line.
//
// A `job_logs` row is a CHUNK, not a line: the runner ships what it buffered in the last second
// (apps/runner/internal/agent/logger.go), several lines at once. A line is what the Log tab draws:
// each chunk, minus one trailing newline, split on newlines, in id order — `splitLogChunk`
// (lib/jobs/log-lines.ts) on the client and `LINES_OF_JOB` below in SQL, which must agree, or a
// match found here would land on the wrong line. A line's number is its place in that order,
// counted from 1.
//
// The same visibility rule as every jobs read (lib/rpc/procedures/jobs.ts): the PDP's `view` on the
// job, then the job-visibility predicate, inside the reader's tenancy scope. A job the reader cannot
// see is refused as not found.

import "server-only";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { ActionRefusal } from "@/lib/actions/result";
import { authorize } from "@/lib/authz/guard";
import { type Tx, withScope } from "@/lib/db";
import { jobs } from "@/lib/db/schema";
import { jobVisibleTo } from "@/lib/jobs/visibility";

/** The most line numbers one find returns. `total` still counts every match. */
export const LOG_FIND_MAX_LINES = 2_000;

/** The shortest and longest text a find takes. */
export const LOG_FIND_MIN_CHARS = 2;
export const LOG_FIND_MAX_CHARS = 200;

/** The most lines one window read returns: the Log tab's window (`LOG_WINDOW`). */
export const LOG_WINDOW_MAX_LINES = 2_000;

/** What a find answers. */
export interface JobLogFind {
	/** The numbers of the matching lines, ascending; at most {@link LOG_FIND_MAX_LINES}. */
	lines: number[];
	/** Every matching line, including those past the cut. */
	total: number;
}

/** One line of a window read: its chunk's id and its place in the chunk, its text, stream and time. */
export interface JobLogWindowLine {
	id: number;
	/** The line's place in its chunk, from 1. */
	ord: number;
	text: string;
	stream_type: string | null;
	created_at: string;
}

/** Every line of job `jobId`, numbered: the SQL form of `splitLogChunk` over the log in id order. */
function linesOfJob(jobId: string): SQL {
	return sql`
		select row_number() over (order by l.id, s.ord) as n, l.id, s.ord, s.line, l.stream_type, l.created_at
		from job_logs l,
			lateral regexp_split_to_table(regexp_replace(l.log_chunk, E'\\n$', ''), E'\\n') with ordinality as s(line, ord)
		where l.job_id = ${jobId}
	`;
}

/** What a window read answers. */
export interface JobLogWindow {
	/** The number of the first line returned. */
	first: number;
	lines: JobLogWindowLine[];
}

/** Refuses (not-found) a job the reader cannot see; runs `read` in their scope otherwise. */
async function readVisibleJobLog<T>(jobId: string, read: (tx: Tx) => Promise<T>): Promise<T> {
	const actor = await authorize("view", { type: "job", id: jobId });
	const visible = await jobVisibleTo(actor);
	return withScope({ ownerId: actor.userId, orgId: actor.orgId }, async (tx) => {
		const [job] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, jobId), visible)).limit(1);
		if (!job) throw new ActionRefusal("not-found", "Job not found.");
		return read(tx);
	});
}

/**
 * The numbers of the lines of job `jobId` whose text contains `text`, case ignored. A plain
 * substring: nothing in `text` is a pattern (no `%`, `_` or regex), so a search for `50%` finds
 * `50%`.
 */
export async function findInJobLog(jobId: string, text: string): Promise<JobLogFind> {
	return readVisibleJobLog(jobId, async (tx) => {
		const rows = await tx.execute<{ n: number | string; total: number | string }>(sql`
			select t.n, count(*) over () as total
			from (${linesOfJob(jobId)}) t
			where strpos(lower(t.line), lower(${text})) > 0
			order by t.n
			limit ${LOG_FIND_MAX_LINES}
		`);
		const list = Array.from(rows);
		return { lines: list.map((r) => Number(r.n)), total: list.length === 0 ? 0 : Number(list[0]?.total ?? 0) };
	});
}

/** Up to `limit` lines of job `jobId` from line number `from` on. */
export async function readJobLogWindow(jobId: string, from: number, limit: number): Promise<JobLogWindow> {
	return readVisibleJobLog(jobId, async (tx) => {
		const rows = await tx.execute<{
			id: number | string;
			ord: number | string;
			line: string;
			stream_type: string | null;
			created_at: Date | string;
		}>(sql`
			select t.id, t.ord, t.line, t.stream_type, t.created_at
			from (${linesOfJob(jobId)}) t
			where t.n >= ${from}
			order by t.n
			limit ${Math.min(limit, LOG_WINDOW_MAX_LINES)}
		`);
		const lines = Array.from(rows).map((r) => ({
			id: Number(r.id),
			ord: Number(r.ord),
			text: r.line,
			stream_type: r.stream_type,
			created_at: new Date(r.created_at).toISOString(),
		}));
		return { first: from, lines };
	});
}
