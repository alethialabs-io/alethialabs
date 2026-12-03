// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The shadow experiment (design 2026-12-03 §3.4): the hosted package, registered ONCE with the
// dispatching shadow core as lib/hosted.ts registers it, computes the фактура the control issued
// through a recording core, and the result is compared field by field and by PDF hash with no ignore
// list. These tests stand a fake package in for the real one (fixtures.ts): it drives the core exactly
// as the package's issuer does (issue with the given number, store the PDF, attach it).

import type { InvoiceDocumentPort } from "@alethia/billing-api";
import { describe, expect, it, vi } from "vitest";
import type { OperatorAlert } from "@/lib/billing/operator-alert";
import { diffFields, runShadowExperiment, type ShadowExperimentDeps } from "@/lib/billing/shadow/experiment";
import {
	dispatchingShadowCore,
	issueInstant,
	readOnlyStripe,
	ShadowRefused,
	sha256Hex,
	viesAnswer,
} from "@/lib/billing/shadow/recording-core";
import { type ReplayDeps, replayShadow, shadowSelfTest } from "@/lib/billing/shadow/replay";
import type { Factura } from "@/lib/db/schema";
import { USD_RATE } from "../factura/fixtures";
import {
	type Behaviour,
	fakePackage,
	INVOICE,
	insertFor,
	LIVE,
	LIVE_PDF,
	member,
	PDF_KEY,
	SOURCE,
	stripeDouble,
} from "./fixtures";

vi.mock("server-only", () => ({}));
// replay.ts's production half reaches the database, Stripe and the real reads; none of it runs here.
vi.mock("@/lib/billing/shadow/deps", () => ({ productionShadowDeps: vi.fn() }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

/** The experiment's dependencies around `port`, keeping the evidence and the pages it writes. */
function deps(port: InvoiceDocumentPort, live: Factura | null = LIVE) {
	const evidence = new Map<string, string>();
	const alerts: OperatorAlert[] = [];
	const stripe = stripeDouble();
	const eurRate = vi.fn(async () => null);
	const d: ShadowExperimentDeps = {
		candidate: { port, info: { coreVersion: 2, upstreamCommit: "abc123" } },
		findLive: async () => live,
		findLiveCreditNote: async () => null,
		creditNoteState: async () => {
			throw new Error("a фактура experiment reads no credit-note state");
		},
		refundsOfCharge: async () => [],
		reads: {
			getObject: async (key) => (key === PDF_KEY ? Uint8Array.from(LIVE_PDF) : null),
			eurRate,
			stripe: () => stripe,
			nraEshopNumber: () => "SHOULD-NOT-BE-READ",
			log: { info() {}, error() {} },
		},
		putEvidence: async (key, body) => {
			if (evidence.has(key)) throw new Error(`evidence key reused: ${key}`);
			evidence.set(key, new TextDecoder().decode(body));
		},
		alert: async (a) => {
			alerts.push(a);
			return true;
		},
		clock: () => new Date("2027-01-16T10:00:05.000Z"),
		timeoutMs: 200,
	};
	return { d, evidence, alerts, stripe, eurRate };
}

describe("a candidate that reproduces the live document", () => {
	it("matches with an empty diff, stores one immutable record and pages nobody", async () => {
		const { d, evidence, alerts } = deps(fakePackage());
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.error).toBeNull();
		expect(e.outcome).toBe("match");
		expect(e.fieldDiff).toEqual([]);
		expect(e.pdf).toEqual({
			candidateSha256: sha256Hex(LIVE_PDF),
			storedSha256: sha256Hex(LIVE_PDF),
			recordedSha256: sha256Hex(LIVE_PDF),
		});
		expect(alerts).toEqual([]);
		const keys = [...evidence.keys()];
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatch(/^shadow\/2027-01-16\/0000000001-live-2027-01-16T10:00:05\.000Z-[0-9a-f]{8}\.json$/);
		const record: unknown = JSON.parse(evidence.get(keys[0] ?? "") ?? "null");
		expect(record).toMatchObject({
			schema: 2,
			mode: "live",
			kind: "invoice",
			outcome: "match",
			providerRefundId: null,
			creditNoteInputs: null,
			candidate: { upstreamCommit: "abc123" },
		});
	});

	it("hands the candidate the live number, issue instant, VIES answers, EUR rate and e-shop number (E0)", async () => {
		const seen: NonNullable<Behaviour["seen"]> = {};
		const { d, eurRate } = deps(fakePackage({ seen }));
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("match");
		expect(seen.now).toEqual(LIVE.createdAt);
		// The live document recorded no VIES answer and printed no e-shop block.
		expect(seen.vies).toEqual({ status: "unavailable", reason: "hosted shadow: the live document recorded no VIES answer" });
		expect(seen.prior).toBeNull();
		expect(seen.rate).toEqual({ rate: USD_RATE.eurPerUnit, source: USD_RATE.source });
		expect(eurRate).not.toHaveBeenCalled();
		expect(seen.eshop).toBe("SHOULD-NOT-BE-READ");
	});
});

describe("a candidate that differs", () => {
	it("is a mismatch naming the field, with hashes and never the values, and pages", async () => {
		const { d, evidence, alerts } = deps(
			fakePackage({
				insert: (i) => ({ ...i, snapshot: { ...i.snapshot, recipient: { ...i.snapshot.recipient, name: "Mallory Ltd" } } }),
			}),
		);
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("mismatch");
		expect(e.fieldDiff.map((f) => f.field)).toEqual(["snapshot.recipient.name"]);
		expect(e.fieldDiff[0]?.live).toMatch(/^[0-9a-f]{64}$/);
		const text = [...evidence.values()].join("");
		expect(text).not.toContain("Mallory");
		expect(text).not.toContain("Acme");
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.subject).toEqual({ type: "stripe_customer", id: "hosted-shadow:0000000001" });
		expect(alerts[0]?.summary).toContain("snapshot.recipient.name");
		expect(e.alerted).toBe(true);
		expect(e.alertQueued).toBe(true);
	});

	it("is a mismatch when the PDF differs from the stored original by one byte", async () => {
		const other = Uint8Array.from(LIVE_PDF);
		other[0] = (other[0] ?? 0) ^ 1;
		const { d, alerts } = deps(fakePackage({ pdf: other }));
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("mismatch");
		// The PDF hash recorded at attach is a row column, so it differs too.
		expect(e.fieldDiff.map((f) => f.field)).toEqual(["pdfSha256"]);
		expect(e.pdf.candidateSha256).toBe(sha256Hex(other));
		expect(alerts).toHaveLength(1);
	});

	it("is a mismatch when the candidate does not issue", async () => {
		const port = fakePackage();
		port.issueForPaidInvoice = async () => ({ ok: false, reason: "vies_unavailable", detail: "DE123456789", dueBy: null });
		const { d } = deps(port);
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("mismatch");
		expect(e.candidateOutcome).toEqual({ ok: false, reason: "vies_unavailable" });
		expect(JSON.stringify(e)).not.toContain("DE123456789");
	});
});

