// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ONE way the agent can get help from a person. Every answer through here is a human
// intervention and is counted by the caller; there is no uncounted path.
//
// Three channels:
//   stdin         a person at the terminal (local runs).
//   github-issue  CI: the harness posts a request comment on an issue and waits for a reply
//                 `/ba <nonce> <answer>` from an allowed login. A sign-in code is refused on a
//                 PUBLIC repository: a code posted there could be used by anyone who reads it first.
//   command       sign-in codes only: a configured shell command prints the code (a mailbox reader).
//                 Still counted: the bar counts sign-in codes as human clicks whatever fetched them.
//
// Answers are never logged by this module; the caller logs the kind and who answered.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

/** Sleeps for `ms` milliseconds. @param {number} ms */
function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

/**
 * @typedef {{ kind: string, message: string, url?: string }} HumanRequest
 * @typedef {{ answer: string, by: string }} HumanAnswer
 * @typedef {{ ask: (req: HumanRequest) => Promise<HumanAnswer> }} Channel
 */

/** A person at the terminal. @returns {Channel} */
export function stdinChannel() {
	return {
		async ask(req) {
			const rl = createInterface({ input: process.stdin, output: process.stderr });
			try {
				const prompt = `\n[human:${req.kind}] ${req.message}${req.url ? `\n  ${req.url}` : ""}\n> `;
				return { answer: (await rl.question(prompt)).trim(), by: "operator-at-terminal" };
			} finally {
				rl.close();
			}
		},
	};
}

/**
 * Reads a sign-in code from a command's stdout (for example a mailbox reader). The command is run
 * by `sh -c`; its output is not printed.
 * @param {string} command
 * @returns {Channel}
 */
export function commandChannel(command) {
	return {
		async ask(req) {
			if (req.kind !== "sign_in_code") throw new Error(`the command channel answers sign-in codes only, not ${req.kind}`);
			const r = spawnSync("sh", ["-c", command], { encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "ignore"] });
			const code = (r.stdout ?? "").trim();
			if (r.status !== 0 || !code) throw new Error(`the code command exited ${r.status} with no code`);
			return { answer: code, by: "code-command" };
		},
	};
}

/**
 * A GitHub issue as the channel. Replies must come from an allowed login and carry the nonce.
 * @param {{ repo: string, issue: number, token: string, approvers: string[], timeoutMs?: number, pollMs?: number, fetchImpl?: typeof fetch, api?: string }} opts
 * @returns {Channel}
 */
export function githubIssueChannel(opts) {
	const api = opts.api ?? "https://api.github.com";
	const f = opts.fetchImpl ?? fetch;
	const allowed = new Set(opts.approvers.map((a) => a.toLowerCase()));
	if (allowed.size === 0) throw new Error("the github-issue channel needs at least one approver login");
	/** One GitHub REST call. @param {string} method @param {string} path @param {unknown} [body] */
	async function gh(method, path, body) {
		const res = await f(`${api}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${opts.token}`,
				accept: "application/vnd.github+json",
				"content-type": "application/json",
				"user-agent": "alethia-browser-agent-harness",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
		return res.json();
	}
	/** @type {boolean | null} */
	let isPrivate = null;
	return {
		async ask(req) {
			if (req.kind === "sign_in_code") {
				if (isPrivate === null) isPrivate = Boolean((await gh("GET", `/repos/${opts.repo}`)).private);
				if (!isPrivate) throw new Error(`refusing to ask for a sign-in code on ${opts.repo}: it is public`);
			}
			const nonce = randomBytes(3).toString("hex");
			const posted = await gh("POST", `/repos/${opts.repo}/issues/${opts.issue}/comments`, {
				body: [
					`**Browser-agent run needs a person** (\`${req.kind}\`).`,
					"",
					req.message,
					req.url ? `\n${req.url}` : "",
					"",
					`Reply with \`/ba ${nonce} <answer>\`. For an approval, check the digest above and answer \`/ba ${nonce} approve\` or \`/ba ${nonce} reject\`; the run's own browser then makes the one click your answer allows.`,
				].join("\n"),
			});
			const since = posted.created_at;
			const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);
			const pattern = new RegExp(`^/ba\\s+${nonce}\\s+(.+)$`, "m");
			while (Date.now() < deadline) {
				await sleep(opts.pollMs ?? 15_000);
				const comments = await gh("GET", `/repos/${opts.repo}/issues/${opts.issue}/comments?since=${encodeURIComponent(since)}&per_page=100`);
				for (const c of comments) {
					const login = String(c.user?.login ?? "").toLowerCase();
					const m = pattern.exec(String(c.body ?? ""));
					if (m && allowed.has(login)) return { answer: m[1].trim(), by: login };
				}
			}
			throw new Error(`no answer to the ${req.kind} request within the timeout`);
		},
	};
}
