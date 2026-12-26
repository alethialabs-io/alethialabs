// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A paid-but-unfinished team setup, kept across a closed create-a-team sheet (#5445).
//
// The create-a-team sheet charges FIRST and then runs four steps against the charge: save the billing
// details on the Stripe customer, create the organization, link the subscription to it, and record the
// payer declaration on it. The sheet used to hold the only references that tie the charge to the team
// it was for — the Stripe subscription and customer ids — in React state, and closing the sheet
// `reset()` that state. A customer who had just paid was left with a live subscription and no
// organization, and reopening the sheet started a NEW purchase.
//
// So the record below is written the moment the charge is confirmed — before any of the four steps
// runs — and rewritten as each step completes (`customerDetailsSaved`, `createdOrgId`, `linked`). It
// is removed only once the LAST step, the payer declaration, has succeeded.
//
// THE RECORD IS A HINT; THE SERVER IS THE AUTHORITY. The server keeps its own record of the setup
// (`pending_org_setups`, lib/billing/pending-org-setup.ts), written when the subscription is minted —
// before the charge — and stamped as each step lands. Every run starts by asking the server where the
// setup stands (`resolveNewOrgSetup`): which organization this user already created for the
// subscription, and whether the subscription is linked to it. The browser cannot know that by itself
// — a create whose response was lost (a reload, a dropped connection) leaves an organization on the
// server and `createdOrgId: null` here, and trusting the record created a second one. The server finds
// that organization by its record, or by a marker its own create hook stamps in the same insert as the
// organization row — never by the owner member row, which better-auth inserts in a SEPARATE statement
// that can fail; an organization left with no member is repaired with the payer as owner rather than
// made again. Every step is idempotent against that answer: an org found is reused, a second create for
// the same charge is refused by the server, a link already written is completed rather than refused,
// and the declaration is an upsert.
//
// The slug and the billing details typed at checkout are sent to the server record BEFORE the card is
// confirmed (the checkout form's `beforeConfirm`), and again at the start of each run, so a setup
// finished from ANY tab — `findUnfinishedNewOrgSetup` reads the record by user, no browser copy and no
// search index involved — still creates at the chosen URL, sends the tax id and honours "use as the
// team's address". The typed authority attestation is the one thing it does not
// keep: a recovered setup asks the payer to declare again, through the same gate as a purchase.

// The steps themselves run here, outside the sheet's React state, for the same reason: a close while
// they are in flight must not orphan them. `finishPaidSetup` keeps one run per subscription, so a
// reopened sheet attaches to a run still in flight instead of starting a second one beside it. A run
// that ends while no sheet is watching it says so in a toast: success, or that the payment is safe
// and Create a team finishes it.
//
// sessionStorage, not localStorage: the record carries the billing address the customer typed, and it
// should not outlive the tab. Storage that throws (a private window, blocked site data) falls back to
// a module-level copy, which survives the sheet closing and unmounting but not a page reload; the
// close confirmation says which of the two this tab has.

import { QueryObserver, type QueryClient, type QueryKey, skipToken } from "@tanstack/react-query";
import { notify } from "@repo/ui/notify";
import { z } from "zod";
import {
	attachTaxIdToCustomer,
	findUnfinishedNewOrgSetup,
	linkSubscriptionToNewOrg,
	resolveNewOrgSetup,
	saveNewOrgSetupDetails,
	setCustomerBillingAddress,
} from "@/app/server/actions/billing";
import { declarePayer } from "@/app/server/actions/legal";
import { updateOrgPrimaryAddress } from "@/app/server/actions/org-settings";
import { setActiveOrganization } from "@/app/server/actions/workspace";
import {
	billingAddressFrom,
	type CollectedBilling,
} from "@/components/billing/billing-checkout-form";
import type { PayerDeclaration } from "@/components/billing/payer-declaration-form";
// The kubeconfig download's wait is the generic "a topic invalidated this entry" wait (it names no
// mint in its logic); this module waits on the `billing` topic with it.
import { createMintWait as createTopicWait } from "@/components/clusters/kubeconfig-download/mint-wait";
import { authClient } from "@/lib/auth/client";
import {
	NEW_ORG_SETUP_IN_PROGRESS_CODE,
	NEW_ORG_SETUP_ORG_EXISTS_CODE,
	NEW_ORG_SUBSCRIPTION_KEY,
	type NewOrgSetupState,
} from "@/lib/billing/new-org-setup";
import {
	actionNeededNextStep,
	NEW_ORG_PLAN_COPY,
	type NewOrgPlanReport,
	type NewOrgPlanState,
	SETTLING_PLAN_STATES,
} from "@/lib/billing/new-org-plan-state";
import { TAX_ID_TYPES, type TaxIdType } from "@/lib/billing/tax-ids";
import type { OpenPaymentHoldState } from "@/lib/db/schema/payment-holds";
import { getQueryClient } from "@/lib/query/client";
import { NEW_ORG_PLAN_WAIT_KEY } from "@/lib/query/topics";
import { tenantSegment } from "@/lib/rpc/client";
import {
	ORG_SLUG_RESERVED_CODE,
	ORG_SLUG_RESERVED_MESSAGE,
} from "@/lib/routing";
import { PAYER_CAPACITIES, type PayerCapacity } from "@repo/legal/commerce";
import { SUPPORTED_CURRENCIES, type SupportedCurrency } from "@repo/plan-catalog";

