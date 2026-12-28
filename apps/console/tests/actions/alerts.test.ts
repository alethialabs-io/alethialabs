// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Mocked-boundary tests for the alerts server actions. We stub the PDP/guard, the
// thenable drizzle chain, crypto, rate-limit, channel senders, and the rule cache —
// but keep the real catalog (eventMatches/isSecurityKey), the real zod validators,
// the real getEntitlements math and the real `defineAction` mapping, so the action logic
// itself is exercised and every outcome is read as the `ActionResult` the client receives
// (#6125). The hub's reads moved to lib/rpc/procedures/alerts.ts
// (tests/lib/rpc/alerts-procedures.test.ts).

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/authz/guard", () => ({ authorize: vi.fn() }));
vi.mock("@/lib/authz", () => ({ getPdp: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn() }));
vi.mock("@/lib/crypto/secrets", () => ({
	encryptSecret: vi.fn(),
	decryptSecret: vi.fn(),
	isCredEncryptionConfigured: vi.fn(),
}));
vi.mock("@/lib/alerts/channels", () => ({ getChannelSender: vi.fn() }));
vi.mock("@/lib/alerts/rule-cache", () => ({ invalidateOrgRules: vi.fn() }));
vi.mock("@/lib/alerts/dispatch", () => ({ dispatchDeliveries: vi.fn(async () => undefined) }));
vi.mock("@/lib/alerts/lifecycle", () => ({
	resolveAlertsForRule: vi.fn(async () => []),
	acknowledgeAlert: vi.fn(),
	snoozeAlert: vi.fn(),
	reopenAlert: vi.fn(),
	resolveAlertByPerson: vi.fn(),
}));
// An email destination may only name org members; the fixtures' addresses are members.
vi.mock("@/lib/alerts/recipients", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/alerts/recipients")>();
	const members = new Set(["x@y.com", "a@b.com"]);
	return {
		...real,
		orgMemberEmails: vi.fn(async () => members),
		nonMemberRecipients: vi.fn(async (_org: string, r: readonly string[]) => r.filter((e) => !members.has(e.toLowerCase()))),
	};
});

import {
	acknowledgeAlerts,
	addChannel,
	createPolicy,
	deleteChannel,
	retryDelivery,
	deletePolicy,
	reopenAlerts,
	resolveAlerts,
	endSigningOverlap,
	rotateChannelSecret,
	setChannelEnabled,
	snoozeAlerts,
	togglePolicy,
	turnOnRecommendedRules,
	updateChannel,
	updatePolicy,
	verifyChannel,
} from "@/app/server/actions/alerts";
import { UnauthorizedError } from "@/lib/auth/errors";
import { getPdp } from "@/lib/authz";
import { authorize } from "@/lib/authz/guard";
import { getChannelSender } from "@/lib/alerts/channels";
import {
	acknowledgeAlert,
	reopenAlert,
	resolveAlertByPerson,
	resolveAlertsForRule,
	snoozeAlert,
} from "@/lib/alerts/lifecycle";
import { invalidateOrgRules } from "@/lib/alerts/rule-cache";
import { decryptSecret, encryptSecret, isCredEncryptionConfigured } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import { SsrfError } from "@/lib/net/ssrf-guard";
import { checkRateLimit } from "@/lib/rate-limit";
import { log } from "@/lib/observability/log";

const UUID = "11111111-1111-4111-8111-111111111111";
/** A channel / rule id (the actions validate ids as uuids). */
const CH = "22222222-2222-4222-8222-222222222222";
const RULE = "33333333-3333-4333-8333-333333333333";

/** Actor returned by the mocked guard; entitlements drive plan gating. */
function actor(over: Record<string, unknown> = {}) {
	return {
		orgId: "org-1",
		userId: "user-1",
		entitlements: { alerting: true, advancedAlerting: false },
		...over,
	};
}

const senderVerify = vi.fn();
const pdpEnforce = vi.fn();
const pdpCan = vi.fn();

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(authorize).mockResolvedValue(actor() as never);
	vi.mocked(getPdp).mockReturnValue({ enforce: pdpEnforce, can: pdpCan } as never);
	pdpEnforce.mockResolvedValue(undefined);
	pdpCan.mockResolvedValue({ allowed: true });
	vi.mocked(checkRateLimit).mockResolvedValue({ ok: true, remaining: 1 });
	vi.mocked(isCredEncryptionConfigured).mockReturnValue(true);
	vi.mocked(encryptSecret).mockReturnValue({ enc: "sealed" } as never);
	vi.mocked(getChannelSender).mockReturnValue({ verify: senderVerify } as never);
	senderVerify.mockResolvedValue(undefined);
});

/**
 * Drizzle chain for the mutation actions: every builder returns itself, `await`
 * resolves to `selectRows`, `.returning()` resolves to `returningRows`, and
 * `.set()`/`.values()`/`.where()` are captured.
 */
