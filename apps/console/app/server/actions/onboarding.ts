"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Server actions for the post-signup /onboarding setup flow. The org plugin is
// EE-gated and not loaded in the community build, so we configure the
// auto-provisioned primary org by writing the `organization` table directly
// (mirroring provisionPrimaryOrg) rather than via authClient.organization.*.

import { and, eq, ne } from "drizzle-orm";
import { unstable_rethrow } from "next/navigation";
import { getLocale } from "next-intl/server";
import { z } from "zod";
import { startProTrial, type TrialPriceChanged } from "@/app/server/actions/billing";
import { acceptLegalDocuments, declarePayer } from "@/app/server/actions/legal";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import {
	ACCEPTED_DOCUMENTS,
	acceptanceLocale,
	requiredMessage,
} from "@/components/legal/terms-acceptance-copy";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, FieldRefusal, type ActionResult } from "@/lib/actions/result";
import { UnauthorizedError } from "@/lib/auth/errors";
import {
	completeOnboarding,
	getPrimaryOrg,
	resolveOnboarding,
} from "@/lib/auth/onboarding";
import { getOwner } from "@/lib/auth/owner";
import { currentActor } from "@/lib/authz/guard";
import { getEntitlements } from "@/lib/authz/entitlements";
import {
	hasAcceptedCurrentDocuments,
	PaidConversionNotAllowedError,
} from "@/lib/billing/eligibility";
import { isUsStateCode } from "@/lib/billing/tax-ids";
import { SERVER_STARTED_SALE } from "@/lib/billing/server-started-sale";
import { getServiceDb } from "@/lib/db";
import { type CloudProvider, organization } from "@/lib/db/schema";
import { cliViewableProjectIds } from "@/lib/cli/project-access";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import {
	type CloudAccountFact,
	type CloudStep,
	type ProjectFirstRun,
	readOrgSetupFacts,
} from "@/lib/onboarding/first-run";
import { log } from "@/lib/observability/log";
import { readViewerSetupAccess, type ViewerSetupAccess } from "@/lib/onboarding/viewer-setup-access";
import { RESERVED_SLUGS } from "@/lib/routing";
import { ORG_SLUG_TOO_LONG_CODE, orgSlugShapeRefusal } from "@repo/org-slug";
import { sentence } from "@/i18n/sentences";
import { sentenceForRequest } from "@/lib/i18n/request-sentences";

/**
 * {@link configureOnboardingOrg}'s result: the persisted slug, or a refusal the user can read.
 *
 * A refusal is RETURNED, not thrown, because this is a `"use server"` export: in a production build
 * (`next build` + `next start`, which the `qa` release-gate leg drives) Next redacts a thrown
 * `Error`'s message to a digest and answers HTTP 500, so "That slug is reserved" never reached the
 * form — the #4644 class, fixed for `projects.ts` and missed here (#5415). Only refusals the user
 * can act on (name, slug format, reserved, taken) travel this way; an unauthenticated caller, a
 * missing org or a non-owner still throw, because the onboarding form cannot fix any of those.
 */
export type ConfigureOnboardingOrgResult =
	| { ok: true; slug: string }
	| { ok: false; error: string };

/**
 * Renames the current user's primary organization and sets its URL slug (the
 * "Create your organization" step of /onboarding). Owner-gated; validates the slug
 * format and global uniqueness, treating the org's own current slug as available.
 * Returns the persisted slug, or a readable refusal (see {@link ConfigureOnboardingOrgResult}).
 */