/** The sentence for a slug that is in use — the same one `configureOnboardingOrg` returns. */
export const SLUG_TAKEN = "That slug is taken — try another.";

/** What a run that failed says when no sheet is open to show it: the payment is safe, and where to finish. */
export const UNATTENDED_FAILURE =
	"Your payment went through, but we couldn't finish setting up your organization. Open Create an organization to finish.";

/** What a slug refused after payment says when no sheet is open to show it. */
export const UNATTENDED_SLUG_REFUSAL =
	"Your payment went through, but your organization couldn't be created at the URL you chose. Open Create an organization to choose another.";

/**
 * Every sentence a run of the post-payment steps says to the customer. The sheet that starts a run
 * passes its own, in the interface language (`plans.paidSetup`); a run started with none says
 * {@link PAID_SETUP_COPY_EN}. A sentence a run stores on the record (a slug refusal, a stop) is kept in
 * the language it was said in.
 */
export interface PaidSetupCopy {
	/** {@link SLUG_TAKEN}. */
	slugTaken: string;
	/** The reserved-slug refusal (`ORG_SLUG_RESERVED_MESSAGE`). */
	slugReserved: string;
	/** {@link UNATTENDED_FAILURE}. */
	unattendedFailure: string;
	/** {@link UNATTENDED_SLUG_REFUSAL}. */
	unattendedSlugRefusal: string;
	/** The subscription is not this account's. */
	notThisAccount: string;
	/** The server holds an organization for the charge that this account is not in. */
	orgExistsNotMember: string;
	/** A step failed and a retry can finish it. */
	retryableFailure: string;
	/** The tax id could not be attached to the customer. */
	taxIdNotSaved: string;
	/** The billing address could not be made the organization's address. */
	addressNotSaved: string;
	/** The server refused to keep some setup details for another tab: the fields, and its reason. */
	detailsNotKept: (fields: string, reason: string) => string;
	/** The reason used when the server gave none. */
	refusedReason: string;
	/** The words for each setup field the server can refuse, as the customer knows it from the form. */
	fieldLabels: {
		slug: string;
		taxId: string;
		postalCode: string;
		cardholderName: string;
		billingAddress: string;
	};
}

/** The English sentences, for a run started without a sheet's copy (and for the tests that read them). */
export const PAID_SETUP_COPY_EN: PaidSetupCopy = {
	slugTaken: SLUG_TAKEN,
	slugReserved: ORG_SLUG_RESERVED_MESSAGE,
	unattendedFailure: UNATTENDED_FAILURE,
	unattendedSlugRefusal: UNATTENDED_SLUG_REFUSAL,
	notThisAccount:
		"Your payment went through, but it isn't tied to this account. Contact support with the time of the payment.",
	orgExistsNotMember:
		"Your payment went through and an organization was already created for it, but this account isn't in it. Contact support with the time of the payment.",
	retryableFailure:
		"Your payment went through, but we couldn't finish setting up the organization. Retry to complete setup.",
	taxIdNotSaved: "Couldn't save the tax id — add it later in billing.",
	addressNotSaved: "Couldn't save the billing address as the organization's address — set it in settings.",
	detailsNotKept: (fields, reason) =>
		`We couldn't keep ${fields} for finishing this setup from another tab (${reason}). This tab still has it.`,
	refusedReason: "refused",
	fieldLabels: {
		slug: "the organization URL",
		taxId: "the tax ID",
		postalCode: "the postal code",
		cardholderName: "the cardholder name",
		billingAddress: "the billing address",
	},
};

