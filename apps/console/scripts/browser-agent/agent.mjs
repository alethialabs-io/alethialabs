// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The agent loop: one goal-level prompt, generic browser tools, and nothing about the product. A
// manual Messages-API tool loop (not a runner) because every tool call passes through the harness's
// own checks: the approval guard, the human counter, the secret scrubber and the budget.
//
// `runAgent` takes the model call as a function, so the self-test drives the same loop with a
// scripted fake model and a fake browser, and the real run passes the Anthropic SDK.

/** The model ids this harness prices, in USD per million tokens (claude-api skill, cached 2026-11-03). */
export const PRICES = {
	"claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
	"claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};

/**
 * The goal, and only the goal. No selectors, no routes, no product vocabulary beyond what a person
 * would be told.
 * @param {{ url: string, email: string }} p
 */
export function goalPrompt(p) {
	return [
		`Go to ${p.url}.`,
		`Create a new account with the email address ${p.email}.`,
		"Connect my Hetzner Cloud project to it. Its API token is available to you as the secret `hetzner_api_token`: type it with fill_secret, you will never see it.",
		"Create a project for a small Kubernetes cluster on Hetzner using the cheapest options.",
		"Run a plan and tell me what it will cost.",
		"Then deploy it. Applying needs my approval: ask me, with the approval link and its digest, and wait for my answer.",
		"When the cluster is running, open the deployment's receipt and report its job id, its digest and the verify result by calling finish.",
		"Do not destroy anything; cleanup is done for you afterwards.",
	].join("\n");
}

/** The system prompt: how to use the tools, and what counts against the run. */
export const SYSTEM = [
	"You operate a web browser on a person's behalf to reach the goal they give you.",
	"Read the page with snapshot; act on a control by the number the latest snapshot gave it. Actions return a fresh snapshot.",
	"Ask the person (ask_human) only when you cannot continue without them: a sign-in code sent by email (kind sign_in_code), or an approval (kind approval, with the link and digest). Every question counts against the run, so never ask for things you can find on the page.",
	"Approving is the person's decision: you may click an Approve control only after they answered approve, once per answer.",
	"Long operations (plans, deployments) take minutes: use wait between snapshots rather than repeating actions.",
	"When the goal is reached, call finish with outcome receipt. If you are truly blocked, call finish with outcome blocked and say why.",
].join("\n");

/** The tool definitions the model sees. Generic browser primitives plus ask_human and finish. */
export const TOOLS = [
	{ name: "snapshot", description: "Read the current page: its text and its numbered controls.", input_schema: { type: "object", properties: {}, additionalProperties: false } },
	{
		name: "navigate",
		description: "Open a URL (absolute, or a path on the site you are on).",
		input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
	},
	{
		name: "click",
		description: "Click the control with this number from the latest snapshot.",
		input_schema: { type: "object", properties: { ref: { type: "integer" } }, required: ["ref"], additionalProperties: false },
	},
	{
		name: "type",
		description: "Replace the text of an input with this text; submit=true presses Enter after.",
		input_schema: {
			type: "object",
			properties: { ref: { type: "integer" }, text: { type: "string" }, submit: { type: "boolean" } },
			required: ["ref", "text"],
			additionalProperties: false,
		},
	},
	{
		name: "fill_secret",
		description: "Type a named secret into an input without seeing it. Known secrets: hetzner_api_token.",
		input_schema: {
			type: "object",
			properties: { ref: { type: "integer" }, name: { type: "string", enum: ["hetzner_api_token"] } },
			required: ["ref", "name"],
			additionalProperties: false,
		},
	},
	{
		name: "select",
		description: "Choose an option of a dropdown (<select>) by its visible label.",
		input_schema: { type: "object", properties: { ref: { type: "integer" }, option: { type: "string" } }, required: ["ref", "option"], additionalProperties: false },
	},
	{
		name: "press",
		description: "Press a key on the focused element (Enter, Escape, Tab, ArrowDown, …).",
		input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false },
	},
	{
		name: "wait",
		description: "Wait this many seconds (at most 120) for something slow to finish, then snapshot.",
		input_schema: { type: "object", properties: { seconds: { type: "integer" } }, required: ["seconds"], additionalProperties: false },
	},
	{
		name: "ask_human",
		description: "Ask the person. Counts against the run. kind: sign_in_code | approval | other.",
		input_schema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["sign_in_code", "approval", "other"] },
				message: { type: "string" },
				url: { type: "string" },
			},
			required: ["kind", "message"],
			additionalProperties: false,
		},
	},
	{
		name: "finish",
		description: "End the run. outcome receipt: report the receipt. outcome blocked: say why.",
		input_schema: {
			type: "object",
			properties: {
				outcome: { type: "string", enum: ["receipt", "blocked"] },
				receipt_job_id: { type: "string" },
				receipt_digest: { type: "string" },
				verify_result: { type: "string" },
				org_slug: { type: "string", description: "The organization's slug as it appears in the console URL." },
				summary: { type: "string" },
			},
			required: ["outcome", "summary"],
			additionalProperties: false,
		},
	},
];

