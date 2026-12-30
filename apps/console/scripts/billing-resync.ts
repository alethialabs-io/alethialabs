// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The operator's re-sync of one Stripe subscription onto its org's billing row.
//
// A webhook event the sync did not apply is still answered 200 and recorded as done, so Stripe never
// redelivers it, and tagging a Price emits no subscription event. The case this exists for: a subscription
// live on a Price the console could not place (`unplaced`, lib/billing/sync.ts) leaves the row as it was,
// which after a failed renewal that was then paid is `community`. Once the Price is tagged
// (`stripe:setup --apply`, or `metadata.alethia_line` by hand) or the subscription carries `metadata.plan`,
// this applies it now instead of at the subscription's next event.
//
// Usage:
//   pnpm -C apps/console billing:resync <subscription_id> --reason "<why>" --operator <your user id>
//
// It refuses with no reason or no operator. It reads the subscription from Stripe (the live state, never
// an event) and runs the same sync the webhook runs, with no event time. Without an event time the guarded
// write may only hold or raise the row's lifecycle rank for the subscription the row names (#5547), so a
// re-sync can never undo a newer state, and the guard still refuses a subscription the row does not name
// while another live one holds it. Running it twice writes the same row: it is idempotent.
//
// The audit event is `billing.subscription.resynced`, one structured log line with that stable name (the
// console has no billing audit table; see scripts/pending-org-setups.ts), written for every run that
// reached the sync, with the outcome.
//
// Reads ALETHIA_DATABASE_URL (the SERVICE connection) and STRIPE_SECRET_KEY, the same environment the
// console runs with. Exit codes: 0 — applied; 1 — refused, not applied, still unplaced, or it could not run.

import { fileURLToPath } from "node:url";
import type Stripe from "stripe";
import type { SyncOutcome } from "@/lib/billing/sync";
import { resolveServerOnlyOutsideNext } from "./lib/server-only";

/** What the command needs: a live read of the subscription and the sync. */
export interface ResyncDeps {
	retrieve(subscriptionId: string): Promise<Stripe.Subscription>;
	sync(sub: Stripe.Subscription): Promise<SyncOutcome>;
}

/** What a run did. */
export type ResyncResult =
	| { kind: "refused"; reason: string }
	| { kind: "synced"; outcome: SyncOutcome };

/**
 * `billing:resync`: reads `subscriptionId` from Stripe and applies it to its org's billing row through
 * `syncSubscriptionToBilling`, under the rules in the header. `print` receives every line meant for the
 * operator.
 */
export async function resync(
	input: { subscriptionId: string; reason: string | undefined; operator: string | undefined },
	deps: ResyncDeps,
	print: (line: string) => void,
): Promise<ResyncResult> {
	const reason = input.reason?.trim() ?? "";
	const operator = input.operator?.trim() ?? "";
	if (!reason) return refuse(print, '--reason is required: say why the subscription is re-synced.');
	if (!operator) return refuse(print, "--operator is required: your user id, recorded in the audit event.");

	let sub: Stripe.Subscription;
	try {
		sub = await deps.retrieve(input.subscriptionId);
	} catch (err) {
		const missing = typeof err === "object" && err !== null && "code" in err && err.code === "resource_missing";
		return refuse(
			print,
			missing
				? `${input.subscriptionId} was not found in this Stripe account (check the key).`
				: `${input.subscriptionId} could not be read from Stripe: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const orgId = sub.metadata?.organization_id ?? null;
	const prices = sub.items.data.map((i) => `${i.price.id}${i.price.metadata?.alethia_line ? ` (${i.price.metadata.alethia_line})` : ""}`);
	print(`${sub.id}: ${sub.status}, org ${orgId ?? "(none)"}, prices ${prices.join(", ") || "(none)"}`);

	const outcome = await deps.sync(sub);
	console.info(
		JSON.stringify({
			event: "billing.subscription.resynced",
			subscription_id: sub.id,
			org_id: orgId,
			status: sub.status,
			outcome,
			operator,
			reason,
		}),
	);
	if (outcome === "applied") print(`Applied ${sub.id} to the billing row of ${orgId}.`);
	else if (outcome === "unplaced") {
		print(`Not applied: ${sub.id} is still on a price the console cannot place. Tag the price first.`);
	} else {
		print(
			`Not applied: the billing row of ${orgId ?? "(no org)"} names another live subscription, holds a later state, or the subscription names no org.`,
		);
	}
	return { kind: "synced", outcome };
}

/** Prints a refusal and returns it. */
function refuse(print: (line: string) => void, reason: string): ResyncResult {
	print(`Refused: ${reason}`);
	return { kind: "refused", reason };
}

/** Returns the value of `--name <v>` / `--name=<v>` from `argv`, or undefined. */
function arg(argv: readonly string[], name: string): string | undefined {
	const hit = argv.find((a) => a.startsWith(`--${name}=`));
	if (hit) return hit.slice(`--${name}=`.length);
	const idx = argv.indexOf(`--${name}`);
	return idx !== -1 ? argv[idx + 1] : undefined;
}

/**
 * The live dependencies. The sync imports `server-only`, which resolves only inside Next, so the resolver
 * of scripts/lib/server-only.ts is registered before it is imported.
 */
async function liveDeps(): Promise<ResyncDeps> {
	resolveServerOnlyOutsideNext("billing:resync");
	const [{ getStripe }, { syncSubscriptionToBilling }] = await Promise.all([
		import("@/lib/billing/stripe"),
		import("@/lib/billing/sync"),
	]);
	return {
		retrieve: (id) => getStripe().subscriptions.retrieve(id),
		sync: (sub) => syncSubscriptionToBilling(sub),
	};
}

/** CLI entry: runs the command and returns the exit code. */
export async function main(argv: readonly string[], deps?: ResyncDeps): Promise<number> {
	const [subscriptionId] = argv;
	if (!subscriptionId || subscriptionId.startsWith("--")) {
		console.error('Usage: billing:resync <subscription_id> --reason "<why>" --operator <user id>');
		return 1;
	}
	try {
		const result = await resync(
			{ subscriptionId, reason: arg(argv, "reason"), operator: arg(argv, "operator") },
			deps ?? (await liveDeps()),
			(line) => console.log(line),
		);
		return result.kind === "synced" && result.outcome === "applied" ? 0 : 1;
	} catch (err) {
		console.error("billing:resync failed:", err);
		return 1;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	// Exits explicitly: the database pool would otherwise keep the process alive.
	void main(process.argv.slice(2)).then((code) => process.exit(code));
}