/** Everything needed to finish a paid setup without a second charge, and how far it has got. */
export interface PendingPaidSetup {
	subscriptionId: string;
	customerId: string;
	/** The team name and the slug to create it at — restored into the sheet's form. */
	name: string;
	slug: string;
	currency: SupportedCurrency;
	/** The payer facts, including the authority attestation `declarePayer` records last. */
	declaration: PayerDeclaration;
	/**
	 * The billing details typed at checkout, or null for a setup recovered from the server with no
	 * browser record — Stripe then has the address from the payment method, and nothing is re-sent.
	 */
	billing: CollectedBilling | null;
	/** The billing address (and tax id) were sent to the Stripe customer. */
	customerDetailsSaved: boolean;
	/** The org this setup created, as last seen. A hint: every run asks the server first. */
	createdOrgId: string | null;
	createdSlug: string;
	/** The link step returned successfully for `createdOrgId`. A hint, re-checked against the server. */
	linked: boolean;
	/**
	 * The sentence the create refused the slug with after payment, or null. The sheet then asks for a
	 * new slug and shows this under the field — kept here so a resumed sheet can still say why.
	 */
	slugRefusal: string | null;
	/**
	 * The sentence a run stopped with when the setup needs support and no retry can finish it (the
	 * subscription is not this account's, or its team is one this account is not in), or null/absent.
	 * A sheet that resumes this record runs the steps again, which ask the server first, instead of
	 * offering "Retry to complete setup" (ADR 0002 §5.6 rule 4 keeps that for a thrown error), and
	 * instead of replaying a sentence that support may since have made false.
	 */
	stopped?: string | null;
}

const billingSchema = z.object({
	name: z.string(),
	line1: z.string(),
	line2: z.string().optional(),
	city: z.string(),
	state: z.string().optional(),
	postalCode: z.string(),
	country: z.string(),
	taxType: z.custom<TaxIdType>(
		(v) => typeof v === "string" && TAX_ID_TYPES.some((t) => t.value === v),
	),
	taxValue: z.string(),
	useAsPrimary: z.boolean(),
});

const pendingSchema = z.object({
	subscriptionId: z.string().min(1),
	customerId: z.string().min(1),
	name: z.string(),
	slug: z.string(),
	currency: z.enum(SUPPORTED_CURRENCIES),
	declaration: z.object({
		capacity: z.custom<PayerCapacity>(
			(v) => typeof v === "string" && PAYER_CAPACITIES.some((c) => c === v),
		),
		billingCountry: z.string(),
		authorityAttestation: z.string().nullable(),
	}),
	billing: billingSchema.nullable(),
	customerDetailsSaved: z.boolean(),
	createdOrgId: z.string().nullable(),
	createdSlug: z.string(),
	linked: z.boolean(),
	slugRefusal: z.string().nullable(),
	stopped: z.string().nullable().optional(),
});

/** The two ids that identify the charge — all a record that no longer parses can still give the server. */
const idsSchema = z.object({
	subscriptionId: z.string().min(1),
	customerId: z.string().min(1),
});

/**
 * The copy for a tab whose storage threw on the LAST write: one record per user, held for the
 * page's lifetime. It exists only because a later write failed, so whenever it is present it is
 * newer than anything sessionStorage holds, and it is read first.
 */
const memoryFallback = new Map<string, PendingPaidSetup>();

/** The sessionStorage key for one user's pending setup — per user, so a second account in the tab never sees it. */
export function pendingPaidSetupKey(userId: string): string {
	return `alethia:create-team:paid-setup:${userId}`;
}

/** What this tab holds for a user: nothing, a record, or a record that no longer parses (with any ids it still carries). */
export type StoredPaidSetup =
	| { kind: "none" }
	| { kind: "ok"; record: PendingPaidSetup }
	| { kind: "unreadable"; ids: { subscriptionId: string; customerId: string } | null };

/** Reads what this tab holds for the user — the in-page copy first (it is the newer), then sessionStorage. */
export function readStoredPaidSetup(userId: string): StoredPaidSetup {
	if (!userId) return { kind: "none" };
	const inPage = memoryFallback.get(userId);
	if (inPage) return { kind: "ok", record: inPage };
	let raw: string | null;
	try {
		raw = window.sessionStorage.getItem(pendingPaidSetupKey(userId));
	} catch {
		return { kind: "none" };
	}
	if (!raw) return { kind: "none" };
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return { kind: "unreadable", ids: null };
	}
	const parsed = pendingSchema.safeParse(json);
	if (parsed.success) return { kind: "ok", record: parsed.data };
	const ids = idsSchema.safeParse(json);
	return { kind: "unreadable", ids: ids.success ? ids.data : null };
}

/** Reads the user's pending paid setup, or null when there is none or it does not parse. */
export function readPendingPaidSetup(userId: string): PendingPaidSetup | null {
	const stored = readStoredPaidSetup(userId);
	return stored.kind === "ok" ? stored.record : null;
}

/**
 * Writes the user's pending paid setup — to sessionStorage, or to the in-page copy when storage
 * throws. Returns false when there is no user to key it by, so a caller can refuse rather than carry
 * on as if it were kept.
 */
export function writePendingPaidSetup(userId: string, setup: PendingPaidSetup): boolean {
	if (!userId) return false;
	try {
		window.sessionStorage.setItem(pendingPaidSetupKey(userId), JSON.stringify(setup));
		memoryFallback.delete(userId);
	} catch {
		memoryFallback.set(userId, setup);
	}
	return true;
}