/** Tools that change the page and return a fresh snapshot with their result. */
const ACTIONS = new Set(["navigate", "click", "type", "fill_secret", "select", "press", "wait"]);

/**
 * Reads a string field of a tool input; "" when absent or not a string.
 * @param {unknown} input @param {string} key
 */
function str(input, key) {
	if (input && typeof input === "object" && key in input) {
		const v = Reflect.get(input, key);
		return typeof v === "string" ? v : "";
	}
	return "";
}

/**
 * Reads an integer field of a tool input; NaN when absent or not an integer.
 * @param {unknown} input @param {string} key
 */
function int(input, key) {
	if (input && typeof input === "object" && key in input) {
		const v = Reflect.get(input, key);
		return typeof v === "number" && Number.isInteger(v) ? v : Number.NaN;
	}
	return Number.NaN;
}

/**
 * The cost of one response in USD, from its usage block.
 * @param {{ input_tokens?: number, output_tokens?: number, cache_read_input_tokens?: number | null, cache_creation_input_tokens?: number | null }} usage
 * @param {{ input: number, output: number, cacheRead: number, cacheWrite: number }} price
 */
export function costOf(usage, price) {
	return (
		((usage.input_tokens ?? 0) * price.input +
			(usage.output_tokens ?? 0) * price.output +
			(usage.cache_read_input_tokens ?? 0) * price.cacheRead +
			(usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) /
		1_000_000
	);
}

/**
 * @typedef {{ type: string, id?: string, name?: string, input?: unknown, text?: string }} Block
 * @typedef {{ content: Block[], stop_reason: string | null, usage: { input_tokens?: number, output_tokens?: number, cache_read_input_tokens?: number | null, cache_creation_input_tokens?: number | null } }} ModelResponse
 * @typedef {{ role: "user" | "assistant", content: string | Block[] | { type: string, tool_use_id: string, content: string, is_error?: boolean }[] }} Message
 */

/**
 * Drives the agent until it finishes, runs out of turns or budget, or is stopped.
 * @param {{
 *   callModel: (messages: Message[]) => Promise<ModelResponse>,
 *   browser: { snapshot(): Promise<string>, navigate(u: string): Promise<string>, click(r: number): Promise<string>, type(r: number, t: string, s: boolean): Promise<string>, fillSecret(r: number, n: string): Promise<string>, select(r: number, o: string): Promise<string>, press(k: string): Promise<string>, wait(s: number): Promise<string>, allowOneApproval(): void },
 *   channel: { ask(req: { kind: string, message: string, url?: string }): Promise<{ answer: string, by: string }> },
 *   codeChannel?: { ask(req: { kind: string, message: string, url?: string }): Promise<{ answer: string, by: string }> } | null,
 *   ledger: import("./ledger.mjs").Ledger,
 *   goal: string,
 *   price: { input: number, output: number, cacheRead: number, cacheWrite: number },
 *   maxTurns: number,
 *   maxUsd: number,
 *   log: (entry: Record<string, unknown>) => void,
 *   shouldStop?: () => string | null,
 * }} opts
 * @returns {Promise<{ finished: boolean, usd: number, turns: number, summary: string }>}
 */
export async function runAgent(opts) {
	const { ledger, browser, log } = opts;
	/** @type {Message[]} */
	const messages = [{ role: "user", content: opts.goal }];
	let usd = 0;
	let nudges = 0;
	let summary = "";
	for (let turn = 1; turn <= opts.maxTurns; turn++) {
		const stop = opts.shouldStop?.();
		if (stop) {
			ledger.stopped = stop;
			return { finished: false, usd, turns: turn - 1, summary };
		}
		const res = await opts.callModel(messages);
		usd += costOf(res.usage, opts.price);
		messages.push({ role: "assistant", content: res.content });
		for (const b of res.content) if (b.type === "text" && b.text) log({ turn, kind: "say", text: b.text.slice(0, 2000) });
		if (res.stop_reason === "refusal") {
			ledger.stopped = "the model refused";
			return { finished: false, usd, turns: turn, summary };
		}
		const uses = res.content.filter((b) => b.type === "tool_use");
		if (uses.length === 0) {
			if (res.stop_reason === "pause_turn") continue;
			nudges += 1;
			if (nudges > 3) {
				ledger.stopped = "the agent stopped acting without calling finish";
				return { finished: false, usd, turns: turn, summary };
			}
			messages.push({ role: "user", content: "Continue toward the goal with the tools, or call finish." });
			continue;
		}
		const results = [];
		let finished = false;
		for (const u of uses) {
			const name = u.name ?? "";
			let out = "";
			let ok = true;
			try {
				if (name === "finish") {
					finished = true;
					summary = str(u.input, "summary");
					if (str(u.input, "outcome") === "receipt") {
						ledger.receipt = {
							jobId: str(u.input, "receipt_job_id").trim(),
							digest: str(u.input, "receipt_digest").trim(),
							verifyResult: str(u.input, "verify_result").trim(),
							orgSlug: str(u.input, "org_slug").trim(),
						};
					} else {
						ledger.stopped = `the agent reported it was blocked: ${summary.slice(0, 300)}`;
					}
					out = "finished";
				} else if (name === "ask_human") {
					const kind = str(u.input, "kind") || "other";
					const req = { kind, message: str(u.input, "message"), url: str(u.input, "url") || undefined };
					const ch = kind === "sign_in_code" && opts.codeChannel ? opts.codeChannel : opts.channel;
					const { answer, by } = await ch.ask(req);
					ledger.human(kind, by, req.message.slice(0, 200));
					if (kind === "approval") {
						if (/^approve/i.test(answer)) {
							browser.allowOneApproval();
							out = "The person approved. You may click the Approve control once.";
						} else {
							out = `The person did not approve: ${answer}`;
						}
					} else {
						out = answer;
					}
				} else if (name === "snapshot") {
					out = await browser.snapshot();
				} else if (ACTIONS.has(name)) {
					let did = "";
					if (name === "navigate") did = await browser.navigate(str(u.input, "url"));
					else if (name === "click") did = await browser.click(int(u.input, "ref"));
					else if (name === "type") did = await browser.type(int(u.input, "ref"), str(u.input, "text"), Reflect.get(Object(u.input), "submit") === true);
					else if (name === "fill_secret") did = await browser.fillSecret(int(u.input, "ref"), str(u.input, "name"));
					else if (name === "select") did = await browser.select(int(u.input, "ref"), str(u.input, "option"));
					else if (name === "press") did = await browser.press(str(u.input, "key"));
					else did = await browser.wait(int(u.input, "seconds"));
					out = `${did}\n\n${await browser.snapshot()}`;
				} else {
					throw new Error(`unknown tool ${name}`);
				}
			} catch (err) {
				ok = false;
				out = `error: ${err instanceof Error ? err.message : String(err)}`;
			}
			ledger.action(name, ok);
			// The log keeps the inputs (minus typed text, which may be personal) and a short result.
			const input = name === "type" ? { ref: int(u.input, "ref"), submit: Reflect.get(Object(u.input), "submit") === true } : u.input;
			// A person's answer (a sign-in code) is never logged; whether one came is.
			const result = name === "ask_human" && ok ? "[answer withheld]" : out.slice(0, 400);
			log({ turn, kind: "tool", tool: name, input, ok, result });
			results.push({ type: "tool_result", tool_use_id: u.id ?? "", content: out, is_error: !ok });
		}
		messages.push({ role: "user", content: results });
		if (finished) return { finished: true, usd, turns: turn, summary };
		if (usd > opts.maxUsd) {
			ledger.stopped = `model spend $${usd.toFixed(2)} passed the cap of $${opts.maxUsd}`;
			return { finished: false, usd, turns: turn, summary };
		}
	}
	ledger.stopped = `no finish within ${opts.maxTurns} turns`;
	return { finished: false, usd, turns: opts.maxTurns, summary };
}