describe("E2: the candidate cannot write", () => {
	it("refuses a Stripe write, records it, never reaches the real client, and the experiment is an error", async () => {
		const { d, stripe, alerts } = deps(
			fakePackage({
				extra: async (core) => {
					member(member(core.stripe(), "customers"), "create");
				},
			}),
		);
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("error");
		expect(e.refused).toEqual(["stripe.customers.create"]);
		expect(e.error).toMatch(/ShadowRefused: hosted shadow: refused stripe\.customers\.create/);
		expect(stripe.customers.create).not.toHaveBeenCalled();
		expect(alerts).toHaveLength(1);
	});

	it("refuses the sweep's store writes, and the credit-note reads in a фактура experiment", async () => {
		const { d } = deps(
			fakePackage({
				extra: async (core) => {
					await core.documents.creditedMinor("f-live").catch(() => 0);
					await core.documents.markIssued("row", { number: "1", pdfKey: "k", hostedInvoiceUrl: null });
				},
			}),
		);
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("error");
		expect(e.refused).toEqual(["documents.creditedMinor (a фактура experiment issues no credit note)", "documents.markIssued"]);
	});

	it("forwards the Stripe reads the issuer makes, bound to the real client", async () => {
		const stripe = stripeDouble();
		const refused: string[] = [];
		const client = readOnlyStripe(stripe, (w) => refused.push(w));
		const retrieve = member(member(client, "invoices"), "retrieve");
		if (typeof retrieve !== "function") throw new Error("no retrieve");
		await expect(Reflect.apply(retrieve, undefined, ["in_1"])).resolves.toEqual({ id: "in_1" });
		expect(stripe.invoices.retrieve).toHaveBeenCalledWith("in_1");
		expect(() => member(member(client, "invoices"), "create")).toThrow(ShadowRefused);
		expect(() => member(client, "paymentMethods")).toThrow(ShadowRefused);
		expect(member(client, "then")).toBeUndefined();
		expect(refused).toEqual(["stripe.invoices.create", "stripe.paymentMethods"]);
	});

	it("the registered core refuses everything outside an experiment", async () => {
		const core = dispatchingShadowCore(2);
		expect(() => core.now()).toThrow(ShadowRefused);
		await expect(core.documents.issue(() => insertFor("0000000009"))).rejects.toThrow(/outside a shadow experiment/);
		await expect(core.storage.put("k", new Uint8Array())).rejects.toThrow(ShadowRefused);
		expect(() => core.stripe()).toThrow(ShadowRefused);
		expect(() => core.log.info("quiet")).not.toThrow();
	});
});