/** True when the user's record lives only in this page (storage threw), so a reload loses it. */
export function pendingPaidSetupInPageOnly(userId: string): boolean {
	return memoryFallback.has(userId);
}

/** Removes the user's pending paid setup — once the payer declaration, the last step, succeeded. */
function clearPendingPaidSetup(userId: string): void {
	memoryFallback.delete(userId);
	try {
		window.sessionStorage.removeItem(pendingPaidSetupKey(userId));
	} catch {
		// Storage unavailable — the in-page copy above was the only one.
	}
}

/**
 * What the server said about an unfinished paid setup: one to resume; one an open hold refuses, with the
 * hold's sentence (never resumable, ADR 0002 §5.6); none; or it could not be asked.
 */
export type RecoveredPaidSetup =
	| { kind: "found"; state: NewOrgSetupState }
	| { kind: "held"; notice: string }
	| { kind: "none" }
	| { kind: "unavailable" };

/**
 * Asks the server for a paid setup this user never finished, for a sheet opened with no usable
 * record. `ids` (from a record that no longer parses) is asked about directly; without them the server
 * reads the user's own setup records. A question that FAILED is reported as such, never as "none":
 * "none" lets the sheet offer a purchase, and the outage may be hiding one already paid.
 */
export async function recoverUnfinishedPaidSetup(
	ids: { subscriptionId: string; customerId: string } | null,
): Promise<RecoveredPaidSetup> {
	try {
		const state = ids ? await resolveNewOrgSetup(ids) : await findUnfinishedNewOrgSetup();
		if (!state || !state.paid || (state.linked && state.declared)) return { kind: "none" };
		// A setup a refusing hold names is not offered to finish: the run would stop on the same hold.
		// `closing` and `cancel_unproven` are resumed, as the run lets the link decide those.
		if (state.hold && REFUSING_HOLD_STATES.has(state.hold.state)) {
			return { kind: "held", notice: state.hold.notice };
		}
		return { kind: "found", state };
	} catch {
		return { kind: "unavailable" };
	}
}

/** How a run of the post-payment steps ended. Every non-`done` outcome carries the record to resume from. */
export type PaidSetupOutcome =
	| {
			kind: "done";
			orgId: string;
			slug: string;
			/** What the server says about the plan — the final view and the toast show this, never "active" by default (#5522). */
			planState: NewOrgPlanState;
			/** Stripe's hosted page to complete an `action_needed` payment; null otherwise. */
			paymentUrl: string | null;
			/** The charge's ids, so the sheet can re-read a settling state from the server. */
			subscriptionId: string;
			customerId: string;
	  }
	| { kind: "slug-refused"; message: string; record: PendingPaidSetup }
	| {
			kind: "failed";
			message: string;
			record: PendingPaidSetup;
			/** False when retrying cannot help (the subscription is not this account's); `message` says what to do. */
			retryable: boolean;
			/**
			 * True when the run removed this tab's record because the server refused the setup (a hold that
			 * names it, or the link's typed refusal): the server keeps the memory, and a retry would only be
			 * refused again. `record` is then what the run held, for the sheet to show, not to resume.
			 */
			recordCleared: boolean;
	  };

/** The run in flight for each subscription, so a reopened sheet attaches to it rather than racing it. */
const runs = new Map<string, Promise<PaidSetupOutcome>>();

/** How many open sheets are showing each subscription's setup — the ones that will render its outcome. */
const watchers = new Map<string, number>();

/** The run still in flight for this subscription, if any. */
export function paidSetupInFlight(subscriptionId: string): Promise<PaidSetupOutcome> | undefined {
	return runs.get(subscriptionId);
}

/**
 * Registers an open sheet as showing this subscription's setup, so a run that ends renders there
 * instead of in a toast. Returns the unregister function; calling it more than once is harmless.
 */
export function watchPaidSetup(subscriptionId: string): () => void {
	watchers.set(subscriptionId, (watchers.get(subscriptionId) ?? 0) + 1);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		const left = (watchers.get(subscriptionId) ?? 1) - 1;
		if (left > 0) watchers.set(subscriptionId, left);
		else watchers.delete(subscriptionId);
	};
}

/** What a run reports back to the sheet that started it. */
interface RunHooks {
	/** Called with the record after each step is persisted — the sheet mirrors it while it is open. */
	onProgress: (record: PendingPaidSetup) => void;
	/** Refreshes the workspace switcher once the org is fully set up. */
	fetchWorkspace: () => Promise<unknown>;
	/** What the run says, in the sheet's language; {@link PAID_SETUP_COPY_EN} when absent. */
	copy?: PaidSetupCopy;
}

