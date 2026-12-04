// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E8: the audit-stream destination surface in the console.
//
//   - each server action asks the PDP for `member:manage_members` before the shared write path runs,
//     and turns that path's refusals into results;
//   - the inputs: a kind's secret is required (none for keyless S3), addresses are HTTPS, an S3
//     destination's bucket, region and role are well formed;
//   - the egress list: published only on the hosted service and only when every entry is an address;
//   - private destinations: only a self-managed operator's opt-in allows them, never hosted.
//
// The write path itself, against Postgres, is tests/integration/audit-stream-destinations.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => {
	const recorded: { authorized: string[]; writes: string[] } = { authorized: [], writes: [] };
	return recorded;
});

vi.mock("@/lib/authz/guard", () => ({
	authorizeQuiet: vi.fn(async (action: string) => {
		calls.authorized.push(action);
		return { orgId: "org-1", userId: "user-1", credential: "session" };
	}),
}));

vi.mock("@/lib/audit-stream/destinations", async () => {
	const { ActionRefusal } = await import("@/lib/actions/result");
	const view = (id: string) => ({ id, name: "siem", hasSecret: true });
	return {
		createAuditStreamDestinationAs: vi.fn(async (_actor: unknown, input: { name: string }) => {
			calls.writes.push(`create:${input.name}`);
			if (input.name === "fourth") {
				throw new ActionRefusal("conflict", "An organization can have at most 3 audit-stream destinations. Remove one first.");
			}
			return view("d-1");
		}),
		updateAuditStreamDestinationAs: vi.fn(async (_actor: unknown, input: { id: string }) => {
			calls.writes.push(`update:${input.id}`);
			return view(input.id);
		}),
		revalidateAuditStreamDestinationAs: vi.fn(async (_actor: unknown, id: string) => {
			calls.writes.push(`revalidate:${id}`);
			return view(id);
		}),
		setAuditStreamDestinationEnabledAs: vi.fn(async (_actor: unknown, input: { id: string; enabled: boolean }) => {
			calls.writes.push(`enabled:${input.enabled}`);
			return view(input.id);
		}),
		deleteAuditStreamDestinationAs: vi.fn(async (_actor: unknown, id: string) => {
			calls.writes.push(`delete:${id}`);
			if (id === "33333333-3333-4333-8333-333333333333") throw new ActionRefusal("not-found", "Destination not found");
			return { id };
		}),
	};
});

import {
	createAuditStreamDestination,
	deleteAuditStreamDestination,
	revalidateAuditStreamDestination,
	setAuditStreamDestinationEnabled,
	updateAuditStreamDestination,
} from "@/app/server/actions/audit-stream";
import { GET } from "@/app/api/meta/egress-ips/route";
import {
	createAuditStreamInput,
	privateDestinationsAllowed,
	readEgressIps,
	updateAuditStreamInput,
} from "@/lib/validations/audit-stream";

const ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "whsec_0123456789abcdef";

beforeEach(() => {
	calls.authorized.length = 0;
	calls.writes.length = 0;
});

describe("the audit-stream actions", () => {
	it("check manage_members before each write", async () => {
		const created = await createAuditStreamDestination({
			name: "siem",
			config: { kind: "webhook", url: "https://hooks.example.com/a", format: "json_array" },
			secret: SECRET,
		});
		expect(created).toEqual({ ok: true, data: { id: "d-1", name: "siem", hasSecret: true } });
		await updateAuditStreamDestination({ id: ID, name: "renamed" });
		await revalidateAuditStreamDestination({ id: ID });
		await setAuditStreamDestinationEnabled({ id: ID, enabled: false });
		await deleteAuditStreamDestination({ id: ID });
		expect(calls.authorized).toEqual(Array(5).fill("manage_members"));
		expect(calls.writes).toEqual(["create:siem", `update:${ID}`, `revalidate:${ID}`, "enabled:false", `delete:${ID}`]);
	});

	it("answer the write path's refusals verbatim", async () => {
		const full = await createAuditStreamDestination({ name: "fourth", config: { kind: "datadog", site: "datadoghq.com" }, secret: SECRET });
		expect(full).toMatchObject({ ok: false, error: { kind: "conflict" } });
		const gone = await deleteAuditStreamDestination({ id: "33333333-3333-4333-8333-333333333333" });
		expect(gone).toMatchObject({ ok: false, error: { kind: "not-found", message: "Destination not found" } });
	});

	it("refuse invalid input before anything is asked", async () => {
		const result = await createAuditStreamDestination({
			name: "x",
			config: { kind: "webhook", url: "http://hooks.example.com/a", format: "json_array" },
			secret: SECRET,
		});
		expect(result).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(calls.authorized).toEqual([]);
	});
});

