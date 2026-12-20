// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Teardown for the browser-agent run: the Hetzner Cloud project the agent connects is DEDICATED to
// this harness, so "nothing left standing" is checkable as "the project is empty". The run refuses
// to start in a project that is not empty (`assertEmpty`), and teardown deletes every resource in it
// (`sweep`) and then lists again to prove zero are left. It goes through the Hetzner API with the
// same token the agent typed into the console, not through the console: teardown must work when
// the console, the runner or the agent is the thing that failed.
//
// NOT COVERED: Hetzner Object Storage buckets (S3 API, not the Cloud API). The prompt asks for the
// cheapest options, which need none; a run that created one is reported by the console, not here.

const API = "https://api.hetzner.cloud/v1";

/**
 * The resource kinds in deletion order: what holds others goes first. Servers and load balancers
 * release volumes, IPs, firewalls and networks; those then delete cleanly.
 */
export const KINDS = [
	"servers",
	"load_balancers",
	"volumes",
	"floating_ips",
	"primary_ips",
	"firewalls",
	"networks",
	"placement_groups",
	"certificates",
	"ssh_keys",
];

/** Sleeps for `ms` milliseconds. @param {number} ms */
function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

/**
 * A minimal Hetzner Cloud API client. The token is held in the closure and never returned.
 * @param {string} token
 * @param {{ base?: string, fetchImpl?: typeof fetch }} [opts]
 */
export function hetznerClient(token, opts = {}) {
	const base = opts.base ?? API;
	const f = opts.fetchImpl ?? fetch;
	/** Sends one request; throws on a non-2xx except 404 on DELETE. @param {string} method @param {string} path @param {unknown} [body] */
	async function call(method, path, body) {
		const res = await f(`${base}${path}`, {
			method,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		if (method === "DELETE" && res.status === 404) return null;
		const text = await res.text();
		if (!res.ok) throw new Error(`Hetzner ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
		return text ? JSON.parse(text) : null;
	}
	return {
		/** Lists every resource of one kind, across pages. @param {string} kind @returns {Promise<{ id: number, name?: string, applied_to?: { type: string, label_selector?: { selector: string }, server?: { id: number } }[] }[]>} */
		async list(kind) {
			const out = [];
			for (let page = 1; page; ) {
				const body = await call("GET", `/${kind}?per_page=50&page=${page}`);
				out.push(...(body?.[kind] ?? []));
				page = body?.meta?.pagination?.next_page ?? 0;
			}
			return out;
		},
		/** Deletes one resource. @param {string} kind @param {number} id */
		del(kind, id) {
			return call("DELETE", `/${kind}/${id}`);
		},
		/** Detaches a firewall from everything it is applied to. @param {number} id @param {unknown[]} appliedTo */
		unapplyFirewall(id, appliedTo) {
			return call("POST", `/firewalls/${id}/actions/remove_from_resources`, { remove_from: appliedTo });
		},
	};
}

/**
 * Counts every resource in the project, by kind.
 * @param {ReturnType<typeof hetznerClient>} client
 * @returns {Promise<{ total: number, byKind: Record<string, number> }>}
 */
export async function inventory(client) {
	/** @type {Record<string, number>} */
	const byKind = {};
	let total = 0;
	for (const kind of KINDS) {
		const n = (await client.list(kind)).length;
		if (n > 0) byKind[kind] = n;
		total += n;
	}
	return { total, byKind };
}

/**
 * Refuses to start a run in a project that already holds resources: the sweep deletes everything,
 * so an occupied project means the token is not the dedicated one.
 * @param {ReturnType<typeof hetznerClient>} client
 */
export async function assertEmpty(client) {
	const inv = await inventory(client);
	if (inv.total > 0)
		throw new Error(
			`the Hetzner project behind BROWSER_AGENT_HCLOUD_TOKEN is not empty (${JSON.stringify(inv.byKind)}). It must be a project dedicated to this harness; refusing to start.`,
		);
}

/**
 * Deletes every resource in the project, in rounds, until a full listing is empty or the deadline
 * passes. Returns what it deleted and what is left; never throws for one resource that refuses
 * (the next round retries it), so the final listing is the answer.
 * @param {ReturnType<typeof hetznerClient>} client
 * @param {{ deadlineMs?: number, pauseMs?: number, log?: (line: string) => void }} [opts]
 * @returns {Promise<{ deleted: number, leftover: number, detail: string }>}
 */
export async function sweep(client, opts = {}) {
	const deadline = Date.now() + (opts.deadlineMs ?? 15 * 60_000);
	const pause = opts.pauseMs ?? 10_000;
	const log = opts.log ?? (() => {});
	let deleted = 0;
	for (;;) {
		for (const kind of KINDS) {
			let items = [];
			try {
				items = await client.list(kind);
			} catch (err) {
				log(`list ${kind}: ${err instanceof Error ? err.message : String(err)}`);
				continue;
			}
			for (const item of items) {
				try {
					if (kind === "firewalls" && item.applied_to && item.applied_to.length > 0) {
						await client.unapplyFirewall(item.id, item.applied_to);
					}
					await client.del(kind, item.id);
					deleted += 1;
					log(`deleted ${kind}/${item.id}${item.name ? ` (${item.name})` : ""}`);
				} catch (err) {
					log(`delete ${kind}/${item.id} refused, retrying next round: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
		}
		let inv;
		try {
			inv = await inventory(client);
		} catch (err) {
			inv = { total: -1, byKind: { unreadable: 1 } };
			log(`inventory: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (inv.total === 0) return { deleted, leftover: 0, detail: "project empty" };
		if (Date.now() >= deadline) return { deleted, leftover: Math.max(inv.total, 1), detail: JSON.stringify(inv.byKind) };
		await sleep(pause);
	}
}