/**
 * Runs the post-payment steps for `start`, resuming at the first one the SERVER says has not
 * completed. One run per subscription: a call while another is in flight waits for it, then
 * continues from the record that run left behind.
 *
 * When the run ends and no open sheet is watching it (`watchPaidSetup`), a non-`done` outcome is
 * toasted with what is true — the payment is safe, and Create a team finishes it — so a customer
 * who chose "Close for now" is never left with silence. `done` toasts on its own.
 */
export function finishPaidSetup(
	userId: string,
	start: PendingPaidSetup,
	hooks: RunHooks,
): Promise<PaidSetupOutcome> {
	const prior = runs.get(start.subscriptionId);
	const copy = hooks.copy ?? PAID_SETUP_COPY_EN;
	const run = (async (): Promise<PaidSetupOutcome> => {
		let record = start;
		if (prior) {
			const before = await prior;
			if (before.kind === "done") return before;
			// A refusal cleared the record; running again would write it back for a setup the server refused.
			if (before.kind === "failed" && before.recordCleared) return before;
			// The earlier run advanced the record; keep its progress and this call's slug.
			record = { ...before.record, slug: start.slug, name: start.name };
		}
		const outcome = await runSteps(userId, record, hooks);
		if (outcome.kind !== "done") {
			if (!watchers.get(start.subscriptionId)) {
				const message =
					outcome.kind === "slug-refused"
						? copy.unattendedSlugRefusal
						: outcome.retryable
							? copy.unattendedFailure
							: outcome.message;
				// A problem never times out, so this stays until the customer dismisses it (SPEC §2 row 7).
				notify.problem(message, { subject: `org-setup:${start.subscriptionId}` });
			} else if (outcome.kind === "failed" && outcome.retryable) {
				// A non-retryable outcome is shown by the watching sheet's stopped panel, once.
				notify.problem(outcome.message, { subject: `org-setup:${start.subscriptionId}` });
			}
		}
		return outcome;
	})();
	runs.set(start.subscriptionId, run);
	void run.finally(() => {
		if (runs.get(start.subscriptionId) === run) runs.delete(start.subscriptionId);
	});
	return run;
}

/** The words for a setup field the server refused, as the customer knows it from the form. */
function fieldLabel(field: string, copy: PaidSetupCopy): string {
	switch (field) {
		case "slug":
			return copy.fieldLabels.slug;
		case "taxValue":
		case "taxType":
			return copy.fieldLabels.taxId;
		case "postalCode":
			return copy.fieldLabels.postalCode;
		case "name":
			return copy.fieldLabels.cardholderName;
		default:
			return copy.fieldLabels.billingAddress;
	}
}

/** Thrown inside a run for a refusal whose sentence is the customer's to read. */
class SetupStopped extends Error {}

/**
 * A `SetupStopped` the server decided: a hold that names the setup, an ended subscription the resume
 * lookup reports (`ended`), or the link's typed refusal. The
 * run clears the browser record for it, because the server keeps the memory (the hold row, and the
 * setup record) and a retry would only be refused again.
 */
class SetupRefused extends SetupStopped {}

/**
 * The open hold states in which the link refuses (ADR 0002 §5.6, the sheet's rule 1), so the run stops
 * before it creates the org or calls the link. `closing` and `cancel_unproven` are not here: the link
 * advances those under the lease and links, defers or refuses them itself.
 */
const REFUSING_HOLD_STATES: ReadonlySet<OpenPaymentHoldState> = new Set([
	"payment_in_flight",
	"invoice_payable",
	"refund_due",
	"refund_pending",
	"needs_operator",
]);

/** The refusal sentence for a create that failed, or null when the failure is not about the slug. */
function slugRefusalOf(
	error: { code?: string; message?: string } | null,
	copy: PaidSetupCopy,
): string | null {
	// The server's reserved-slug hook (ee/) answers with its own code: say RESERVED, not taken.
	// Checked first because its sentence contains "slug", which the pattern below would read as a
	// collision.
	if (error?.code === ORG_SLUG_RESERVED_CODE) return copy.slugReserved;
	return /slug|unique|exist|taken/i.test(error?.message ?? "") ? copy.slugTaken : null;
}