export async function configureOnboardingOrg(input: {
	name: string;
	slug: string;
}): Promise<ConfigureOnboardingOrgResult> {
	const userId = await getOwner();
	if (!userId) throw new Error("Not authenticated");

	const org = await getPrimaryOrg(userId);
	if (!org) throw new Error("No organization to configure.");
	if (org.role !== "owner") {
		throw new Error("Only the organization owner can configure it.");
	}

	const name = input.name.trim();
	const slug = input.slug.trim().toLowerCase();
	if (name.length < 2) {
		return { ok: false, error: NAME_REFUSAL };
	}
	// The one org-slug rule (@repo/org-slug), which names which half failed: a 64-character slug
	// told "use lowercase letters" has nothing to fix.
	// Each refusal is a server sentence (i18n/sentences), so the action boundary says it in the
	// request's language; the English text is the package's and the old literals', unchanged.
	const shape = orgSlugShapeRefusal(slug);
	if (shape) {
		return {
			ok: false,
			error: sentence(shape.code === ORG_SLUG_TOO_LONG_CODE ? "orgSlugTooLong" : "orgSlugInvalidFormat"),
		};
	}
	if (RESERVED_SLUGS.has(slug)) {
		return { ok: false, error: sentence("orgSlugReserved") };
	}

	// Unique across all orgs except this one (the user keeps their own slug).
	const [taken] = await getServiceDb()
		.select({ id: organization.id })
		.from(organization)
		.where(and(eq(organization.slug, slug), ne(organization.id, org.id)))
		.limit(1);
	if (taken) return { ok: false, error: sentence("orgSlugTaken") };

	await getServiceDb()
		.update(organization)
		.set({ name, slug, updatedAt: new Date() })
		.where(eq(organization.id, org.id));

	return { ok: true, slug };
}

/** The one refusal of {@link configureOnboardingOrg} that is about the NAME; every other is about the slug. */
const NAME_REFUSAL = sentence("orgNameRequired");

/** What onboarding submits: the org, the plan, the terms the person ticked, and — for Pro — the payer. */
const finishOnboardingInput = z.object({
	name: z.string().max(200),
	slug: z.string().max(200),
	plan: z.enum(["community", "pro"]),
	/**
	 * The documents the checkbox the person ticked named, each at the version it printed. Empty when no
	 * box was shown. The server decides what must be accepted; this only lets it refuse an acceptance
	 * of a version the page did not show (a document sealed while the page was open).
	 */
	acceptedDocuments: z
		.array(z.object({ id: z.string().min(1).max(64), version: z.string().min(1).max(64) }))
		.max(16),
	/** The browser's own clock, recorded beside the server's with the acceptance. Untrusted. */
	clientTimestamp: z.string().datetime().nullable(),
	/** The payer facts the purchase gate reads before the trial starts. Required for `pro`. */
	payer: z
		.object({
			capacity: z.enum(["consumer", "organization"]),
			billingCountry: z.string().trim().length(2),
			authorityAttestation: z.string().trim().max(200).nullable(),
			/**
			 * The Early Access facts (#7324): whether a business has a VAT number (and which), and a US
			 * payer's state. Optional so an older tab still parses; the purchase gate then refuses an EU
			 * business or a US payer as undeclared, and the form says which field to fill.
			 */
			vatIdStatus: z.enum(["given", "not_given"]).nullable().optional(),
			vatId: z.string().trim().max(32).nullable().optional(),
			billingState: z.string().trim().max(2).nullable().optional(),
		})
		.nullable(),
});

/** What the onboarding form sends to {@link finishOnboarding}. */
export type FinishOnboardingInput = z.input<typeof finishOnboardingInput>;

/** What a finished onboarding hands back: the org's slug, for the destination `/{slug}/~/new`. */
export interface FinishOnboardingResult {
	slug: string;
}

/** Said when the org already has a payment that has not been confirmed. */
const IN_FLIGHT_REFUSAL = sentence("paymentBeingConfirmed");

/** Said when the box was not ticked, or ticked for a version that is no longer current. */
const TERMS_CHANGED = sentence("termsChanged");