describe("the destination inputs", () => {
	it("need a secret for every kind but S3, and refuse one for S3", () => {
		expect(createAuditStreamInput.safeParse({ name: "a", config: { kind: "datadog", site: "datadoghq.com" } }).success).toBe(false);
		expect(
			createAuditStreamInput.safeParse({ name: "a", config: { kind: "datadog", site: "datadoghq.com" }, secret: SECRET }).success,
		).toBe(true);
		const s3 = { kind: "s3", bucket: "audit-logs", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/alethia-audit" };
		expect(createAuditStreamInput.safeParse({ name: "a", config: s3 }).success).toBe(true);
		expect(createAuditStreamInput.safeParse({ name: "a", config: s3, secret: SECRET }).success).toBe(false);
		expect(updateAuditStreamInput.safeParse({ id: ID, config: s3, secret: SECRET }).success).toBe(false);
		expect(updateAuditStreamInput.safeParse({ id: ID, name: "only a name" }).success).toBe(true);
	});

	it("refuse a short secret, a URL with credentials, and malformed S3 settings", () => {
		const hook = (url: string) => ({ kind: "webhook", url, format: "ndjson" });
		expect(createAuditStreamInput.safeParse({ name: "a", config: hook("https://h.example/"), secret: "short" }).success).toBe(false);
		expect(createAuditStreamInput.safeParse({ name: "a", config: hook("https://u:p@h.example/"), secret: SECRET }).success).toBe(false);
		const s3 = (over: Record<string, string>) => ({
			name: "a",
			config: { kind: "s3", bucket: "audit-logs", region: "eu-central-1", role_arn: "arn:aws:iam::123456789012:role/x", ...over },
		});
		expect(createAuditStreamInput.safeParse(s3({ bucket: "Audit_Logs" })).success).toBe(false);
		expect(createAuditStreamInput.safeParse(s3({ region: "mars-1" })).success).toBe(false);
		expect(createAuditStreamInput.safeParse(s3({ role_arn: "arn:aws:iam::12:user/x" })).success).toBe(false);
		expect(createAuditStreamInput.safeParse(s3({ prefix: "../escape/" })).success).toBe(false);
		expect(createAuditStreamInput.safeParse(s3({ prefix: "alethia/audit/" })).success).toBe(true);
		expect(
			createAuditStreamInput.safeParse({
				name: "a",
				config: { kind: "datadog", site: "datadoghq.com", tags: ["env:prod", "1bad"] },
				secret: SECRET,
			}).success,
		).toBe(false);
	});
});

describe("the egress list", () => {
	it("is published only on the hosted service, sorted and deduplicated", () => {
		expect(readEgressIps({ ALETHIA_EGRESS_IPS: "203.0.113.7" })).toEqual({ schema_version: 1, published: false, addresses: [] });
		expect(readEgressIps({ ALETHIA_DEPLOYMENT_MODE: "hosted" })).toEqual({ schema_version: 1, published: false, addresses: [] });
		expect(
			readEgressIps({ ALETHIA_DEPLOYMENT_MODE: "hosted", ALETHIA_EGRESS_IPS: "203.0.113.7, 198.51.100.0/24 2001:db8::1 203.0.113.7" }),
		).toEqual({ schema_version: 1, published: true, addresses: ["198.51.100.0/24", "2001:db8::1", "203.0.113.7"] });
	});

	it("publishes nothing when any entry is not an address", () => {
		for (const value of ["203.0.113.7,not-an-ip", "203.0.113.0/33", "2001:db8::/129", "203.0.113.7/24/1"]) {
			expect(readEgressIps({ ALETHIA_DEPLOYMENT_MODE: "hosted", ALETHIA_EGRESS_IPS: value }).published).toBe(false);
		}
	});

	it("is served as public, cacheable JSON", async () => {
		const response = GET();
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("public, max-age=300");
		expect(await response.json()).toMatchObject({ schema_version: 1, published: false, addresses: [] });
	});
});

describe("private destinations", () => {
	it("are allowed only by a self-managed operator's opt-in", () => {
		expect(privateDestinationsAllowed({})).toBe(false);
		expect(privateDestinationsAllowed({ ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS: "1" })).toBe(true);
		expect(
			privateDestinationsAllowed({ ALETHIA_AUDIT_STREAM_ALLOW_PRIVATE_DESTINATIONS: "1", ALETHIA_DEPLOYMENT_MODE: "hosted" }),
		).toBe(false);
	});
});