/** The four post-payment steps, each persisted before the next one starts, each idempotent. */
async function runSteps(
	userId: string,
	start: PendingPaidSetup,
	hooks: RunHooks,
): Promise<PaidSetupOutcome> {
	const copy = hooks.copy ?? PAID_SETUP_COPY_EN;
	let record: PendingPaidSetup = { ...start, slugRefusal: null, stopped: null };
	/** Persists the record and reports it to the sheet. */
	const save = (next: PendingPaidSetup) => {
		record = next;
		writePendingPaidSetup(userId, next);
		hooks.onProgress(next);
	};
	save(record);
	const ids = { subscriptionId: record.subscriptionId, customerId: record.customerId };
	let finishedOrgId = "";
	// The plan state the SERVER reported (#5522): from the link, or — when the link already landed —
	// from the resume lookup. Null until the server has said; a run that somehow ends without an
	// answer says `unconfirmed`, never a state nobody read.
	let report: NewOrgPlanReport | null = null;
	try {
		// Where the setup stands, by the server's account, asked FIRST so that a hold this answer reports
		// stops the run before it sends anything to the server. The answer is a snapshot: a hold that opens
		// after it is not seen here, and the link decides that one itself (a refusal comes back with the
		// hold's clause, below), after the org was created. The record's `createdOrgId` and `linked` are what this browser last SAW; the
		// server's answer is what HAPPENED, including a create or a link whose response never arrived.
		const server = await resolveNewOrgSetup(ids);
		if (!server) {
			throw new SetupStopped(copy.notThisAccount);
		}
		// Stop where the link would refuse (ADR 0002 §5.6, rule 1): before the org is created, and on a
		// resume where it already exists. Nothing is sent to the server first. A refusing hold decides the
		// setup when it ends. For an ended X with no open hold (`ended`), the lookup ran the setup closer
		// before it answered, and `ended.clause` is the sentence the link would refuse that X with.
		if (server.hold && REFUSING_HOLD_STATES.has(server.hold.state)) {
			throw new SetupRefused(server.hold.notice);
		}
		if (server.ended) throw new SetupRefused(server.ended.clause);
		// An unpaid X beside another live plan on the team (C120): the link could only refuse it under a hold,
		// so the run stops here with the lookup's sentence, and offers no payment.
		if (server.besideLivePlan) throw new SetupRefused(server.besideLivePlan.clause);

		// The slug and the checkout details onto the SERVER's record, so a resume from another tab
		// restores them. The checkout already saved them before the charge; this run re-saves because the
		// slug can have changed since (a refusal after payment). A field the server refuses is SAID —
		// the steps below still run on this tab's copy, but a resume elsewhere would not have it. A
		// failed call is not: this tab's record still carries everything, and the pre-charge save holds
		// the server's copy.
		try {
			const saved = await saveNewOrgSetupDetails({
				subscriptionId: record.subscriptionId,
				slug: record.slug,
				billing: record.billing,
			});
			if (!saved.ok) {
				notify.problem(
					copy.detailsNotKept(
						saved.refused.map((r) => fieldLabel(r.field, copy)).join(", "),
						saved.refused[0]?.message ?? copy.refusedReason,
					),
					{ subject: `org-setup:${record.subscriptionId}:details` },
				);
			}
		} catch {
			// Kept in this tab's record, and in the server's copy saved before the charge.
		}
		if (!record.customerDetailsSaved) {
			if (record.billing) {
				try {
					await setCustomerBillingAddress({
						customerId: record.customerId,
						address: billingAddressFrom(record.billing),
					});
				} catch {
					// Non-fatal — Stripe still has the address from the payment method.
				}
				if (record.billing.taxValue.trim()) {
					try {
						await attachTaxIdToCustomer({
							customerId: record.customerId,
							type: record.billing.taxType,
							value: record.billing.taxValue,
						});
					} catch {
						notify.problem(copy.taxIdNotSaved, { subject: `org-setup:${record.subscriptionId}:tax-id` });
					}
				}
			}
			save({ ...record, customerDetailsSaved: true });
		}

		report = { planState: server.planState, paymentUrl: server.paymentUrl };
		let orgId = server.org?.id ?? null;
		if (server.org) {
			if (record.createdOrgId !== server.org.id) {
				save({ ...record, createdOrgId: server.org.id, createdSlug: server.org.slug });
			}
		} else if (record.createdOrgId) {
			// The browser remembers an org the server cannot find for this subscription (deleted
			// since). The server wins: create one.
			save({ ...record, createdOrgId: null, createdSlug: "", linked: false });
		}

		if (!orgId) {
			const { data: org, error } = await authClient.organization.create({
				name: record.name,
				slug: record.slug,
				// Written in the SAME insert as the org row: how the server finds this org again if
				// the response to this request is lost (lib/billing/new-org-setup.ts).
				metadata: { [NEW_ORG_SUBSCRIPTION_KEY]: record.subscriptionId },
			});
			if (org) {
				orgId = org.id;
				save({ ...record, createdOrgId: org.id, createdSlug: org.slug ?? record.slug });
			} else {
				// Refused — but possibly because an earlier create for THIS subscription already took
				// the slug (a response lost in a run still in flight elsewhere). Ask before refusing.
				const again = await resolveNewOrgSetup(ids);
				if (again?.org) {
					orgId = again.org.id;
					save({ ...record, createdOrgId: again.org.id, createdSlug: again.org.slug });
				} else if (error?.code === NEW_ORG_SETUP_IN_PROGRESS_CODE) {
					// Another create for this charge holds the claim right now (a second tab, or the
					// first attempt still in flight). A retry finds the team it makes.
					throw new Error(error.message ?? "This organization is already being set up.");
				} else if (error?.code === NEW_ORG_SETUP_ORG_EXISTS_CODE) {
					// The server holds an organization for this charge that this account is not in
					// (someone else joined it, or it was left to them). Creating another is refused,
					// by design; this is for support to untangle.
					throw new SetupStopped(copy.orgExistsNotMember);
				} else {
					const message = slugRefusalOf(error, copy);
					if (message === null) {
						throw new Error(error?.message ?? "Couldn't create the organization");
					}
					save({ ...record, slugRefusal: message });
					return { kind: "slug-refused", message, record };
				}
			}
			await setActiveOrganization(orgId);
		}

		const linkedOnServer = server.linked && server.org?.id === orgId;
		if (!record.linked || !linkedOnServer) {
			// Idempotent for this org: a link whose Stripe writes landed before a failure completes
			// the billing sync and the payer write instead of being refused.
			const link = await linkSubscriptionToNewOrg({
				orgId,
				subscriptionId: record.subscriptionId,
				customerId: record.customerId,
				payer: {
					capacity: record.declaration.capacity,
					billingCountry: record.declaration.billingCountry,
				},
			});
			// A typed refusal (#5714): the team already has another live plan, so this payment was
			// not linked. Final, not retryable — a retry would be refused again — and the clause
			// says what happened and who to contact.
			if (link.kind === "refused") throw new SetupRefused(link.clause);
			report = { planState: link.planState, paymentUrl: link.paymentUrl };
			save({ ...record, linked: true });
		}

		// Completes the record with the attestation, which `linkSubscriptionToNewOrg` does not
		// carry. NAMED org, never ambient: the sheet is open on a page inside the CURRENT org, so an
		// ambient declaration would land on the old one — the #4133 failure, which is silent here
		// because both writes would succeed. An upsert, so a repeat is harmless.
		await declarePayer(record.declaration, { orgId });
		clearPendingPaidSetup(userId);
		finishedOrgId = orgId;
	} catch (e) {
		if (e instanceof SetupRefused) {
			clearPendingPaidSetup(userId);
			return { kind: "failed", message: e.message, record, retryable: false, recordCleared: true };
		}
		if (e instanceof SetupStopped) {
			// Kept, with its sentence, so a reopened sheet says the same thing rather than offering a retry
			// that would stop here again.
			save({ ...record, stopped: e.message });
			return { kind: "failed", message: e.message, record, retryable: false, recordCleared: false };
		}
		return {
			kind: "failed",
			message: copy.retryableFailure,
			record,
			retryable: true,
			recordCleared: false,
		};
	}

	// Setup is complete; what follows is best-effort and never re-opens the record.
	await hooks.fetchWorkspace().catch(() => {});
	if (record.billing?.useAsPrimary) {
		try {
			// The org just created — ambient here is the page's org.
			await updateOrgPrimaryAddress(billingAddressFrom(record.billing), finishedOrgId);
		} catch {
			notify.problem(copy.addressNotSaved, { subject: `org-setup:${record.subscriptionId}:address` });
		}
	}
	// Says what the server reported, not what a finished setup is assumed to mean (#5522): only an
	// active plan is announced as one. A state that asks something of the customer stays on screen,
	// because with the sheet closed the toast is the only place it is said.
	const planState = report?.planState ?? "unconfirmed";
	const paymentUrl = report?.paymentUrl ?? null;
	const planCopy = NEW_ORG_PLAN_COPY[planState];
	// A purchase confirmed is the result elsewhere (SPEC §2 row 3); a state that asks something of
	// the customer is a problem, which never times out.
	const subject = `org-setup:${record.subscriptionId}`;
	if (planState === "active" || SETTLING_PLAN_STATES.has(planState)) notify.done(planCopy.toast, { subject });
	else {
		const next = planState === "action_needed" ? ` ${actionNeededNextStep(paymentUrl)}` : "";
		notify.problem(`${planCopy.toast}${next}`, { subject });
	}
	return {
		kind: "done",
		orgId: finishedOrgId,
		slug: record.createdSlug,
		planState,
		paymentUrl,
		subscriptionId: record.subscriptionId,
		customerId: record.customerId,
	};
}