function mockDb(
	{
		selectRows = [],
		returningRows = [],
		selectQueue = [],
	}: {
		selectRows?: unknown[];
		returningRows?: unknown[];
		/** Answers for the first awaited reads, in order; `selectRows` answers every read after them. */
		selectQueue?: unknown[][];
	} = {},
) {
	const queue = [...selectQueue];
	const setSpy = vi.fn();
	const valuesSpy = vi.fn();
	const whereSpy = vi.fn();
	const executeSpy = vi.fn();
	const db: Record<string, unknown> = {};
	Object.assign(db, {
		select: () => db,
		insert: () => db,
		update: () => db,
		delete: () => db,
		from: () => db,
		where: (...a: unknown[]) => {
			whereSpy(...a);
			return db;
		},
		orderBy: () => db,
		limit: () => db,
		innerJoin: () => db,
		set: (...a: unknown[]) => {
			setSpy(...a);
			return db;
		},
		values: (...a: unknown[]) => {
			valuesSpy(...a);
			return db;
		},
		returning: () => returningRows,
		// The per-org cap's transaction lock (#7489): `select pg_advisory_xact_lock(…)`.
		execute: (...a: unknown[]) => {
			executeSpy(...a);
			return Promise.resolve([]);
		},
		transaction: (fn: (tx: unknown) => unknown) => fn(db),
		then: (resolve: (v: unknown) => void) => resolve(queue.shift() ?? selectRows),
	});
	vi.mocked(getServiceDb).mockReturnValue(db as never);
	return { setSpy, valuesSpy, whereSpy, executeSpy };
}

