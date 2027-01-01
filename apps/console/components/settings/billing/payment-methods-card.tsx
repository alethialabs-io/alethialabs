"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Native, in-app payment-methods management (replaces the Stripe Customer Portal deep-link).
// Card data never touches our code — adding a card confirms a Stripe SetupIntent inside the
// embedded Payment Element (PCI SAQ-A). A card can be made default, promoted to / demoted
// from ordered dunning backups (and reordered), and removed — all via inline row actions.
//
// #6127: the cards are the `billing.paymentMethods` GET read, prefetched by the route, and every
// row action goes through the mutation contract (`useActionMutation`): the row is busy while its
// action is in flight (the double-submit guard), a refusal comes back as its own sentence, and a
// success invalidates the cards. A failed read is an error with a retry — it used to be set to
// `[]` and rendered as "No saved cards", which told a paying customer they had none.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@repo/format";
import { EmptyState } from "@repo/ui/empty";
import { dateLocaleFor } from "@/i18n/locales";
import {
	makeDefaultCard,
	recordCardSaved,
	removeCard as removeCardAction,
	saveBackupCards,
	startAddCard,
} from "@/app/server/actions/billing";
import { PaymentForm } from "@/components/billing/payment-form";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { RegionError } from "@repo/ui/region-error";
import { RegionRefusal, refusalOf, retryUnlessRefused } from "@/components/settings/billing/read-state";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { useAwaitingBrowserAnswer } from "@/lib/query/use-awaiting-browser-answer";
import { orpc } from "@/lib/rpc/client";
import type { PaymentMethodInfo } from "@/lib/rpc/procedures/billing";
import { StripeElementsProvider } from "@/components/billing/stripe-elements";
import {
	SettingsPanel,
	SettingsSection,
} from "@/components/settings/settings-ui";
import { Badge } from "@repo/ui/badge";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { Button } from "@repo/ui/button";
import { Notice } from "@repo/ui/notice";
import { notify } from "@repo/ui/notify";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Skeleton } from "@repo/ui/skeleton";

// `formatBrand` and `formatExpiry` deliberately stay local rather than moving to
// @repo/format: neither renders a QUANTITY. A card brand is a label to title-case, and a
// card expiry is the `MM/YYYY` convention printed on the card itself — not one of the
// package's date styles, which would turn "07/2027" into "July 2027".

/**
 * Title-case a Stripe card brand (e.g. "visa" → "Visa", "amex" → "Amex"); `fallback` (the
 * interface language's word for "Card") when the brand is unknown.
 */
function formatBrand(brand: string, fallback: string): string {
	if (!brand) return fallback;
	return brand.charAt(0).toUpperCase() + brand.slice(1);
}

/** Zero-padded `MM/YYYY` expiry label for a saved card. */
function formatExpiry(month: number, year: number): string {
	return `${String(month).padStart(2, "0")}/${year}`;
}

/** What a 3-D Secure redirect's return says, read from the URL Stripe sends the browser back to. */
type SetupReturn =
	| { kind: "none" }
	| { kind: "succeeded"; setupIntentId: string }
	| { kind: "processing" }
	| { kind: "failed"; clientSecret: string | null };

/**
 * Reads Stripe's return parameters (`setup_intent`, `setup_intent_client_secret`,
 * `redirect_status`) off a query string. `redirect_status` is `succeeded`, `processing` or
 * `failed`; an unknown value is read as a failure, because the one thing a person must not be told
 * is that a card was saved when it was not.
 */
export function readSetupReturn(search: string): SetupReturn {
	const params = new URLSearchParams(search);
	const setupIntentId = params.get("setup_intent");
	if (!setupIntentId) return { kind: "none" };
	const status = params.get("redirect_status");
	if (status === "succeeded") return { kind: "succeeded", setupIntentId };
	if (status === "processing") return { kind: "processing" };
	return { kind: "failed", clientSecret: params.get("setup_intent_client_secret") };
}