/**
 * How long a settling plan state is followed after the setup finished: past this the sheet stops
 * asking and the last true state stays on screen. Generous on purpose — a re-read is made only when
 * something says the answer may have moved, so a long bound costs nothing while nothing happens.
 */
const PLAN_STATE_FOLLOW_MS = 15 * 60_000;

/** The wait entry's key for one subscription: under the prefix the `billing` topic invalidates. */
function newOrgPlanWaitKey(subscriptionId: string): QueryKey {
	return [...NEW_ORG_PLAN_WAIT_KEY, subscriptionId];
}

/** What {@link followSettlingPlanState} needs beyond its arguments; tests pass their own. */
interface FollowOptions {
	/** The org's QueryClient — the one its change stream invalidates. Defaults to this address's. */
	queryClient?: QueryClient;
	/** How long to follow, in ms; {@link PLAN_STATE_FOLLOW_MS} unless given. */
	timeoutMs?: number;
}

/**
 * Follows a finished setup's plan state while it is settling (`processing`, `confirming` or
 * `unconfirmed`, #5522), so the view flips to `active` once Stripe settles the first invoice — by the
 * change stream, not a timer (lib/realtime/README.md, rules 1 and 3; #7004).
 *
 * The plan state is read through `resolveNewOrgSetup`, a server action that reads Stripe, so it cannot
 * be a query. The wait is a Query entry with NO fetcher under {@link newOrgPlanWaitKey}, a key the
 * `billing` topic invalidates (lib/query/topics.ts). The Stripe webhook announces every event of a
 * create-a-team subscription to its payer's streams, whatever org they are open for
 * (lib/realtime/setup-hint.ts), and each announcement invalidates the entry here: the setup is read
 * again. While the stream is down the one sanctioned fallback poll invalidates the same entry. A tab
 * shown again after being hidden reads once more too, since it may have missed a hint.
 *
 * One read is made at once — the run's own answer may already be stale — and the entry is re-armed
 * before every read, so a hint that lands during a read is answered by one more read, never lost.
 *
 * `onReport` is called with every answer that differs from the last. The follow stops as soon as an
 * answer is no longer settling, or reports an open hold on the setup (ADR 0002 §5.6: a hold is not a
 * settling state, and only its end changes the answer), or after `timeoutMs`. A failed read is skipped:
 * the next hint asks again, and the screen keeps the last true state. Returns the stop function.
 *
 * The bound is a TIMER that ends the follow, not a `Date.now() < deadline` test (#8348). A timer can
 * fire with the wall clock still a hair short of the deadline it was sized from (Node schedules against
 * the event loop's cached time, and a wall clock can step back), and the comparison then made one more
 * read that no hint asked for. Only the bound timer ends the loop now. A read already in flight when
 * the bound passes still reports its answer; stopping by the sheet drops it.
 */
