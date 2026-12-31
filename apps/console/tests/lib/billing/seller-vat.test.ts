// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The console's commerce switch (lib/billing/seller-vat.ts): sales are made as a VAT-registered supplier
// exactly when the registration is in effect AND a live direct card sale is configured — and the three
// environment variables that configure it actually reach the production box.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// A live sale needs the deploy's NRA number to equal the published one (direct-card.ts); the real
// package publishes none until the NRA issues it, so this measures against a package that does.
vi.mock("@repo/legal/entity", async (importActual) => {
	const actual = await importActual<typeof import("@repo/legal/entity")>();
	return { ...actual, LEGAL_ENTITY: { ...actual.LEGAL_ENTITY, eShopRegistrationNumber: "RF0001234" } };
});

import {
	DIRECT_SALE_OPENS_ON_ENV,
	NRA_ESHOP_NUMBER_ENV,
	STRIPE_CARD_CHECKOUT_ENV,
} from "@/lib/billing/provider/direct-card";
import { sellerVatRegistered } from "@/lib/billing/seller-vat";
import { STRIPE_TAX_ENABLED_ENV } from "@/lib/billing/stripe-tax-switch";

const CONSOLE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REPO = join(CONSOLE, "..", "..");

/** Every key a LIVE direct sale needs, with the published NRA number — but no first sale day. */
const LIVE_KEYS: Readonly<Record<string, string>> = {
	STRIPE_SECRET_KEY: "sk_live_example",
	[STRIPE_CARD_CHECKOUT_ENV]: "1",
	[NRA_ESHOP_NUMBER_ENV]: "RF0001234",
	[STRIPE_TAX_ENABLED_ENV]: "true",
};

/** A LIVE direct sale, fully configured, with a first sale day set to 2027-01-02 (a test day, not a ruling). */
const LIVE: Readonly<Record<string, string>> = { ...LIVE_KEYS, [DIRECT_SALE_OPENS_ON_ENV]: "2027-01-02" };

/** Noon in Sofia on the given calendar day. */
function sofiaNoon(day: string): Date {
	return new Date(`${day}T10:00:00Z`);
}

const JAN_2 = sofiaNoon("2027-01-02");

/** {@link LIVE} with the first sale day moved before the registration, to measure the registration alone. */
const LIVE_EARLY: Readonly<Record<string, string>> = { ...LIVE, [DIRECT_SALE_OPENS_ON_ENV]: "2026-11-01" };

