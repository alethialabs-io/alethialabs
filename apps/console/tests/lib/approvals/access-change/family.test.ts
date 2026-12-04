// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The access-change family seam (lib/approvals/access-change/family.ts, ./families) and the pure
// pieces the request path reads (./change.ts): a family validates a change with its own schema and
// runs its write as the actor it is given; the digest is stable under key order; a field named for a
// secret is found at any depth; the registry covers every feature; the stored feature enum is the
// MCP contract's feature list; and a stored status maps onto the contract's lifecycle.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ACCESS_CHANGE_STATUSES, ACCESS_FEATURES } from "@/lib/ai/mcp/identity/contract";
import { changeDigest, digestPrefix, secretFieldPaths } from "@/lib/approvals/access-change/change";
import { defineAccessChangeFamily } from "@/lib/approvals/access-change/family";
import { registeredFamilies } from "@/lib/approvals/access-change/families";
import { AccessChangeError } from "@/lib/approvals/access-change/refusal";
import { mcpStatusOf } from "@/lib/approvals/access-change/store";
import { ACCESS_CHANGE_REQUEST_STATUSES, accessChangePath } from "@/lib/approvals/access-change/vocabulary";
import type { Actor } from "@/lib/authz/types";
import { accessChangeFeature, accessChangeStatus } from "@/lib/db/schema";

const APPROVER: Actor = { userId: "u-approver", orgId: "o-1", credential: "session" };

describe("defineAccessChangeFamily", () => {
	const apply = vi.fn(async () => undefined);
	const family = defineAccessChangeFamily({
		feature: "sso_policy",
		input: z.object({ enforced: z.boolean(), bypass: z.array(z.string()).default([]) }),
		apply,
	});

	it("answers the parsed input, defaults applied, as the stored change", () => {
		expect(family.parse({ enforced: true })).toEqual({ ok: true, value: { enforced: true, bypass: [] } });
	});

	it("refuses an input its schema refuses, naming the field", () => {
		expect(family.parse({ enforced: "yes" })).toEqual({ ok: false, message: expect.stringMatching(/^enforced: /) });
	});

	it("refuses a parsed input that is not plain JSON", () => {
		const dated = defineAccessChangeFamily({ feature: "scim", input: z.object({ at: z.date() }), apply });
		expect(dated.parse({ at: new Date() })).toEqual({ ok: false, message: "The change must be plain JSON." });
	});

	it("runs the write as the actor it is given, with the re-parsed change", async () => {
		await family.apply(APPROVER, { enforced: false, bypass: ["a@x.io"] });
		expect(apply).toHaveBeenCalledWith(APPROVER, { enforced: false, bypass: ["a@x.io"] });
	});

	it("refuses to run a stored change its schema no longer accepts, without calling the write", async () => {
		apply.mockClear();
		await expect(family.apply(APPROVER, { enforced: 1 })).rejects.toBeInstanceOf(AccessChangeError);
		expect(apply).not.toHaveBeenCalled();
	});
});

describe("the family registry", () => {
	it("answers every feature with its own family, or null while its console write path has not merged", () => {
		for (const feature of ACCESS_FEATURES) {
			expect([null, feature]).toContain(registeredFamilies(feature)?.feature ?? null);
		}
	});

	it("stores exactly the MCP contract's features", () => {
		expect([...accessChangeFeature.enumValues]).toEqual([...ACCESS_FEATURES]);
	});

	it("stores exactly the lifecycle the surface names", () => {
		expect([...accessChangeStatus.enumValues]).toEqual([...ACCESS_CHANGE_REQUEST_STATUSES]);
	});
});

describe("changeDigest", () => {
	it("is the same for the same change whatever its key order, and differs by feature", () => {
		const a = changeDigest("scim", { b: 1, a: { d: [1, 2], c: null } });
		const b = changeDigest("scim", { a: { c: null, d: [1, 2] }, b: 1 });
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(changeDigest("audit_stream", { b: 1, a: { d: [1, 2], c: null } })).not.toBe(a);
		expect(digestPrefix(a)).toBe(a.slice(0, 8));
	});
});

describe("secretFieldPaths", () => {
	it("finds a secret-named field at any depth, in objects and lists", () => {
		expect(
			secretFieldPaths({
				name: "okta",
				destinations: [{ url: "https://x", signing_secret: "s" }],
				scim: { bearerToken: "t", token_prefix: "ab" },
			}),
		).toEqual(["destinations.0.signing_secret", "scim.bearerToken"]);
	});

	it("passes a change with no secret-named field, an idempotency key included", () => {
		expect(secretFieldPaths({ enforced: true, idempotency_key: "k", public_key: "p" })).toEqual([]);
	});
});

describe("mcpStatusOf", () => {
	it("names every stored status in the contract's lifecycle: applied is consumed, failed is rejected", () => {
		const mapped = ACCESS_CHANGE_REQUEST_STATUSES.map(mcpStatusOf);
		for (const status of mapped) expect(ACCESS_CHANGE_STATUSES).toContain(status);
		expect(mcpStatusOf("applied")).toBe("consumed");
		expect(mcpStatusOf("failed")).toBe("rejected");
		expect(mcpStatusOf("pending")).toBe("pending");
	});
});

describe("accessChangePath", () => {
	it("opens the approvals list with the request's sheet", () => {
		expect(accessChangePath("acme", "id-1")).toBe("/acme/~/approvals?change=id-1");
	});
});