/**
 * Finishes post-signup setup in ONE server call (WIZ-W6, #6929): names the primary org, records the
 * terms acceptance the inline checkbox gave, and — on Pro — declares the payer and starts the
 * card-less trial, then marks setup complete. Through the mutation contract, so every refusal reaches
 * the form as a value, under the field it is about.
 *
 * WHY ONE CALL, IN THIS ORDER. The form used to make four calls of its own and mark completion last
 * from the browser, so a reload between them showed the plan chooser again. Here:
 *   1. `resolveOnboarding` first. A setup the server already considers finished (`complete`, or a
 *      live plan with only the completion write missing) is finished again, idempotently, and starts
 *      nothing — a second tab, or Back after finishing, cannot start a second trial.
 *   2. Every check that writes nothing (the terms box, the payer facts) before the first write.
 *   3. The org's name and slug, then the acceptance through `acceptLegalDocuments`, exactly as the
 *      `/accept-terms` page records it.
 *   4. Pro: the payer facts go on the org's billing row through `declarePayer` — the same writer the
 *      upgrade sheet uses — and only then `startProTrial`, so the purchase gate it runs reads the
 *      facts just declared. A refused or failed trial leaves setup NOT complete and says why; the
 *      org stays named, the acceptance stays recorded, and choosing Hobby finishes.
 *   5. Completion last. If that write is lost after a trial started, `resolveOnboarding` reads the
 *      live plan on the next load and finishes it (`settled`).
 *
 * The session's active org is set here, server-side, instead of from a mount effect in the form;
 * the trial and the payer facts name the org explicitly, so neither depends on it.
 */
export async function finishOnboarding(
	raw: FinishOnboardingInput,
): Promise<ActionResult<FinishOnboardingResult>> {
	return defineAction({ input: finishOnboardingInput, run: ({ input }) => runFinishOnboarding(input) })(
		raw,
	);
}

/** The body of {@link finishOnboarding}, on parsed input. */
async function runFinishOnboarding(
	input: z.output<typeof finishOnboardingInput>,
): Promise<FinishOnboardingResult> {
	const userId = await getOwner();
	if (!userId) throw new UnauthorizedError();

	const state = await resolveOnboarding(userId);
	switch (state.kind) {
		case "complete": {
			const org = await getPrimaryOrg(userId);
			return { slug: org?.slug ?? "" };
		}
		case "settled":
			await completeOnboarding(userId);
			return { slug: state.org.slug };
		case "in-flight":
			throw new ActionRefusal("conflict", IN_FLIGHT_REFUSAL);
		case "no-org":
			throw new ActionRefusal(
				"not-found",
				sentence("orgNotSetUp"),
			);
		case "unknown":
			throw new Error("onboarding state could not be read");
		case "not-started":
			break;
	}
	const org = state.org;
	if (org.role !== "owner") {
		throw new ActionRefusal("conflict", sentence("ownerOnlyFinish"));
	}

	// The terms box: required whenever the current documents are not all accepted, and only for the
	// versions the page printed. Asked before any write, so an unticked box changes nothing.
	const termsPending = !(await hasAcceptedCurrentDocuments(userId));
	if (termsPending) {
		const shown = new Map(input.acceptedDocuments.map((d) => [d.id, d.version]));
		if (shown.size === 0) {
			throw new FieldRefusal(
				{ acceptTerms: [requiredMessage(ACCEPTED_DOCUMENTS.map(asAcceptanceDocument))] },
				sentence("acceptTermsToContinue"),
			);
		}
		if (ACCEPTED_DOCUMENTS.some((d) => shown.get(d.id) !== d.version)) {
			throw new FieldRefusal({ acceptTerms: [TERMS_CHANGED] }, TERMS_CHANGED);
		}
	}

	const payer = input.plan === "pro" ? checkedPayer(input.payer) : null;

	const identity = await configureOnboardingOrg({ name: input.name, slug: input.slug });
	if (!identity.ok) {
		const field = identity.error === NAME_REFUSAL ? "name" : "slug";
		throw new FieldRefusal({ [field]: [identity.error] }, identity.error);
	}

	if (termsPending) {
		await acceptLegalDocuments({
			documentIds: ACCEPTED_DOCUMENTS.map((d) => d.id),
			// The locale the box was shown in: the request's interface language, narrowed by the copy
			// module to one every accepted document is published in ("bg-BG" or "en").
			locale: acceptanceLocale(ACCEPTED_DOCUMENTS.map(asAcceptanceDocument), await getLocale()),
			clientTimestamp: input.clientTimestamp,
		});
	}

	await setActiveOrganization(org.id);

	if (payer) {
		await declarePayerOrRefuse(payer, org.id);
		await startTrialOrRefuse(org.id);
	}

	await completeOnboarding(userId);
	return { slug: identity.slug };
}