/** The ordered list of backup payment-method ids (ranked backups, in rank order). */
function backupIds(cards: PaymentMethodInfo[]): string[] {
	return cards.filter((c) => c.backupRank !== null).map((c) => c.id);
}

/** The short mark a card brand is drawn with in its tile (the mockup's VISA / MC). */
const BRAND_MARK: Record<string, string> = {
	visa: "VISA",
	mastercard: "MC",
	amex: "AMEX",
	discover: "DISC",
	diners: "DC",
	jcb: "JCB",
	unionpay: "UP",
};

/** The card's brand in a small outlined tile, so a list of cards scans by brand. */
function BrandTile({ brand }: { brand: string }) {
	const mark = BRAND_MARK[brand] ?? (brand ? brand.slice(0, 4).toUpperCase() : "CARD");
	return (
		<span
			aria-hidden
			className="flex h-7 w-10 shrink-0 items-center justify-center rounded-sm border border-border font-mono text-ui-3xs text-text-secondary"
		>
			{mark}
		</span>
	);
}

/**
 * A backup card's label (org-settings design 2026-12-31, billing Δ11): the rank only when there is
 * more than one backup — "Backup 1" implies a "Backup 2", so a single backup reads "Backup".
 * `rank` is zero-based, as `backupRank` is.
 */
export function backupLabelArgs(rank: number, backupCount: number): { key: "backup"; rank: number } | { key: "backupSingle" } {
	return backupCount > 1 ? { key: "backup", rank: rank + 1 } : { key: "backupSingle" };
}

/**
 * The Payment methods section: the saved cards, their row actions, and the add-card dialog.
 * `trialEndsAt` is the trial's end while the subscription is trialing: an org with no card then
 * reads "No card yet" and the date it needs one by (Δ5), instead of the plain empty line.
 */
