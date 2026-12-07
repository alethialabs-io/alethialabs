// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
	CUSTOMER_DIRECTED_PARTIES,
	PROCESSING_PARTIES,
	publicProcessingParties,
} from "./processing";

describe("processing registry", () => {
	it("publishes active parties plus the conditional customer-directed ones", () => {
		expect(publicProcessingParties().map((party) => party.id)).toEqual([
			"hetzner",
			"cloudflare",
			"posthog",
			"stripe",
			"aws-ses",
			"google-workspace",
			"anthropic",
			"customer-cloud",
			"customer-git",
			"customer-connector",
		]);
	});

	// The hosted assistant runs on Alethia's own Anthropic key with Anthropic default models; the
	// customer configures no endpoint. So the model provider is Alethia's subprocessor and must be
	// listed as one, and the register must not describe a customer-chosen AI endpoint the hosted
	// product does not offer.
	it("registers the default AI model provider as Alethia's subprocessor", () => {
		const anthropic = PROCESSING_PARTIES.find((p) => p.id === "anthropic");
		expect(anthropic?.status).toBe("active");
		expect(anthropic?.role).toBe("subprocessor");
		expect(anthropic?.purposes.map((p) => p.name).join(" ")).toMatch(
			/only while the assistant is switched on/,
		);
		const customerAi = CUSTOMER_DIRECTED_PARTIES.filter((p) =>
			/\b(ai|model)\b/i.test(`${p.id} ${p.name}`),
		);
		expect(customerAi.map((p) => p.id)).toEqual([]);
	});

	it("never publishes an inactive or merely planned party", () => {
		const published = new Set(publicProcessingParties().map((p) => p.id));
		for (const party of PROCESSING_PARTIES) {
			if (party.status === "inactive" || party.status === "planned") {
				expect(published.has(party.id)).toBe(false);
			}
		}
		expect(published.has("grafana-prometheus")).toBe(false);
	});

	// Hosted transactional email moved from Resend to Amazon SES in eu-central-1. The register must
	// name the processor that actually receives recipients' addresses, and must not keep naming the
	// one that no longer does.
	it("registers Amazon SES as the active email processor and no longer lists Resend", () => {
		const ses = PROCESSING_PARTIES.find((p) => p.id === "aws-ses");
		expect(ses?.status).toBe("active");
		expect(ses?.region).toContain("eu-central-1");
		expect(ses?.purposes.map((p) => p.name).join(" ")).toMatch(/transactional email/i);
		expect(PROCESSING_PARTIES.some((p) => /resend/i.test(`${p.id} ${p.name}`))).toBe(false);
	});

	// Stripe was absent from this register entirely while billing was live and the pricing page said
	// "billed monthly through Stripe" — so the public privacy notice told data subjects that payment
	// details were not collected. An omission here is not under-disclosure, it is a false statement.
	it("registers the payment processor, because billing is live", () => {
		const stripe = PROCESSING_PARTIES.find((party) => party.id === "stripe");
		expect(stripe?.status).toBe("active");
		expect(stripe?.purposes.some((p) => p.lawfulBasis === "contract")).toBe(true);
		expect(stripe?.purposes.every((p) => p.consentRequired === false)).toBe(true);
	});

	// #7223: three recipients were configured outside the repository. Mail to the published addresses
	// lands in Google Workspace (the apex MX is Google's), support mail is also received by SES, and the
	// off-box backup goes to Amazon S3 in eu-central-1. Cloudflare Email Routing was disabled on
	// 2026-11-22, so Cloudflare must not be named for inbound mail.
	it("names the mailbox provider, SES inbound support mail and the off-box backup store", () => {
		const google = PROCESSING_PARTIES.find((p) => p.id === "google-workspace");
		expect(google?.status).toBe("active");
		expect(google?.purposes.map((p) => p.name).join(" ")).toMatch(/published addresses/);
		const ses = PROCESSING_PARTIES.find((p) => p.id === "aws-ses");
		const sesPurposes = ses?.purposes.map((p) => p.name).join(" ") ?? "";
		expect(sesPurposes).toMatch(/support address/);
		expect(sesPurposes).toMatch(/[Oo]ff-box backup/);
		const cloudflare = PROCESSING_PARTIES.find((p) => p.id === "cloudflare");
		expect(cloudflare?.purposes.map((p) => p.name).join(" ")).not.toMatch(/email/i);
	});

	// SUPPORT_SLACK_WEBHOOK_URL is not set in production (2026-12-07), so Slack receives nothing.
	it("does not register Slack, which receives nothing while the webhook is unset", () => {
		expect(PROCESSING_PARTIES.some((party) => /slack/i.test(`${party.id} ${party.name}`))).toBe(false);
	});

	// Paddle was stopped on 2026-12-01 (Alethia sells card purchases directly through Stripe), so it
	// is not in the register at all: a party that will never receive data is not a truthful entry.
	it("does not register Paddle, which no sale goes through", () => {
		expect(PROCESSING_PARTIES.some((party) => /paddle/i.test(`${party.id} ${party.name}`))).toBe(false);
	});

	// Customer-directed entries are CATEGORIES, never company names: Alethia has no agreement with,
	// and no knowledge of, which cloud or model endpoint a given customer connects. An unevidenced
	// company name in a processing register is the same defect as a missing one, pointing the other way.
	it("discloses customer-directed providers by category, not by company", () => {
		const conditional = publicProcessingParties().filter(
			(party) => party.status === "customer-directed",
		);
		expect(conditional.length).toBeGreaterThan(0);
		const forbidden =
			/\b(aws|amazon|google|gcp|azure|microsoft|alibaba|hetzner|github|gitlab|anthropic|openai)\b/i;
		for (const party of conditional) {
			expect(party.name).not.toMatch(forbidden);
		}
	});

	it("keeps PostHog consent purposes separate from operational diagnostics", () => {
		const posthog = PROCESSING_PARTIES.find((party) => party.id === "posthog");

		expect(
			posthog?.purposes.filter((purpose) => purpose.consentRequired),
		).toHaveLength(2);
		expect(posthog?.purposes).toContainEqual({
			name: "Server and migration error diagnostics and operational logs",
			lawfulBasis: "legitimate-interests",
			consentRequired: false,
		});
	});

	// Consent v2 offers ONE optional choice. A register that still described masked session replay
	// would be disclosing processing the product does not perform and offers no control for — and a
	// register nobody can reconcile with the product is not a truthful register, whichever direction
	// it errs in.
	it("describes no processing the product does not perform", () => {
		const described = [...PROCESSING_PARTIES, ...CUSTOMER_DIRECTED_PARTIES].flatMap((party) =>
			party.purposes.map((purpose) => purpose.name.toLowerCase()),
		);
		expect(described.filter((name) => name.includes("replay"))).toEqual([]);
	});

	// Every consent-gated purpose must correspond to a choice somebody is actually asked. Consent v2
	// offers exactly one in the browser: analytics. The only other is the release-email subscription
	// on the Releases page, confirmed by email (double opt-in). Adding a consent purpose here without a
	// matching control would collect on a basis nobody was asked for.
	it("gates no more purposes on consent than there are choices offered", () => {
		const consentGated = PROCESSING_PARTIES.flatMap((party) =>
			party.purposes.filter((purpose) => purpose.consentRequired),
		);
		for (const purpose of consentGated) {
			expect(purpose.lawfulBasis).toBe("consent");
		}
		// PostHog's two consent purposes are facets of the single "product analytics" choice; SES's one
		// is the Releases page subscription.
		expect(
			new Set(
				PROCESSING_PARTIES.filter((party) =>
					party.purposes.some((purpose) => purpose.consentRequired),
				).map((party) => party.id),
			),
		).toEqual(new Set(["posthog", "aws-ses"]));
		const ses = PROCESSING_PARTIES.find((party) => party.id === "aws-ses");
		expect(
			ses?.purposes.filter((purpose) => purpose.consentRequired).map((p) => p.name),
		).toEqual(["Release emails to people who subscribe on the Releases page and confirm by email"]);
	});

	// Release emails go to account holders by default, which is legitimate interests with an
	// objection, not consent; and to website subscribers, which is consent. The register must state
	// both, on the processor that keeps the list, and no new party.
	it("registers release emails on Amazon SES under both of their bases", () => {
		const ses = PROCESSING_PARTIES.find((party) => party.id === "aws-ses");
		const release = ses?.purposes.filter((p) => /release emails/i.test(p.name)) ?? [];
		expect(release.map((p) => p.lawfulBasis).sort()).toEqual(["consent", "legitimate-interests"]);
		expect(release.find((p) => p.lawfulBasis === "legitimate-interests")?.consentRequired).toBe(false);
		expect(ses?.region).toContain("eu-central-1");
	});
});