/**
 * The payer facts a Pro trial needs, checked before anything is written: present, a two-letter
 * country, and an attestation exactly when the payer is an organization. Each refusal names the
 * form field it is about.
 */
function checkedPayer(payer: z.output<typeof finishOnboardingInput>["payer"]): {
	capacity: "consumer" | "organization";
	billingCountry: string;
	authorityAttestation: string | null;
	vatIdStatus: "given" | "not_given" | null;
	vatId: string | null;
	billingState: string | null;
} {
	if (!payer) {
		throw new FieldRefusal(
			{ billingCountry: [sentence("selectBillingCountry")] },
			sentence("selectBillingCountry"),
		);
	}
	const role = payer.authorityAttestation ?? "";
	if (payer.capacity === "organization" && role.length < 2) {
		throw new FieldRefusal(
			{ role: [sentence("roleRequiredDetail")] },
			sentence("roleRequired"),
		);
	}
	const country = payer.billingCountry.toUpperCase();
	const business = payer.capacity === "organization";
	const vatIdStatus = business ? (payer.vatIdStatus ?? null) : null;
	const vatId = vatIdStatus === "given" ? (payer.vatId?.trim() ?? "") : "";
	if (vatIdStatus === "given" && vatId.length === 0) {
		throw new FieldRefusal(
			{ vatId: [sentence("enterVatNumber")] },
			sentence("enterVatNumber"),
		);
	}
	const state = country === "US" ? (payer.billingState?.trim().toUpperCase() ?? "") : "";
	if (country === "US" && !isUsStateCode(state)) {
		throw new FieldRefusal(
			{ billingState: [sentence("selectUsState")] },
			sentence("selectUsState"),
		);
	}
	return {
		capacity: payer.capacity,
		billingCountry: country,
		authorityAttestation: business ? role : null,
		vatIdStatus,
		vatId: vatId.length > 0 ? vatId : null,
		billingState: state.length > 0 ? state : null,
	};
}

/**
 * Records the payer facts on `orgId`, turning a declaration the writer refuses (a malformed VAT
 * number, one VIES does not list) into a refusal under the VAT-number field. `declarePayer` refuses
 * with a plain `Error` whose sentence is written for the customer; anything that is not a refusal —
 * an authorization failure, a database error — is rethrown.
 */
async function declarePayerOrRefuse(
	payer: ReturnType<typeof checkedPayer>,
	orgId: string,
): Promise<void> {
	try {
		await declarePayer(payer, { orgId });
	} catch (err) {
		unstable_rethrow(err);
		if (payer.vatIdStatus === "given" && err instanceof Error && /VAT number/.test(err.message)) {
			throw new FieldRefusal({ vatId: [err.message] }, err.message);
		}
		throw err;
	}
}

/**
 * Starts the card-less trial on `orgId`, turning a refusal into one the form can show. The purchase
 * gate's refusal is shown in its own words (it names what to do); anything else is logged with a
 * reference and shown as one sentence that says the org is saved.
 */
async function startTrialOrRefuse(orgId: string): Promise<void> {
	let refused: TrialPriceChanged | null;
	try {
		// Server-started: onboarding's plan card shows the trial length, not a price (lib/billing/sale-prices.ts).
		refused = await startProTrial({ orgId, priceQuote: SERVER_STARTED_SALE });
	} catch (err) {
		unstable_rethrow(err);
		if (err instanceof PaidConversionNotAllowedError) {
			throw new ActionRefusal("conflict", err.message);
		}
		const ref = crypto.randomUUID().slice(0, 8);
		log.error(`[onboarding] trial did not start ref=${ref}`, { ref, err });
		// Said when a trial could not start for a reason that is not the purchase gate's. It carries a
		// value (the reference), so it is rendered in the request's language here, not at the boundary.
		throw new ActionRefusal("conflict", await sentenceForRequest("trialFailedWithReference", { ref }));
	}
	// Not bound to a shown price, so only a sale that cannot be made now refuses here, in its own words.
	if (refused) throw new ActionRefusal("conflict", refused.error);
}