export function PaymentMethodsCard({ trialEndsAt = null }: { trialEndsAt?: string | null } = {}) {
	const t = useTranslations("billingSettings.paymentMethods");
	const dateLocale = dateLocaleFor(useLocale());
	const queryClient = useQueryClient();
	const read = useQuery(orpc.billing.paymentMethods.queryOptions({ retry: retryUnlessRefused }));
	// A streamed read is shown only past hydration, and a streamed server error is asked once more
	// from the browser before it is shown (#7756).
	const awaiting = useAwaitingBrowserAnswer(read);
	const cards = awaiting ? null : (read.data ?? null);
	const [addOpen, setAddOpen] = useState(false);
	const [clientSecret, setClientSecret] = useState<string | null>(null);
	// Why the last attempt to save a card did not, said inside the add-card dialog (SPEC §2 row 6),
	// where the next card is entered. Cleared when the dialog closes.
	const [addProblem, setAddProblem] = useState<string | null>(null);
	const [confirmRemove, setConfirmRemove] = useState<PaymentMethodInfo | null>(
		null,
	);

	// Every card mutation changes what this list shows, and only this list.
	const invalidates = [orpc.billing.paymentMethods.key()];
	const addIntent = useActionMutation(startAddCard, {
		invalidates: [],
		outcome: { on: "screen" }, // the card form opens
		onSuccess: ({ clientSecret: cs }) => {
			setClientSecret(cs);
			setAddOpen(true);
		},
	});
	const setDefault = useActionMutation(makeDefaultCard, {
		invalidates,
		outcome: { on: "screen" },
	});
	const setBackups = useActionMutation(saveBackupCards, {
		invalidates,
		outcome: { on: "screen" },
	});
	const remove = useActionMutation(removeCardAction, {
		invalidates,
		outcome: { on: "screen" },
	});
	// While ANY card action is in flight, every row's actions are disabled: the backup order is one
	// list, so two reorders racing from two rows would each persist an order built from a stale one.
	const busy = setDefault.isPending || setBackups.isPending || remove.isPending;

	/**
	 * Open the add-card dialog. The SetupIntent is created on the first open and REUSED until a card
	 * is saved with it, so opening and closing the dialog does not leave a trail of unconfirmed
	 * SetupIntents in Stripe (#6733). Opening it records nothing; saving does.
	 */
	function openAddCard() {
		if (clientSecret) {
			setAddOpen(true);
			return;
		}
		if (addIntent.isPending) return;
		addIntent.mutate({});
	}

	// A card whose 3-D Secure step needed a FULL-PAGE redirect comes back here (the form's `return_url`
	// is this page) with Stripe's `setup_intent` / `redirect_status` params, and the inline success
	// path above never ran. This is the only place that save can be recorded: the webhook endpoint
	// is not subscribed to SetupIntent events (scripts/stripe-setup.ts WEBHOOK_EVENTS), and could
	// not name who saved the card. The server checks the SetupIntent with Stripe and records it at
	// most once, so a reload of this URL records nothing twice. The params are then removed.
	//
	// A return that did NOT succeed used to strip the params and say nothing, so a person whose bank
	// declined the challenge saw the page they left and no card (CON-L3, R6 F-09). It now says so and
	// reopens the add-card dialog with the reason inside it. The messages are
	// `billingSettings.paymentMethods.setupFailed` / `setupProcessing` / `saved`, in the interface language. The failed SetupIntent goes back to `requires_payment_method`, so
	// the same client secret takes another card: reusing it is what `openAddCard` does anyway (#6733).
	useEffect(() => {
		const outcome = readSetupReturn(window.location.search);
		if (outcome.kind === "none") return;
		const params = new URLSearchParams(window.location.search);
		for (const key of ["setup_intent", "setup_intent_client_secret", "redirect_status"]) {
			params.delete(key);
		}
		const query = params.toString();
		window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
		if (outcome.kind === "failed") {
			const retrySecret = outcome.clientSecret;
			// Without a secret there is no dialog to reopen, so the reason is a persistent problem.
			if (!retrySecret) notify.problem(t("setupFailed"), { subject: "card:setup" });
			// Deferred one microtask rather than set in the effect body (react-hooks/set-state-in-effect).
			// Not a timer: the params are already stripped, so StrictMode's second run of this effect
			// sees `none`, and a cleanup that cancelled a timer would lose the reopen altogether.
			if (retrySecret) {
				queueMicrotask(() => {
					setClientSecret(retrySecret);
					setAddProblem(t("setupFailed"));
					setAddOpen(true);
				});
			}
			return;
		}
		if (outcome.kind === "processing") {
			notify.done(t("setupProcessing"), { subject: "card:setup" });
			void queryClient.invalidateQueries({ queryKey: orpc.billing.paymentMethods.key() });
			return;
		}
		// Said, because the page was just reloaded by the bank's redirect: the person has lost the
		// context of the dialog they left, and a new row alone would not tell them it worked.
		notify.done(t("saved"), { subject: "card:setup" });
		void recordCardSaved({ setupIntentId: outcome.setupIntentId }).catch(() => undefined);
		void queryClient.invalidateQueries({ queryKey: orpc.billing.paymentMethods.key() });
	}, [queryClient, t]);

	/** Card saved in Stripe — record it, close the dialog and re-read the list. */
	function handleCardAdded(setupIntentId: string | null) {
		setAddOpen(false);
		setClientSecret(null);
		setAddProblem(null);
		// No toast: the dialog closes onto the list, and the new card is in it (SPEC §2 row 1).
		// The Activity record of the save. The card is saved whatever this answers, so a failure is
		// not shown as one: telling the user "something went wrong" would read as the card failing.
		if (setupIntentId) void recordCardSaved({ setupIntentId }).catch(() => undefined);
		void queryClient.invalidateQueries({ queryKey: orpc.billing.paymentMethods.key() });
	}

	/** Make a card the default (primary) payment method. */
	function makeDefault(card: PaymentMethodInfo) {
		setDefault.mutate({ pmId: card.id });
	}

	/** Persists a new backup order. */
	function persistBackups(pmIds: string[]) {
		setBackups.mutate({ pmIds });
	}

	/** Append a card to the end of the ordered backup list. */
	function makeBackup(card: PaymentMethodInfo) {
		if (!cards) return;
		persistBackups([...backupIds(cards).filter((id) => id !== card.id), card.id]);
	}

	/** Drop a card from the ordered backup list. */
	function removeBackup(card: PaymentMethodInfo) {
		if (!cards) return;
		persistBackups(backupIds(cards).filter((id) => id !== card.id));
	}

	/** Swap a backup card with its neighbour (dir −1 = up, +1 = down) and persist. */
	function moveBackup(card: PaymentMethodInfo, dir: -1 | 1) {
		if (!cards) return;
		const ids = backupIds(cards);
		const i = ids.indexOf(card.id);
		const j = i + dir;
		if (i < 0 || j < 0 || j >= ids.length) return;
		[ids[i], ids[j]] = [ids[j], ids[i]];
		persistBackups(ids);
	}

	const backupCount = cards ? backupIds(cards).length : 0;

	return (
		<>
			<SettingsSection
				title={t("title")}
				action={
					<Button size="sm" onClick={openAddCard} disabled={cards === null} pending={addIntent.isPending}>
						<Plus size={14} />
						{addIntent.isPending ? t("loading") : t("add")}
					</Button>
				}
			>
				<SettingsPanel>
					{cards === null && read.isError && !awaiting ? (
						refusalOf(read.error) ? (
							<RegionRefusal
								className="border-0"
								refusal={refusalOf(read.error) ?? "forbidden"}
							/>
						) : (
							<RegionError
								title={t("loadFailedTitle")}
								description={t("loadFailedDescription")}
								onRetry={() => void read.refetch()}
							/>
						)
					) : cards === null ? (
						<div className="space-y-3 p-5">
							<Skeleton className="h-10 w-full" />
							<Skeleton className="h-10 w-full" />
						</div>
					) : cards.length === 0 && trialEndsAt !== null ? (
						<EmptyState
							icon={<CreditCard />}
							title={t("trialEmptyTitle")}
							// In UTC, the zone the trial's end is kept in: the same day on the server and in
							// every browser, with no hydration placeholder.
							description={t("trialEmptyBody", { date: formatDate(trialEndsAt, "date", "UTC", dateLocale) })}
							// No second Add button: the section's own "Add payment method" is the one way in,
							// so the page never carries two controls with one name.
						/>
					) : cards.length === 0 ? (
						<p className="px-[22px] py-6 text-ui-sm text-text-tertiary">
							{t("empty")}
						</p>
					) : (
						cards.map((card) => {
							const rank = card.backupRank;
							const isBackup = rank !== null;
							const backupLabel = rank === null ? null : backupLabelArgs(rank, backupCount);
							const brand = formatBrand(card.brand, t("card"));
							return (
								<div
									key={card.id}
									data-testid="payment-method-row"
									className="flex items-center gap-3 border-b border-border px-[18px] py-3 last:border-b-0"
								>
									<BrandTile brand={card.brand} />
									<div className="flex min-w-0 flex-1 flex-col">
										<span className="text-ui-md font-medium text-text-primary">
											{brand} <span className="font-mono">•••• {card.last4}</span>
										</span>
										<span className="font-mono text-ui-xs text-text-tertiary">
											{t("expires", { date: formatExpiry(card.expMonth, card.expYear) })}
										</span>
									</div>
									{/* Every card says what it is to dunning: the default, a backup (ranked once there
									    are two), or saved and never charged on its own. */}
									<Badge variant="outline" className="shrink-0 text-ui-2xs font-normal text-text-secondary">
										{card.isDefault
											? t("default")
											: backupLabel
												? backupLabel.key === "backup"
													? t("backup", { rank: backupLabel.rank })
													: t("backupSingle")
												: t("savedChip")}
									</Badge>
									<DropdownMenu>
										<DropdownMenuTrigger
											render={
												<Button
													variant="ghost"
													size="icon-sm"
													aria-label={t("rowMenu", { brand, last4: card.last4 })}
													disabled={busy}
												>
													<MoreHorizontal aria-hidden />
												</Button>
											}
										/>
										<DropdownMenuContent align="end" className="min-w-44">
											{!card.isDefault ? (
												<DropdownMenuItem onSelect={() => makeDefault(card)}>{t("setDefault")}</DropdownMenuItem>
											) : null}
											{!card.isDefault && !isBackup ? (
												<DropdownMenuItem onSelect={() => makeBackup(card)}>{t("makeBackup")}</DropdownMenuItem>
											) : null}
											{isBackup && backupCount > 1 && rank > 0 ? (
												<DropdownMenuItem onSelect={() => moveBackup(card, -1)}>{t("moveUp")}</DropdownMenuItem>
											) : null}
											{isBackup && backupCount > 1 && rank < backupCount - 1 ? (
												<DropdownMenuItem onSelect={() => moveBackup(card, 1)}>{t("moveDown")}</DropdownMenuItem>
											) : null}
											{isBackup ? (
												<DropdownMenuItem onSelect={() => removeBackup(card)}>{t("removeBackup")}</DropdownMenuItem>
											) : null}
											<DropdownMenuSeparator />
											<DropdownMenuItem variant="destructive" onSelect={() => setConfirmRemove(card)}>
												{t("removeCard")}
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								</div>
							);
						})
					)}
				</SettingsPanel>
			</SettingsSection>

			{/* Add-card dialog — confirms a SetupIntent (card data stays in Stripe's iframe). */}
			<Dialog
				open={addOpen}
				// Closing keeps the SetupIntent: the next open reuses it rather than minting another.
				onOpenChange={(next) => {
					if (!next) setAddProblem(null);
					setAddOpen(next);
				}}
			>
				{/* Δ5: wide enough for Stripe's own Payment Element; the form inside is Stripe's, never ours. */}
				<DialogContent className="sm:max-w-[680px]">
					<DialogHeader>
						<DialogTitle>{t("dialogTitle")}</DialogTitle>
						<DialogDescription>{t("dialogDescription")}</DialogDescription>
					</DialogHeader>
					{addProblem && (
						<Notice tone="problem" raised onDismiss={() => setAddProblem(null)}>
							{addProblem}
						</Notice>
					)}
					{clientSecret && (
						<StripeElementsProvider clientSecret={clientSecret}>
							<PaymentForm
								mode="setup"
								submitLabel={t("saveCard")}
								onSuccess={handleCardAdded}
								// The form says its own error under the card field; the redirect's older reason goes.
								onError={() => setAddProblem(null)}
							/>
						</StripeElementsProvider>
					)}
				</DialogContent>
			</Dialog>

			{/* The console's one confirmation: it runs the removal, stays open with the button busy
			    while it is in flight, and closes only when it has succeeded — a refusal leaves it up
			    beside its toast instead of closing as if the card were gone. */}
			<ConfirmAction
				open={confirmRemove !== null}
				onOpenChange={(o) => {
					if (!o) setConfirmRemove(null);
				}}
				title={t("removeTitle")}
				description={
					confirmRemove
						? t("removeDescription", {
								brand: formatBrand(confirmRemove.brand, t("card")),
								last4: confirmRemove.last4,
							})
						: ""
				}
				confirmLabel={t("removeConfirm")}
				pendingLabel={t("removePending")}
				severity={{ level: "confirm" }}
				mutation={remove}
				variables={confirmRemove ? { pmId: confirmRemove.id } : null}
			/>
		</>
	);
}