describe("addChannel", () => {
	it("creates an email channel without touching encryption", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-new" }] });
		const res = await addChannel({
			type: "email",
			name: "Mail",
			enabled: true,
			recipients: ["x@y.com"],
		} as never);
		expect(res).toEqual({ ok: true, data: { added: true, id: "ch-new" } });
		expect(encryptSecret).not.toHaveBeenCalled();
		expect(valuesSpy.mock.calls[0][0]).toMatchObject({
			org_id: "org-1",
			type: "email",
			created_by: "user-1",
			secret: null,
		});
	});

	it("encrypts the secret for a webhook channel and stores the envelope", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-w" }] });
		await addChannel({
			type: "webhook",
			name: "Hook",
			enabled: true,
			secret: { url: "https://hooks.example.com/abc" },
		} as never);
		// The signing secret is generated by the server, never supplied.
		expect(encryptSecret).toHaveBeenCalledWith({
			url: "https://hooks.example.com/abc",
			signingSecret: expect.stringMatching(/^whsec_/),
		});
		expect(valuesSpy.mock.calls[0][0].secret).toEqual({ enc: "sealed" });
	});

	it("returns the generated webhook signing secret once, with the created row", async () => {
		mockDb({ returningRows: [{ id: "ch-w" }] });
		const res = await addChannel({
			type: "webhook",
			name: "Hook",
			enabled: true,
			secret: { url: "https://hooks.example.com/abc" },
		} as never);
		expect(res).toEqual({
			ok: true,
			data: { added: true, id: "ch-w", signingSecret: expect.stringMatching(/^whsec_/) },
		});
	});

	it("refuses a type that is no longer offered", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-s" }] });
		const res = await addChannel({
			type: "slack",
			name: "S",
			enabled: true,
			secret: { url: "https://hooks.example.com/h" },
		} as never);
		expect(res.ok).toBe(false);
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("refuses an email recipient who is not a member of the org", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-e" }] });
		const res = await addChannel({
			type: "email",
			name: "Mail",
			enabled: true,
			recipients: ["stranger@elsewhere.io"],
		} as never);
		expect(res).toEqual({
			ok: true,
			data: { added: false, error: expect.stringContaining("stranger@elsewhere.io") },
		});
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("refuses a retired Microsoft Teams connector URL and says what to create instead", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-t" }] });
		const res = await addChannel({
			type: "teams",
			name: "Teams",
			enabled: true,
			secret: { url: "https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def/ghi" },
		} as never);
		expect(res).toEqual({
			ok: true,
			data: { added: false, error: expect.stringContaining("Send webhook alerts to a channel") },
		});
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("returns a guidance error when a secret channel is created without an encryption key", async () => {
		vi.mocked(isCredEncryptionConfigured).mockReturnValue(false);
		mockDb();
		const res = await addChannel({
			type: "webhook",
			name: "S",
			enabled: true,
			secret: { url: "https://x.io/h" },
		} as never);
		// An answer the sheet renders inline — nothing was persisted.
		expect(res).toEqual({
			ok: true,
			data: { added: false, error: expect.stringContaining("Encryption is not configured") },
		});
	});

	it("a destination that does not verify is not created, and says why", async () => {
		const { valuesSpy } = mockDb({ returningRows: [{ id: "ch-x" }] });
		senderVerify.mockRejectedValue(new Error("fetch failed"));
		const res = await addChannel({
			type: "webhook",
			name: "Hook",
			enabled: true,
			secret: { url: "https://hooks.example.com/abc" },
		} as never);
		expect(res).toEqual({
			ok: true,
			data: { added: false, error: expect.stringMatching(/Couldn't reach the endpoint/) },
		});
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("invalid input is a validation result keyed by field, not a thrown parse error", async () => {
		mockDb();
		const res = await addChannel({ type: "email", name: "", enabled: true, recipients: ["nope"] } as never);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.error.kind).toBe("validation");
		if (res.error.kind !== "validation") return;
		expect(Object.keys(res.error.fields)).toEqual(expect.arrayContaining(["name", "recipients.0"]));
	});

	it("returns an error when no destination is supplied", async () => {
		mockDb();
		const res = await addChannel({ type: "webhook", name: "S", enabled: true } as never);
		expect(res).toEqual({ ok: true, data: { added: false, error: expect.stringContaining("URL") } });
	});

	it("is an entitlement refusal when the org plan lacks alerting", async () => {
		vi.mocked(authorize).mockResolvedValue(
			actor({ entitlements: { alerting: false, advancedAlerting: false } }) as never,
		);
		mockDb();
		expect(
			await addChannel({ type: "email", name: "M", enabled: true, recipients: ["a@b.com"] } as never),
		).toEqual({
			ok: false,
			error: { kind: "entitlement", message: expect.stringMatching(/Pro plan/), feature: "alerting" },
		});
	});

	it("an unauthenticated guard rejection is the `unauthenticated` kind", async () => {
		vi.mocked(authorize).mockRejectedValue(new UnauthorizedError());
		expect(
			await addChannel({ type: "email", name: "M", enabled: true, recipients: ["a@b.com"] } as never),
		).toEqual({ ok: false, error: { kind: "unauthenticated" } });
	});
});

describe("updateChannel", () => {
	/** The stored row rewriteChannel reads before it writes. */
	const stored = (over: Record<string, unknown> = {}) => ({
		id: CH,
		type: "email",
		config: {},
		secret: null,
		retired_reason: null,
		...over,
	});

	it("resets verification and omits the secret when none is supplied", async () => {
		const { setSpy } = mockDb({ selectRows: [stored()], returningRows: [{ id: CH }] });
		const res = await updateChannel({
			id: CH,
			type: "email",
			name: "M2",
			enabled: true,
			recipients: ["a@b.com"],
		} as never);
		expect(res).toEqual({ ok: true, data: { id: CH } });
		const written = setSpy.mock.calls[0][0];
		expect(written.is_verified).toBe(false);
		expect("secret" in written).toBe(false);
	});

	it("re-encrypts the new URL and keeps the stored signing keys", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://x.io/old", signingSecret: "whsec_kept" });
		const { setSpy } = mockDb({
			selectRows: [stored({ type: "webhook", secret: { enc: "old" } })],
			returningRows: [{ id: CH }],
		});
		await updateChannel({
			id: CH,
			type: "webhook",
			name: "H",
			enabled: true,
			secret: { url: "https://x.io/new" },
		} as never);
		expect(encryptSecret).toHaveBeenCalledWith({ url: "https://x.io/new", signingSecret: "whsec_kept" });
		expect(setSpy.mock.calls[0][0].secret).toEqual({ enc: "sealed" });
	});

	it("refuses (conflict) when a new secret is supplied but encryption is unconfigured", async () => {
		vi.mocked(isCredEncryptionConfigured).mockReturnValue(false);
		const { setSpy } = mockDb({ selectRows: [stored({ type: "webhook" })], returningRows: [{ id: CH }] });
		expect(
			await updateChannel({ id: CH, type: "webhook", name: "H", enabled: true, secret: { url: "https://x.io/n" } } as never),
		).toEqual({ ok: false, error: { kind: "conflict", message: expect.stringMatching(/Encryption is not configured/) } });
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("refuses to edit a destination whose type is no longer offered", async () => {
		const { setSpy } = mockDb({
			selectRows: [stored({ type: "slack", retired_reason: "type_removed" })],
			returningRows: [{ id: CH }],
		});
		const res = await updateChannel({ id: CH, type: "webhook", name: "H", enabled: true } as never);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("conflict");
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("refuses to change a destination's type", async () => {
		const { setSpy } = mockDb({ selectRows: [stored({ type: "webhook" })], returningRows: [{ id: CH }] });
		const res = await updateChannel({ id: CH, type: "email", name: "M", enabled: true, recipients: ["a@b.com"] } as never);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("conflict");
		expect(setSpy).not.toHaveBeenCalled();
	});

	it("brings a retired Teams destination back only with a new Workflows URL", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://contoso.webhook.office.com/webhookb2/x" });
		const { setSpy } = mockDb({
			selectRows: [stored({ type: "teams", secret: { enc: "old" }, retired_reason: "teams_connector_url" })],
			returningRows: [{ id: CH }],
		});
		const res = await updateChannel({
			id: CH,
			type: "teams",
			name: "T",
			enabled: true,
			secret: { url: "https://prod-01.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke" },
		} as never);
		expect(res).toEqual({ ok: true, data: { id: CH } });
		expect(setSpy.mock.calls[0][0]).toMatchObject({ retired_reason: null, retired_at: null });
	});

	it("is NOT_FOUND when the org-bound update matched no row", async () => {
		mockDb({ selectRows: [stored()], returningRows: [] });
		expect(
			await updateChannel({ id: CH, type: "email", name: "M", enabled: true, recipients: ["a@b.com"] } as never),
		).toEqual({ ok: false, error: { kind: "not-found", message: "Channel not found." } });
	});
});

describe("rotateChannelSecret", () => {
	it("returns a new signing secret once, keeps the old one as the previous key, and records the window's end", async () => {
		vi.mocked(decryptSecret).mockReturnValue({ url: "https://x.io/h", signingSecret: "whsec_old" });
		const { setSpy } = mockDb({
			selectRows: [{ id: CH, type: "webhook", secret: { enc: "old" }, config: { recipients: [], format: "alertmanager" }, retired_reason: null }],
			returningRows: [{ id: CH }],
		});
		const before = Date.now();
		const res = await rotateChannelSecret({ id: CH, window: "1h" });
		expect(res).toEqual({
			ok: true,
			data: { id: CH, signingSecret: expect.stringMatching(/^whsec_/), overlapUntil: expect.any(String) },
		});
		expect(encryptSecret).toHaveBeenCalledWith(
			expect.objectContaining({ url: "https://x.io/h", signingSecretPrev: "whsec_old" }),
		);
		const set = setSpy.mock.calls.at(-1)?.[0];
		// The body format stays; the overlap ends an hour on.
		expect(set.config.format).toBe("alertmanager");
		const until = Date.parse(set.config.signing_overlap_until);
		expect(until - before).toBeGreaterThanOrEqual(3_600_000);
		expect(until - before).toBeLessThan(3_600_000 + 60_000);
	});

	it("refuses a window it does not offer", async () => {
		const res = await rotateChannelSecret({ id: CH, window: "30d" } as never);
		expect(res.ok).toBe(false);
	});

	it("refuses a destination that is not a webhook", async () => {
		mockDb({ selectRows: [{ id: CH, type: "email", secret: null, config: { recipients: [] }, retired_reason: null }] });
		const res = await rotateChannelSecret({ id: CH });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("conflict");
	});
});

describe("endSigningOverlap", () => {
	it("drops the previous secret and the recorded end, and keeps the rest of the config", async () => {
		vi.mocked(decryptSecret).mockReturnValue({
			url: "https://x.io/h",
			signingSecret: "whsec_new",
			signingSecretPrev: "whsec_old",
			signingSecretRotatedAt: "2026-12-26T12:00:00.000Z",
		});
		const { setSpy } = mockDb({
			selectRows: [
				{
					id: CH,
					type: "webhook",
					secret: { enc: "x" },
					config: { recipients: [], format: "standard", signing_overlap_until: "2027-01-02T12:00:00.000Z" },
					retired_reason: null,
				},
			],
			returningRows: [{ id: CH }],
		});
		const res = await endSigningOverlap({ id: CH });
		expect(res).toEqual({ ok: true, data: { id: CH } });
		expect(encryptSecret).toHaveBeenCalledWith({ url: "https://x.io/h", signingSecret: "whsec_new" });
		expect(setSpy.mock.calls.at(-1)?.[0].config).toEqual({ recipients: [], format: "standard" });
	});

	it("asks for manage_alerts", async () => {
		vi.mocked(authorize).mockRejectedValueOnce(new UnauthorizedError());
		const res = await endSigningOverlap({ id: CH });
		expect(res.ok).toBe(false);
	});
});

describe("retryDelivery", () => {
	const D = "33333333-3333-4333-8333-333333333333";

	it("sends a given-up delivery once more, now", async () => {
		const { setSpy } = mockDb({ returningRows: [{ id: D }] });
		expect(await retryDelivery({ id: D })).toEqual({ ok: true, data: { id: D } });
		expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ status: "pending", next_attempt_at: null }));
		const { dispatchDeliveries } = await import("@/lib/alerts/dispatch");
		expect(dispatchDeliveries).toHaveBeenCalledWith([{ id: D }]);
	});

	it("refuses a delivery that is not given up (the guarded update matched nothing)", async () => {
		mockDb({ returningRows: [] });
		const res = await retryDelivery({ id: D });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("conflict");
	});
});

describe("channel toggles", () => {
	it("deleteChannel removes the row", async () => {
		const { whereSpy } = mockDb({ returningRows: [{ id: CH }] });
		expect(await deleteChannel({ id: CH })).toEqual({ ok: true, data: { id: CH } });
		expect(whereSpy).toHaveBeenCalled();
	});

	it("deleteChannel is NOT_FOUND when the org-bound delete matched no row", async () => {
		mockDb({ returningRows: [] });
		expect(await deleteChannel({ id: CH })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Channel not found." },
		});
	});

	it("deleteChannel refuses the built-in Owners and admins destination, which the delete skips", async () => {
		mockDb({ returningRows: [], selectRows: [{ id: CH }] });
		const res = await deleteChannel({ id: CH });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("conflict");
	});

	it("a non-uuid id is a validation result, and nothing is written", async () => {
		const { whereSpy } = mockDb({ returningRows: [{ id: CH }] });
		const res = await deleteChannel({ id: "ch-1" });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.kind).toBe("validation");
		expect(whereSpy).not.toHaveBeenCalled();
	});

	it("setChannelEnabled toggles enabled without resetting verification", async () => {
		const { setSpy } = mockDb({ returningRows: [{ id: CH }] });
		await setChannelEnabled({ id: CH, enabled: false });
		const written = setSpy.mock.calls[0][0];
		expect(written.enabled).toBe(false);
		expect("is_verified" in written).toBe(false);
	});
});

describe("verifyChannel", () => {
	it("short-circuits when rate-limited", async () => {
		vi.mocked(checkRateLimit).mockResolvedValue({ ok: false, remaining: 0 });
		mockDb();
		expect(await verifyChannel({ id: CH })).toEqual({
			ok: true,
			data: { verified: false, error: expect.stringMatching(/Too many/) },
		});
		expect(getChannelSender).not.toHaveBeenCalled();
	});

	it("returns not-found when the channel row is missing", async () => {
		mockDb({ selectRows: [] });
		expect(await verifyChannel({ id: CH })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Channel not found." },
		});
	});

	it("marks verified on a successful send", async () => {
		const { setSpy } = mockDb({ selectRows: [{ id: CH, type: "webhook" }] });
		expect(await verifyChannel({ id: CH })).toEqual({ ok: true, data: { verified: true } });
		expect(senderVerify).toHaveBeenCalledWith({ id: CH, type: "webhook" });
		expect(setSpy.mock.calls[0][0].is_verified).toBe(true);
	});

	it("a destination the outbound guard refuses gets one fixed sentence, never the guard's own words", async () => {
		const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
		mockDb({ selectRows: [{ id: CH, type: "webhook" }] });
		senderVerify.mockRejectedValue(
			new SsrfError("Refusing to connect to non-public address 10.1.2.3 for host internal.example"),
		);
		const result = await verifyChannel({ id: CH });
		expect(result).toEqual({
			ok: true,
			data: { verified: false, error: "This destination isn't publicly reachable over HTTPS." },
		});
		expect(JSON.stringify(result)).not.toContain("10.1.2.3");
		// The guard's own words stay on the server: the refusal goes to the logger under `err`.
		expect(warn).toHaveBeenCalledWith("[alerts] channel destination refused by the outbound guard", {
			err: expect.any(SsrfError),
		});
		warn.mockRestore();
	});

	it("maps a network failure to a friendly reachability message", async () => {
		const { setSpy } = mockDb({ selectRows: [{ id: CH, type: "webhook" }] });
		senderVerify.mockRejectedValue(new Error("fetch failed"));
		expect(await verifyChannel({ id: CH })).toEqual({
			ok: true,
			data: { verified: false, error: expect.stringMatching(/Couldn't reach the endpoint/) },
		});
		expect(setSpy).not.toHaveBeenCalled();
	});
});

// Channels and policies are unpaged lists by a recorded `bounded` decision
// (apps/console/list-standard/alert-{channels,policies}.json, #7489). The bound that decision names
// is THIS: a per-org cap enforced at create, under a transaction lock, so the read can return every
// row without ever cutting one off.
describe("the per-org caps behind the hub's two unpaged lists", () => {
	const email = { type: "email", name: "Mail", enabled: true, recipients: ["x@y.com"] };
	const policy = {
		name: "P",
		event_patterns: ["system.deploy.failed"],
		match: {},
		severity: "warning",
		throttle_seconds: 0,
		escalate: false,
		enabled: true,
		channels: [{ id: UUID }],
	};

	it("addChannel at 50 channels is refused (conflict) BEFORE any test delivery, and inserts nothing", async () => {
		const { valuesSpy, executeSpy } = mockDb({ selectRows: [{ n: 50 }], returningRows: [{ id: "ch-new" }] });
		expect(await addChannel(email as never)).toEqual({
			ok: false,
			error: { kind: "conflict", message: expect.stringMatching(/already has 50 alert channels/) },
		});
		expect(senderVerify).not.toHaveBeenCalled();
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(executeSpy).toHaveBeenCalled();
	});

	it("addChannel below the cap counts again under the lock at the insert", async () => {
		const { valuesSpy, executeSpy } = mockDb({ selectRows: [{ n: 49 }], returningRows: [{ id: "ch-new" }] });
		expect(await addChannel(email as never)).toEqual({ ok: true, data: { added: true, id: "ch-new" } });
		// Once before the verification, once in the insert's own transaction.
		expect(executeSpy).toHaveBeenCalledTimes(2);
		expect(valuesSpy).toHaveBeenCalledTimes(1);
	});

	it("createPolicy at 100 policies is refused (conflict) inside its transaction, and binds nothing", async () => {
		// One row answers both reads: the channel-ownership lookup (one channel) and the count.
		const { valuesSpy, executeSpy } = mockDb({ selectRows: [{ id: UUID, n: 100 }], returningRows: [{ id: "rule-1" }] });
		expect(await createPolicy(policy as never)).toEqual({
			ok: false,
			error: { kind: "conflict", message: expect.stringMatching(/already has 100 alert policies/) },
		});
		expect(executeSpy).toHaveBeenCalledTimes(1);
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(invalidateOrgRules).not.toHaveBeenCalled();
	});
});

describe("createPolicy", () => {
	const base = {
		name: "P",
		event_patterns: ["system.deploy.failed"],
		match: {},
		severity: "warning",
		throttle_seconds: 0,
		escalate: false,
		enabled: true,
		channels: [{ id: UUID }],
	};

	it("inserts the rule, binds channels and invalidates the cache", async () => {
		const { valuesSpy } = mockDb({ selectRows: [{ id: UUID }], returningRows: [{ id: "rule-1" }] });
		expect(await createPolicy(base as never)).toEqual({ ok: true, data: { id: "rule-1" } });
		// First insert = rule values; second = channel bindings.
		expect(valuesSpy.mock.calls[0][0]).toMatchObject({ org_id: "org-1", name: "P", created_by: "user-1" });
		expect(valuesSpy.mock.calls[1][0]).toEqual([{ rule_id: "rule-1", channel_id: UUID, min_severity: null }]);
		expect(invalidateOrgRules).toHaveBeenCalledWith("org-1");
	});

	it("refuses authz.* patterns without the advancedAlerting entitlement", async () => {
		mockDb({ selectRows: [{ id: UUID }] });
		expect(await createPolicy({ ...base, event_patterns: ["authz.role.edit"] } as never)).toEqual({
			ok: false,
			error: { kind: "entitlement", message: expect.stringMatching(/Enterprise/), feature: "advancedAlerting" },
		});
	});

	it("refuses when a bound channel is not owned by the org", async () => {
		const { valuesSpy } = mockDb({ selectRows: [], returningRows: [{ id: "rule-1" }] }); // ownership lookup returns nothing
		expect(await createPolicy(base as never)).toEqual({
			ok: false,
			error: { kind: "not-found", message: "One or more channels are invalid." },
		});
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(invalidateOrgRules).not.toHaveBeenCalled();
	});

	it("a rule with no destination is created: its alerts reach in-app, and nothing is bound", async () => {
		const { valuesSpy } = mockDb({ selectRows: [], returningRows: [{ id: "rule-3" }] });
		expect(await createPolicy({ ...base, channels: [] } as never)).toEqual({ ok: true, data: { id: "rule-3" } });
		expect(valuesSpy).toHaveBeenCalledTimes(1);
	});

	it("a notices-only rule with no destination is refused on its channels field", async () => {
		const { valuesSpy } = mockDb({ selectRows: [], returningRows: [{ id: "rule-4" }] });
		const result = await createPolicy({ ...base, event_patterns: ["system.job.succeeded"], channels: [] } as never);
		expect(result).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(JSON.stringify(result)).toContain("Notices never appear in-app");
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("allows authz.* patterns when advancedAlerting is enabled", async () => {
		vi.mocked(authorize).mockResolvedValue(
			actor({ entitlements: { alerting: true, advancedAlerting: true } }) as never,
		);
		const { valuesSpy } = mockDb({ selectRows: [{ id: UUID }], returningRows: [{ id: "rule-2" }] });
		await createPolicy({ ...base, event_patterns: ["authz.role.edit"] } as never);
		expect(valuesSpy.mock.calls[0][0].event_patterns).toEqual(["authz.role.edit"]);
	});
});

describe("updatePolicy / togglePolicy / deletePolicy", () => {
	const base = {
		name: "P",
		event_patterns: ["system.deploy.failed"],
		match: {},
		severity: "warning",
		throttle_seconds: 0,
		escalate: false,
		enabled: true,
		channels: [{ id: UUID }],
	};

	it("updatePolicy rewrites the rule and replaces its bindings", async () => {
		const { setSpy, valuesSpy } = mockDb({
			selectRows: [{ id: UUID }],
			returningRows: [{ id: "rule-1" }],
		});
		expect(await updatePolicy({ ...base, id: RULE } as never)).toEqual({ ok: true, data: { id: "rule-1" } });
		expect(setSpy.mock.calls[0][0]).toMatchObject({ name: "P", event_patterns: ["system.deploy.failed"] });
		expect(valuesSpy.mock.calls[0][0]).toEqual([{ rule_id: "rule-1", channel_id: UUID, min_severity: null }]);
		expect(invalidateOrgRules).toHaveBeenCalledWith("org-1");
		// The alerts of signals the edited rule stops watching end first; the ones it still watches stay.
		const [org, rule, stillWatched] = vi.mocked(resolveAlertsForRule).mock.calls[0];
		expect([org, rule]).toEqual(["org-1", RULE]);
		expect(stillWatched?.("system.deploy.failed")).toBe(true);
		expect(stillWatched?.("system.plan.failed")).toBe(false);
	});

	it("updatePolicy saved disabled keeps none of the rule's alerts open", async () => {
		mockDb({ selectRows: [{ id: UUID }], returningRows: [{ id: "rule-1" }] });
		await updatePolicy({ ...base, enabled: false, id: RULE } as never);
		const stillWatched = vi.mocked(resolveAlertsForRule).mock.calls[0][2];
		expect(stillWatched?.("system.deploy.failed")).toBe(false);
	});

	it("updatePolicy refuses a policy the org-bound update did not match, binding nothing", async () => {
		const { valuesSpy } = mockDb({ selectRows: [{ id: UUID }], returningRows: [] });
		expect(await updatePolicy({ ...base, id: RULE } as never)).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Alert policy not found." },
		});
		expect(valuesSpy).not.toHaveBeenCalled();
		expect(invalidateOrgRules).not.toHaveBeenCalled();
	});

	it("togglePolicy flips enabled and invalidates the cache", async () => {
		const { setSpy } = mockDb({ returningRows: [{ id: RULE }] });
		expect(await togglePolicy({ id: RULE, enabled: false })).toEqual({ ok: true, data: { id: RULE } });
		expect(setSpy.mock.calls[0][0].enabled).toBe(false);
		expect(invalidateOrgRules).toHaveBeenCalledWith("org-1");
		expect(resolveAlertsForRule).toHaveBeenCalledWith("org-1", RULE);
	});

	it("togglePolicy turning a rule ON resolves nothing", async () => {
		mockDb({ returningRows: [{ id: RULE }] });
		await togglePolicy({ id: RULE, enabled: true });
		expect(resolveAlertsForRule).not.toHaveBeenCalled();
	});

	it("togglePolicy is NOT_FOUND when the org-bound update matched no row", async () => {
		mockDb({ returningRows: [] });
		expect(await togglePolicy({ id: RULE, enabled: false })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Alert policy not found." },
		});
		expect(invalidateOrgRules).not.toHaveBeenCalled();
	});

	it("deletePolicy removes the rule and invalidates the cache", async () => {
		const { whereSpy } = mockDb({ returningRows: [{ id: RULE }] });
		expect(await deletePolicy({ id: RULE })).toEqual({ ok: true, data: { id: RULE } });
		expect(whereSpy).toHaveBeenCalled();
		expect(invalidateOrgRules).toHaveBeenCalledWith("org-1");
		expect(resolveAlertsForRule).toHaveBeenCalledWith("org-1", RULE);
	});

	it("deletePolicy is NOT_FOUND when the org-bound delete matched no row", async () => {
		mockDb({ returningRows: [] });
		expect(await deletePolicy({ id: RULE })).toEqual({
			ok: false,
			error: { kind: "not-found", message: "Alert policy not found." },
		});
		expect(invalidateOrgRules).not.toHaveBeenCalled();
	});
});

describe("turnOnRecommendedRules", () => {
	it("creates the Owners and admins destination and the six rules bound to it, in one click", async () => {
		const { valuesSpy } = mockDb({ selectRows: [], returningRows: [{ id: CH, name: "Production deploys failing" }] });
		const result = await turnOnRecommendedRules();
		expect(result).toMatchObject({ ok: true, data: { destinationId: CH } });
		const [destination, rules, bindings] = valuesSpy.mock.calls.map((c) => c[0]);
		expect(destination).toMatchObject({
			org_id: "org-1",
			type: "email",
			name: "Owners and admins",
			config: { audience: "owners_and_admins" },
		});
		expect((rules as Array<{ name: string }>).map((r) => r.name)).toEqual([
			"Production deploys failing",
			"Waiting on a person",
			"Drift in production",
			"Clusters down",
			"Access to clouds and repos",
			"Usage limits",
		]);
		expect(bindings).toEqual([{ rule_id: CH, channel_id: CH }]);
		expect(invalidateOrgRules).toHaveBeenCalledWith("org-1");
	});

	it("leaves a recommended rule the org already has alone, and reuses its Owners and admins destination", async () => {
		// Every select answers with this row: the rule names (all six present) and the destination.
		const names = [
			"Production deploys failing",
			"Waiting on a person",
			"Drift in production",
			"Clusters down",
			"Access to clouds and repos",
			"Usage limits",
		].map((name) => ({ name, id: CH }));
		const { valuesSpy } = mockDb({ selectRows: names });
		const result = await turnOnRecommendedRules();
		expect(result).toMatchObject({ ok: true, data: { created: [], destinationId: CH } });
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("turns on only the picked rules, sent to Owners and admins and to the org's own destinations", async () => {
		const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		// In order: the ownership check (one row per asked id), the org's rule names, its Owners and admins.
		const { valuesSpy } = mockDb({
			selectQueue: [[{ id: OTHER }], [], [{ id: CH }]],
			returningRows: [{ id: CH, name: "Clusters down" }],
		});
		const result = await turnOnRecommendedRules({ ids: ["R4"], alsoTo: [OTHER, OTHER] });
		expect(result.ok).toBe(true);
		// The destination exists, so the writes are the rules, then their bindings.
		const [rules, bindings] = valuesSpy.mock.calls.map((c) => c[0]);
		expect(rules).toEqual([expect.objectContaining({ name: "Clusters down" })]);
		expect(bindings).toEqual([
			{ rule_id: CH, channel_id: CH },
			{ rule_id: CH, channel_id: OTHER },
		]);
	});

	it("refuses an unknown rule id and a destination outside the org, creating nothing", async () => {
		const { valuesSpy } = mockDb({ selectRows: [] });
		expect((await turnOnRecommendedRules({ ids: ["R9"] })).ok).toBe(false);
		expect((await turnOnRecommendedRules({ alsoTo: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"] })).ok).toBe(false);
		expect(valuesSpy).not.toHaveBeenCalled();
	});

	it("is refused without manage_alerts", async () => {
		vi.mocked(authorize).mockRejectedValue(new UnauthorizedError());
		mockDb();
		const result = await turnOnRecommendedRules();
		expect(result.ok).toBe(false);
	});
});

describe("triage: acknowledge, snooze, resolve, reopen", () => {
	const A1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const A2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const changed = { ok: true as const, alert: {} as never };
	const gone = { ok: false as const, reason: "not_found" as const };

	it("acknowledges each alert once, in the actor's org, and says which changed", async () => {
		mockDb();
		vi.mocked(acknowledgeAlert).mockResolvedValueOnce(changed).mockResolvedValueOnce(gone);
		const result = await acknowledgeAlerts({ ids: [A1, A2, A1] });
		expect(result).toEqual({ ok: true, data: { changed: [A1], skipped: [A2] } });
		expect(acknowledgeAlert).toHaveBeenCalledTimes(2);
		expect(vi.mocked(acknowledgeAlert).mock.calls[0]).toEqual(["org-1", A1, expect.any(String)]);
	});

	it("resolves and reopens through the person's paths", async () => {
		mockDb();
		vi.mocked(resolveAlertByPerson).mockResolvedValue(changed);
		vi.mocked(reopenAlert).mockResolvedValue(changed);
		expect(await resolveAlerts({ ids: [A1] })).toEqual({ ok: true, data: { changed: [A1], skipped: [] } });
		expect(await reopenAlerts({ ids: [A2] })).toEqual({ ok: true, data: { changed: [A2], skipped: [] } });
		expect(vi.mocked(resolveAlertByPerson).mock.calls[0]?.[0]).toBe("org-1");
		expect(reopenAlert).toHaveBeenCalledWith("org-1", A2);
	});

	it("snoozes until a future time, and refuses the past or more than a week", async () => {
		mockDb();
		vi.mocked(snoozeAlert).mockResolvedValue(changed);
		const until = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
		expect(await snoozeAlerts({ ids: [A1], until })).toEqual({ ok: true, data: { changed: [A1], skipped: [] } });
		expect(vi.mocked(snoozeAlert).mock.calls[0]?.[2]).toEqual(new Date(until));

		const past = await snoozeAlerts({ ids: [A1], until: new Date(Date.now() - 1000).toISOString() });
		expect(past).toMatchObject({ ok: false, error: { kind: "validation" } });
		const long = await snoozeAlerts({ ids: [A1], until: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString() });
		expect(long).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(snoozeAlert).toHaveBeenCalledTimes(1);
	});

	it("refuses an empty list, a non-id and more than a hundred, before touching anything", async () => {
		mockDb();
		for (const ids of [[], ["not-an-id"], Array.from({ length: 101 }, () => A1)]) {
			expect((await acknowledgeAlerts({ ids })).ok).toBe(false);
		}
		expect(acknowledgeAlert).not.toHaveBeenCalled();
	});

	// SPEC D4: acting on a raised alert is `respond_alerts`, which operators hold, not `manage_alerts`.
	it("asks for respond_alerts, not manage_alerts", async () => {
		mockDb();
		vi.mocked(resolveAlertByPerson).mockResolvedValueOnce(changed);
		await resolveAlerts({ ids: [A1] });
		expect(authorize).toHaveBeenCalledWith("respond_alerts", { type: "alert" });
		expect(authorize).not.toHaveBeenCalledWith("manage_alerts", expect.anything());
	});

	it("is refused without respond_alerts", async () => {
		vi.mocked(authorize).mockRejectedValue(new UnauthorizedError());
		mockDb();
		expect((await resolveAlerts({ ids: [A1] })).ok).toBe(false);
		expect(resolveAlertByPerson).not.toHaveBeenCalled();
	});
});