describe("sellerVatRegistered", () => {
	it("is true with a live direct sale configured once the registration is in effect", () => {
		expect(sellerVatRegistered(LIVE, JAN_2)).toBe(true);
		expect(sellerVatRegistered(LIVE_EARLY, sofiaNoon("2026-12-01"))).toBe(true);
	});

	// The sale-start day gates this exactly as it gates the checkout: Early Access stays open and EU
	// businesses keep the grant until the day a sale can actually be taken.
	it("is false before the first sale day, with everything configured", () => {
		expect(sellerVatRegistered(LIVE, sofiaNoon("2026-12-31"))).toBe(false);
		// 2027-01-01T22:30Z is already 2 January in Sofia (UTC+2).
		expect(sellerVatRegistered(LIVE, new Date("2027-01-01T21:30:00Z"))).toBe(false);
		expect(sellerVatRegistered(LIVE, new Date("2027-01-01T22:30:00Z"))).toBe(true);
		expect(sellerVatRegistered({ ...LIVE, [DIRECT_SALE_OPENS_ON_ENV]: "2027-02-01" }, JAN_2)).toBe(false);
		expect(sellerVatRegistered({ ...LIVE, [DIRECT_SALE_OPENS_ON_ENV]: "soon" }, JAN_2)).toBe(false);
	});

	// The paid launch is held: with no first sale day set, no day of the year makes this true, so
	// Early Access stays open and EU businesses keep the grant — what it shows today for "not selling".
	it.each(["2027-01-01", "2027-01-02", "2027-06-01"])("is false on %s with every key but no first sale day", (day) => {
		expect(sellerVatRegistered(LIVE_KEYS, sofiaNoon(day))).toBe(false);
		expect(sellerVatRegistered({ ...LIVE_KEYS, [DIRECT_SALE_OPENS_ON_ENV]: "  " }, sofiaNoon(day))).toBe(false);
	});

	it("is false before the registration took effect, whatever is configured", () => {
		expect(sellerVatRegistered(LIVE_EARLY, sofiaNoon("2026-11-30"))).toBe(false);
		// 2026-11-30T22:30Z is already 1 December in Sofia (UTC+2): the Sofia day decides, not UTC's.
		expect(sellerVatRegistered(LIVE_EARLY, new Date("2026-11-30T21:30:00Z"))).toBe(false);
		expect(sellerVatRegistered(LIVE_EARLY, new Date("2026-11-30T22:30:00Z"))).toBe(true);
	});

	it.each([
		["the checkout switch", STRIPE_CARD_CHECKOUT_ENV],
		["the NRA e-shop number", NRA_ESHOP_NUMBER_ENV],
		["Stripe Tax", STRIPE_TAX_ENABLED_ENV],
		["the first sale day", DIRECT_SALE_OPENS_ON_ENV],
	])("is false without %s", (_label, name) => {
		expect(sellerVatRegistered({ ...LIVE, [name]: undefined }, JAN_2)).toBe(false);
	});

	it("is false when the deploy's NRA number is not the published one", () => {
		expect(sellerVatRegistered({ ...LIVE, [NRA_ESHOP_NUMBER_ENV]: "RF0009999" }, JAN_2)).toBe(false);
	});

	// The test-mode waiver opens the card checkout on a sandbox env, but it is not a live configuration,
	// so such an env keeps behaving as an unregistered seller, as it did while the constant was false.
	it("is false on the Stripe TEST-mode waiver alone", () => {
		expect(sellerVatRegistered({ STRIPE_SECRET_KEY: "sk_test_example" }, JAN_2)).toBe(false);
		expect(sellerVatRegistered({ STRIPE_SECRET_KEY: "sk_test_example", BILLING_PROVIDER: "stripe" }, JAN_2)).toBe(
			false,
		);
	});

	it("is false with nothing configured", () => {
		expect(sellerVatRegistered({}, JAN_2)).toBe(false);
	});
});

/** Calls `fn` for every .ts/.tsx file under `dir`. */
function walk(dir: string, fn: (file: string) => void): void {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, fn);
		else if (/\.tsx?$/.test(name)) fn(path);
	}
}

/** The property access, and not `LEGAL_ENTITY.vatRegisteredFrom`. */
const READS_CONSTANT = /LEGAL_ENTITY\.vatRegistered\b/;

/** The source with block and line comments removed (a `//` inside a string is rare enough here). */
function withoutComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the console reads the derived switch, not the package constant", () => {
	// WHAT THIS RANGES OVER: the CODE (comments stripped) of the console's app/, lib/ and components/
	// source, for the property access `LEGAL_ENTITY.vatRegistered` (not `…vatRegisteredFrom`). A read
	// through a destructured or renamed binding is not seen. The one allowed reader is the фактура's
	// fallback for an entity record with no registration date, which never applies while
	// `vatRegisteredFrom` is set (factura/vat-treatment.ts `registeredOn`).
	it("only factura/vat-treatment.ts reads LEGAL_ENTITY.vatRegistered", () => {
		const readers: string[] = [];
		for (const dir of ["app", "lib", "components"]) {
			walk(join(CONSOLE, dir), (file) => {
				if (READS_CONSTANT.test(withoutComments(readFileSync(file, "utf8")))) readers.push(relative(CONSOLE, file));
			});
		}
		expect(readers.sort()).toEqual(["lib/billing/factura/vat-treatment.ts"]);
	});
});

describe("the production deploy emits every variable the switch reads", () => {
	// deploy/prod/README.md: "the emit list is the real gate" — a vault key reaches the box only if the
	// assembly script writes it. Before the paid go-live PR, STRIPE_CARD_CHECKOUT and NRA_ESHOP_NUMBER
	// were documented but never emitted, so no vault value could have opened the checkout.
	const script = readFileSync(join(REPO, "scripts/ci/deploy-console-assemble-env.sh"), "utf8");

	it.each([STRIPE_CARD_CHECKOUT_ENV, NRA_ESHOP_NUMBER_ENV, STRIPE_TAX_ENABLED_ENV, DIRECT_SALE_OPENS_ON_ENV])("emits %s", (name) => {
		expect(script).toMatch(new RegExp(`^\\s*emit ${name}\\s*$`, "m"));
	});
});