/** A sealed document as the copy module's `AcceptanceDocument` shape, for its required message. */
function asAcceptanceDocument(doc: (typeof ACCEPTED_DOCUMENTS)[number]) {
	return { id: doc.id, title: doc.title, version: doc.version, path: doc.path, firstAcceptance: true };
}

/**
 * Marks the current user's post-signup setup (/onboarding) as finished so the
 * post-login gate stops routing them back into it. Called from the wizard's
 * final step (and when they skip ahead to the console).
 */
export async function markOnboardingComplete(): Promise<void> {
	const userId = await getOwner();
	if (!userId) throw new Error("Not authenticated");
	await completeOnboarding(userId);
}

/**
 * Real-data progress for the setup guide (the topbar pill and its panel) and the Clusters page's
 * empty state, which read this one answer so they cannot disagree about the next step. Every field
 * is a server fact (lib/onboarding/first-run.ts); nothing here is click-tracked.
 */
export interface GettingStartedState {
	/** A verified cloud account exists in the org. */
	hasCloud: boolean;
	/** Where the cloud connection stands; `verifying` while a check runs on an unverified account. */
	cloud: CloudStep;
	/** The verified account, else the one being checked; null with `cloud: "none"`. */
	cloudAccount: CloudAccountFact | null;
	/** The clouds this deployment offers (lib/cloud-providers/availability.ts), in catalog order. */
	offeredClouds: CloudProvider[];
	hasProject: boolean;
	/** A PLAN job succeeded in the org. */
	hasPreviewed: boolean;
	/** A project has been provisioned at least once (a DEPLOY job succeeded). */
	hasProvisioned: boolean;
	/** The project the next steps point at (among those the viewer may see); null when none. */
	focus: ProjectFirstRun | null;
	/** The org's GitHub App: an active installation, or one waiting for an owner's approval. */
	git: "none" | "pending" | "active";
	/** An agent or the CLI works in the org (see lib/onboarding/first-run.ts for what this sees). */
	terminal: boolean;
	/** Inviting teammates is a paid (Pro+) entitlement. */
	canInvite: boolean;
	/** Active members in the org (>1 means a teammate has joined). */
	memberCount: number;
	/** Invitations sent and not yet answered (one, or more: the read stops at two). */
	pendingInvites: number;
	/**
	 * The address of the newest of them, so the step can say which invitation it waits on. Only for a
	 * viewer who may invite; null otherwise, and null when there is none.
	 */
	pendingInviteEmail: string | null;
	/** What the viewer may do about the steps; a step they cannot act on says so (setup guide Δ1). */
	viewer: ViewerSetupAccess;
}

/**
 * Derives the setup guide's progress from the active org's real state — connected clouds,
 * projects, previews and deploys, git, agents, members — so steps tick off as the user actually does
 * them (Stripe-style), rather than tracking a wizard. One read, prefetched by the `[org]` layout and
 * refreshed by the jobs, projects, connectors and members topics (lib/query/topics.ts).
 */
export async function getGettingStartedState(): Promise<GettingStartedState> {
	const actor = await currentActor();
	const viewable = await cliViewableProjectIds(actor);
	const db = getServiceDb();
	const [facts, viewer] = await Promise.all([
		readOrgSetupFacts(db, actor.orgId, viewable),
		readViewerSetupAccess(db, actor),
	]);
	return {
		hasCloud: facts.cloud === "verified",
		cloud: facts.cloud,
		cloudAccount: facts.cloudAccount,
		offeredClouds: [...offeredClouds()],
		hasProject: facts.hasProject,
		hasPreviewed: facts.hasPreviewed,
		hasProvisioned: facts.hasProvisioned,
		focus: facts.focus,
		git: facts.git,
		terminal: facts.terminal,
		canInvite: getEntitlements(actor).organizations,
		memberCount: facts.memberCount,
		pendingInvites: facts.pendingInvites,
		pendingInviteEmail: viewer.may.invite ? facts.newestPendingInviteEmail : null,
		viewer,
	};
}