export function followSettlingPlanState(
	ids: { subscriptionId: string; customerId: string },
	initial: NewOrgPlanState,
	onReport: (report: NewOrgPlanReport) => void,
	opts: FollowOptions = {},
): () => void {
	if (!SETTLING_PLAN_STATES.has(initial)) return () => {};
	const queryClient = opts.queryClient ?? getQueryClient(tenantSegment(window.location.pathname));
	const key = newOrgPlanWaitKey(ids.subscriptionId);
	// Keeps the entry in the cache for as long as the follow runs (an entry nobody observes is
	// garbage-collected, and an invalidation then finds nothing). `skipToken`: it never fetches.
	const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: skipToken });
	const unobserve = observer.subscribe(() => {});
	const wait = createTopicWait(queryClient, key);
	// `stopped`: the sheet stopped the follow, so even an answer in flight is dropped. `ended`: no more
	// reads — aborted by the bound timer, and by a stop.
	const stopped = new AbortController();
	const ended = new AbortController();
	const bound = setTimeout(() => ended.abort(), opts.timeoutMs ?? PLAN_STATE_FOLLOW_MS);
	let last = initial;

	/** Reads the setup each time the entry is invalidated, until the state settles or the bound passes. */
	const follow = async (): Promise<void> => {
		while (!ended.signal.aborted) {
			wait.arm();
			try {
				const state = await resolveNewOrgSetup(ids);
				if (stopped.signal.aborted) return;
				if (state) {
					if (state.planState !== last) {
						last = state.planState;
						onReport({ planState: state.planState, paymentUrl: state.paymentUrl });
					}
					if (state.hold || !SETTLING_PLAN_STATES.has(state.planState)) return;
				}
			} catch {
				// Skipped: the next hint asks again, and the screen keeps the last true state.
			}
			// No deadline of its own: the wait ends on a hint, a tab shown again, or `ended`.
			await wait.changed(Number.POSITIVE_INFINITY, ended.signal);
		}
	};
	void follow().finally(() => {
		clearTimeout(bound);
		unobserve();
	});
	return () => {
		stopped.abort();
		ended.abort();
	};
}