describe("an experiment that cannot finish", () => {
	it("times out, pages, and never throws", async () => {
		const { d, alerts } = deps(fakePackage({ hang: true }));
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("timeout");
		expect(alerts).toHaveLength(1);
	});

	it("is an error when there is no live document to compare with", async () => {
		const { d } = deps(fakePackage(), null);
		const e = await runShadowExperiment(SOURCE, "replay", d);
		expect(e.outcome).toBe("error");
		expect(e.number).toBeNull();
	});

	it("pages when the evidence cannot be stored, and still resolves", async () => {
		const { d, alerts } = deps(fakePackage());
		d.putEvidence = async () => {
			throw new Error("bucket down");
		};
		const e = await runShadowExperiment(SOURCE, "live", d);
		expect(e.outcome).toBe("match");
		expect(alerts.map((a) => a.title)).toEqual(["Hosted shadow: an experiment's evidence could not be stored"]);
	});
});

describe("replay and the E1 self-test", () => {
	/** Replay dependencies over `rows`, each answered by the same Stripe invoice. */
	function replayDeps(port: InvoiceDocumentPort, rows: Factura[]): ReplayDeps & { pages: OperatorAlert[] } {
		const { d, alerts } = deps(port);
		return {
			experiment: d,
			documents: async () => rows,
			retrieveInvoice: async () => INVOICE,
			retrieveRefund: async () => {
				throw new Error("no credit notes here");
			},
			pages: alerts,
		};
	}

	it("self-test passes when both deliberate changes are recorded as mismatches and paged", async () => {
		const r = replayDeps(fakePackage(), [LIVE]);
		const result = await shadowSelfTest(r);
		expect(result.passed).toBe(true);
		expect(result.field.mode).toBe("self-test");
		expect(result.field.fieldDiff.map((f) => f.field)).toEqual(["issueDate"]);
		expect(result.pdf.outcome).toBe("mismatch");
		expect(r.pages).toHaveLength(2);
	});

	it("self-test fails when the candidate cannot run, so detection is not demonstrated", async () => {
		const port = fakePackage();
		port.issueForPaidInvoice = async () => {
			throw new Error("broken package");
		};
		const result = await shadowSelfTest(replayDeps(port, [LIVE]));
		expect(result.passed).toBe(false);
		expect(result.field.outcome).toBe("error");
	});

	it("replay counts every document, and compares nothing when nothing was issued", async () => {
		const none = { match: 0, mismatch: 0, error: 0, timeout: 0 };
		await expect(replayShadow(replayDeps(fakePackage(), []))).resolves.toEqual({
			compared: 0,
			outcomes: none,
			byKind: { invoice: { issued: 0, compared: 0, outcomes: none }, credit_note: { issued: 0, compared: 0, outcomes: none } },
			failures: [],
			notReplayed: [],
		});
		const summary = await replayShadow(replayDeps(fakePackage(), [LIVE]));
		expect(summary.compared).toBe(1);
		expect(summary.outcomes).toEqual({ ...none, match: 1 });
		expect(summary.byKind.invoice).toEqual({ issued: 1, compared: 1, outcomes: { ...none, match: 1 } });
		expect(summary.byKind.credit_note.compared).toBe(0);
	});
});

describe("the comparison and the passed-in inputs", () => {
	it("diffs leaf paths over both sides' keys and compares arrays whole", () => {
		expect(diffFields({ a: { b: 1, c: [1, 2] } }, { a: { b: 1, c: [1, 2] } })).toEqual([]);
		expect(diffFields({ a: { b: 1 } }, { a: { b: 2, d: 3 } }).map((f) => f.field)).toEqual(["a.b", "a.d"]);
		expect(diffFields({ c: [1, 2] }, { c: [2, 1] }).map((f) => f.field)).toEqual(["c"]);
		const [missing] = diffFields({ a: 1 }, {});
		expect(missing?.candidate).toBeNull();
	});

	it("reads the issue instant from the live row, and its recorded date across Sofia's midnight", () => {
		expect(issueInstant({ createdAt: new Date("2027-01-16T10:00:00Z"), issueDate: "2027-01-16" })).toEqual(
			new Date("2027-01-16T10:00:00Z"),
		);
		// 22:00:00.010 UTC is already the 17th in Sofia; the issuer read its clock on the 16th.
		expect(issueInstant({ createdAt: new Date("2027-01-16T22:00:00.010Z"), issueDate: "2027-01-16" })).toEqual(
			new Date("2027-01-16T12:00:00Z"),
		);
	});

	it("replays the recorded VIES answer exactly", () => {
		const checkedAt = "2027-01-15T09:00:01.000Z";
		expect(
			viesAnswer({
				viesEvidence: {
					country: "DE",
					vatNumber: "DE123456789",
					verdict: "valid",
					checkedAt,
					requestIdentifier: "WAPI1",
					name: "ACME",
					reason: null,
				},
			}),
		).toEqual({ status: "valid", name: "ACME", address: null, requestIdentifier: "WAPI1", checkedAt: new Date(checkedAt) });
		expect(
			viesAnswer({
				viesEvidence: {
					country: "DE",
					vatNumber: "DE123456789",
					verdict: "unavailable",
					checkedAt: null,
					requestIdentifier: null,
					name: null,
					reason: "MS_UNAVAILABLE",
				},
			}),
		).toEqual({ status: "unavailable", reason: "MS_UNAVAILABLE" });
	});
});
