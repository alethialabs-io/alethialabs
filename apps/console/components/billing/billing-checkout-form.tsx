"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE shared checkout form for a subscription (the project's "State 2"): Stripe's Payment Element
// for the card — card only, themed from the design tokens (components/billing/stripe-elements.tsx) —
// plus our own name / address / tax-id fields and our own order summary (CheckoutOrderSummary: net,
// VAT on its own line, total, then the monthly charge — the first invoice's figures, never a guess).
// On submit it confirms the subscription's first payment with stripe.confirmPayment (3-D Secure
// inline; a forced full-page redirect returns to /checkout/return, lib/billing/checkout-return.ts),
// then hands the collected billing details to the consumer's `onPaid`, which persists them and
// advances the flow. Render inside <StripeElementsProvider clientSecret={…}>. Used by the
// create-a-team sheet, the upgrade-to-Pro sheet and the AI tier sheet.
//
// The Payment Element is told not to ask for the name or address (`fields.billingDetails: never`):
// this form's fields stay the one place they are typed, and they are sent with the confirmation.

import { coerceEnum } from "@/lib/coerce";
import { zodResolver } from "@hookform/resolvers/zod";
import { PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { Info, Lock, Plus, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { Controller, type UseFormReturn, useForm } from "react-hook-form";
import { z } from "zod";
import { CheckoutOrderSummary, SummaryProductRow } from "@/components/billing/checkout-order-summary";
import { BILLING_FIELD_CAPS } from "@/lib/billing/billing-field-caps";
import { CARD_NOT_CHARGED_MESSAGE, CARD_PAYMENT_ELEMENT_OPTIONS, confirmCardPayment } from "@/lib/billing/card-checkout";
import { currentCheckoutReturnUrl } from "@/lib/billing/checkout-return";
import type { CheckoutQuote } from "@/lib/billing/checkout-quote";
import {
  DEFAULT_TAX_ID_TYPE,
  TAX_ID_TYPES,
  type TaxIdType,
  taxIdOption,
} from "@/lib/billing/tax-ids";
import { formatMoney, type Money, money } from "@repo/format";
import type { PriceByCurrency, SupportedCurrency } from "@repo/plan-catalog";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { CountrySelect } from "@repo/ui/country-select";
import { Input } from "@repo/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@repo/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@repo/ui/tooltip";
import { cn } from "@repo/ui/utils";
import { useCountrySelectWords, useFormatLocale } from "@/components/i18n/primitive-words";

/** The card form's messages (`checkout.card`). */
type CardT = ReturnType<typeof useTranslations<"checkout.card">>;

/**
 * The subset of catalog display fields the checkout form actually renders (name + the
 * per-currency price + optional included credit). Both `PlanCatalogEntry` (org plans) and
 * `AiPlanCatalogEntry` (standalone AI tiers) satisfy it structurally, so the one form serves
 * org-plan checkout AND AI-subscription checkout with no duplication.
 */
export interface CheckoutMeta {
  name: string;
  /** Per-currency monthly amount in MINOR units (`PlanCatalogEntry.priceMonthly`). */
  priceMonthly?: PriceByCurrency;
  /** Per-currency included usage credit in MINOR units. Absent = none. */
  includedCredit?: PriceByCurrency;
}

/** The billing details the form collects and hands back on a confirmed charge. */
export interface CollectedBilling {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
  taxType: TaxIdType;
  taxValue: string;
  /** Whether to also store this address as the org's primary address. */
  useAsPrimary: boolean;
}

/**
 * The address subset of a CollectedBilling — its shape is accepted by both
 * `updateBillingAddress` / `setCustomerBillingAddress` (Stripe customer) and
 * `updateOrgPrimaryAddress` (org metadata), so checkout consumers don't re-map fields.
 */
export function billingAddressFrom(b: CollectedBilling) {
  return {
    name: b.name,
    line1: b.line1,
    line2: b.line2,
    city: b.city,
    state: b.state,
    postalCode: b.postalCode,
    country: b.country,
  };
}

/** The card form's schema, its messages in the interface language (`t` is `checkout.card`). */
function checkoutSchema(t: CardT) {
  /** A trimmed string no longer than `max` — the server's cap for the same field (billing-field-caps.ts). */
  const capped = (max: number) => z.string().trim().max(max, t("errors.tooLong", { max }));
  return z.object({
    name: capped(BILLING_FIELD_CAPS.name).min(1, t("errors.name")),
    country: capped(BILLING_FIELD_CAPS.country).min(2, t("errors.country")),
    line1: capped(BILLING_FIELD_CAPS.line1).min(1, t("errors.line1")),
    line2: capped(BILLING_FIELD_CAPS.line2),
    city: capped(BILLING_FIELD_CAPS.city).min(1, t("errors.city")),
    state: capped(BILLING_FIELD_CAPS.state),
    postalCode: capped(BILLING_FIELD_CAPS.postalCode).min(1, t("errors.postalCode")),
    useAsPrimary: z.boolean(),
    taxType: z.custom<TaxIdType>(
      (v) => typeof v === "string" && TAX_ID_TYPES.some((o) => o.value === v),
    ),
    taxValue: capped(BILLING_FIELD_CAPS.taxValue),
  });
}

/** A refusal from `beforeConfirm`: the field it is about (null for the form as a whole) and why. */
export interface CheckoutRefusal {
  field: keyof CollectedBilling | null;
  message: string;
}

/** The checkout field a server-side field name refers to, or null when it is not one of this form's. */
export function checkoutFieldOf(field: string): keyof CollectedBilling | null {
  switch (field) {
    case "name":
    case "line1":
    case "line2":
    case "city":
    case "state":
    case "postalCode":
    case "country":
    case "taxType":
    case "taxValue":
    case "useAsPrimary":
      return field;
    default:
      return null;
  }
}
type FormData = z.infer<ReturnType<typeof checkoutSchema>>;

/**
 * The catalog figure for one currency as a `Money`, and zero when there is none.
 *
 * THE `* 100` THIS FILE USED TO CARRY IS GONE (#4176 part b). The catalog handed it MAJOR units
 * (29, 0.5) and `formatMoney` takes minor ones, so a `toCents` sat in the middle rounding a float
 * price; `priceMonthly` and `includedCredit` are minor units at the source now, so there is
 * nothing to round and nothing to convert. A zero is still a real amount (a plan with no included
 * credit has `$0.00` of it, not a blank), which is why this returns a `Money` rather than null.
 *
 * This file used to carry its own `money()` too, which picked the symbol from a two-entry `€`/`$`
 * table and glued it onto `toLocaleString("en-US")`. It rendered `$29` where every other billing
 * surface renders `$29.00`, and because the symbol was a VARIABLE rather than a literal, no
 * `$`-in-front-of-an-interpolation guard could see it.
 */
function catalogMoney(
  prices: PriceByCurrency | undefined,
  currency: SupportedCurrency,
): Money {
  return money(prices?.[currency] ?? 0, currency);
}

/**
 * A billing address already collected — by the payer declaration, before the intent (#7324). Given
 * one, the form does not ask again: it shows the address read-only and charges the card under it.
 */
export interface CheckoutPrefill {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  postalCode: string;
  country: string;
  state?: string;
}

interface BillingCheckoutFormProps {
  /**
   * The first invoice's net, VAT and total (lib/billing/checkout-quote.ts) — what the card will be
   * charged. Null only when Stripe's answer carried no totals; the summary then shows the net and
   * says the VAT is calculated at payment.
   */
  quote: CheckoutQuote | null;
  /** Catalog display fields — drives the name, included credit, and price copy. */
  meta: CheckoutMeta;
  /** Live per-seat price from Stripe — authoritative; falls back to the catalog. MUST be quoted
   *  in `currency` below; one that is not is ignored (see the resolution in the body). */
  unitAmount?: Money | null;
  /** The billing currency (drives the money formatting + fallback). */
  currency: SupportedCurrency;
  /**
   * Whether the plan is billed per seat: the summary's one product line then reads "N seats × price"
   * and says who takes a seat. True for the org plan; false for the standalone AI subscription, a
   * flat product with no seats.
   */
  perSeat?: boolean;
  submitLabel?: string;
  /**
   * When true (inside the purchase sheets), the form fills its flex parent: the fields
   * scroll and the submit button is pinned in a sticky footer. Default false → normal
   * flow (onboarding), where the button sits at the end of the fields.
   */
  scrollable?: boolean;
  /**
   * Called after the card is confirmed (charge done). The consumer persists the billing
   * details (address / tax id / primary address) and advances the view. Awaited — keep
   * the button in its processing state until it resolves; never re-charges.
   */
  onPaid: (billing: CollectedBilling) => void | Promise<void>;
  /**
   * Runs BEFORE the card is confirmed, with the details about to be charged for. A refusal (or a
   * throw) stops the charge and is shown on the form — the customer has not paid, and nothing they
   * typed is lost. The create-a-team sheet saves the details server-side here, so a crash after the
   * charge cannot lose them (#5445).
   */
  beforeConfirm?: (billing: CollectedBilling) => Promise<CheckoutRefusal | null>;
  /**
   * The address the declaration collected (#7324). The sheets that pass it have already written it to
   * the Stripe customer before the intent, so the form only shows it.
   */
  prefilled?: CheckoutPrefill | null;
  /**
   * Whether to offer the "Add a tax ID" field. Default true. False in the upgrade sheets (#7324): a
   * VAT number reaches the order only through the declaration, where the purchase gate has judged it
   * — never as a tax id saved after the card is charged.
   */
  collectTaxId?: boolean;
}

/** The subscription checkout form: card, billing address, optional tax id, legal line and order summary. */
export function BillingCheckoutForm({
  quote,
  meta,
  unitAmount,
  currency,
  perSeat = true,
  submitLabel,
  scrollable = false,
  onPaid,
  beforeConfirm,
  prefilled = null,
  collectTaxId = true,
}: BillingCheckoutFormProps) {
  const t = useTranslations("checkout.card");
  const countryWords = useCountrySelectWords();
  const formatLocale = useFormatLocale();
  // The address hints (`checkout.addressPlaceholders`, shared with the other address form) describe
  // what goes in a field, never a sample value: a sample names a country and a kind of payer, and
  // both are already declared by now. City and postal code have none — the label says it all.
  const tPlaceholder = useTranslations("checkout.addressPlaceholders");
  const schema = useMemo(() => checkoutSchema(t), [t]);
  const stripe = useStripe();
  const elements = useElements();
  // The Payment Element reported `ready`: until then there is nothing to confirm.
  const [cardReady, setCardReady] = useState(false);

  const [showTaxId, setShowTaxId] = useState(false);

  const form = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: prefilled?.name ?? "",
      country: prefilled?.country ?? "",
      line1: prefilled?.line1 ?? "",
      line2: prefilled?.line2 ?? "",
      city: prefilled?.city ?? "",
      state: prefilled?.state ?? "",
      postalCode: prefilled?.postalCode ?? "",
      useAsPrimary: true,
      taxType: DEFAULT_TAX_ID_TYPE,
      taxValue: "",
    },
    mode: "onChange",
  });

  // Stripe-authoritative seat price in the selected currency (catalog fallback while it
  // loads / offline).
  //
  // THE `unitAmount` PROP IS ONLY USED WHEN IT IS IN `currency`. `useLivePlanPrice(plan, currency)`
  // returns the amount for the currency it was asked for, so the two agree by construction — but
  // "by construction" is a property of the CALLER, and this form is the one place both values are
  // in scope. A mismatch now falls back to the catalog figure for the selected currency instead
  // of printing a euro amount under a dollar total, which is the class of failure #4176 is about.
  const live = unitAmount != null && unitAmount.currency === currency ? unitAmount : null;
  const unit = live ?? catalogMoney(meta.priceMonthly, currency);
  const credit = catalogMoney(meta.includedCredit, currency);
  // The plan's net: the invoice's when Stripe has computed it (it counts every seat), else the
  // catalog's unit price. The seat count is read back off the two, so the row can say "4 seats".
  const planNet = quote?.net ?? unit;
  const seats = unit.minor > 0 && planNet.minor % unit.minor === 0 ? planNet.minor / unit.minor : 1;
  // What the legal sentence names: the invoice's total (VAT included) or, without one, the net plus VAT.
  const chargeNow = quote ? formatMoney(quote.total, formatLocale) : t("netPlusVat", { amount: formatMoney(planNet, formatLocale) });
  const buttonLabel = submitLabel ?? t("create");

  const submitting = form.formState.isSubmitting;

  async function onValid(values: FormData) {
    if (!stripe || !elements) return;
    // Validates the Payment Element's own fields before anything is saved or charged.
    const submitted = await elements.submit();
    if (submitted.error) {
      form.setError("root", { message: submitted.error.message ?? t("errors.cardDetails") });
      return;
    }
    const billing: CollectedBilling = {
      name: values.name,
      line1: values.line1,
      line2: values.line2 || undefined,
      city: values.city,
      state: values.state || undefined,
      postalCode: values.postalCode,
      country: values.country,
      taxType: values.taxType,
      taxValue: collectTaxId && showTaxId ? values.taxValue : "",
      useAsPrimary: values.useAsPrimary,
    };
    if (beforeConfirm) {
      let refusal: CheckoutRefusal | null;
      try {
        refusal = await beforeConfirm(billing);
      } catch {
        refusal = {
          field: null,
          message: t("errors.saveFailed"),
        };
      }
      if (refusal) {
        if (refusal.field) form.setError(refusal.field, { message: refusal.message });
        else form.setError("root", { message: refusal.message });
        return;
      }
    }
    const result = await confirmCardPayment(stripe, elements, {
      returnUrl: currentCheckoutReturnUrl(),
      // `fields.billingDetails: never` obliges us to send every field, empty or not.
      billingDetails: {
        name: values.name,
        address: {
          line1: values.line1,
          line2: values.line2,
          city: values.city,
          state: values.state,
          postal_code: values.postalCode,
          country: values.country,
        },
      },
    });
    if (!result.ok) {
      // Stripe's own sentence is already in the Payment Element's language; ours is translated here.
      form.setError("root", {
        message: result.message === CARD_NOT_CHARGED_MESSAGE ? t("errors.cardNotCharged") : result.message,
      });
      return;
    }
    // Charge confirmed — hand off; the consumer persists + swaps the view. Errors
    // there are handled by the consumer (retry without re-charging).
    await onPaid(billing);
  }

  return (
    <TooltipProvider>
      <form
        onSubmit={form.handleSubmit(onValid)}
        className={cn("flex flex-col", scrollable ? "min-h-0 flex-1" : "gap-5")}
      >
        <div
          className={cn(
            "space-y-5",
            scrollable && "min-h-0 flex-1 overflow-y-auto pr-1",
          )}
        >
          {/* included credit */}
          {credit.minor > 0 && (
            <div className="flex items-center justify-between rounded-lg border border-border px-4 py-3">
              <div className="flex items-center gap-2 text-ui-md text-text-secondary">
                <span className="font-medium text-text-primary">
                  {t("includedCredit")}
                </span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t("includedCreditHelp")}
                      >
                        <Info size={13} className="text-text-tertiary" />
                      </button>
                    }
                  />
                  <TooltipContent className="max-w-[220px]">
                    {t("includedCreditTooltip")}
                  </TooltipContent>
                </Tooltip>
              </div>
              <span className="font-mono text-ui-md text-text-primary">
                {formatMoney(credit, formatLocale)}
              </span>
            </div>
          )}

          {/* the card — Stripe's Payment Element, card only (lib/billing/card-checkout.ts) */}
          <div className="space-y-2">
            <p className="text-ui-md font-medium text-text-primary">{t("cardInformation")}</p>
            <PaymentElement
              options={{
                ...CARD_PAYMENT_ELEMENT_OPTIONS,
                fields: { billingDetails: { name: "never", address: "never" } },
              }}
              onReady={() => setCardReady(true)}
            />
            <p className="flex items-center gap-1.5 text-ui-xs text-text-tertiary">
              <Lock size={11} />
              {t("authorize")}
            </p>
          </div>

          {prefilled ? (
            <div className="space-y-1 rounded-lg border border-border px-4 py-3 text-ui-sm">
              <div className="font-medium text-text-primary">{prefilled.name}</div>
              <div className="text-text-secondary">
                {[
                  prefilled.line1,
                  prefilled.line2,
                  prefilled.city,
                  prefilled.state,
                  prefilled.postalCode,
                  prefilled.country,
                ]
                  .filter((part) => part && part.length > 0)
                  .join(", ")}
              </div>
            </div>
          ) : (
          <>
          {/* full name */}
          <Field label={t("fullName")} error={form.formState.errors.name?.message}>
            {(id) => (
              <Input
                id={id}
                autoComplete="name"
                {...form.register("name")}
              />
            )}
          </Field>

          {/* country */}
          <Field
            label={t("country")}
            error={form.formState.errors.country?.message}
          >
            <Controller
              control={form.control}
              name="country"
              render={({ field }) => (
                <CountrySelect
                  {...countryWords}
                  value={field.value}
                  onChange={field.onChange}
                  invalid={Boolean(form.formState.errors.country)}
                />
              )}
            />
          </Field>

          {/* address line 1 */}
          <Field
            label={t("line1")}
            error={form.formState.errors.line1?.message}
          >
            {(id) => (
              <Input
                id={id}
                placeholder={tPlaceholder("line1")}
                autoComplete="address-line1"
                {...form.register("line1")}
              />
            )}
          </Field>

          {/* address line 2 (optional) */}
          <Field
            label={t("line2")}
            optional
            error={form.formState.errors.line2?.message}
          >
            {(id) => (
              <Input
                id={id}
                placeholder={tPlaceholder("line2")}
                autoComplete="address-line2"
                {...form.register("line2")}
              />
            )}
          </Field>

          {/* city + postal code */}
          <div className="grid grid-cols-2 gap-3">
            <Field label={t("city")} error={form.formState.errors.city?.message}>
              {(id) => (
                <Input
                  id={id}
                  autoComplete="address-level2"
                  {...form.register("city")}
                />
              )}
            </Field>
            <Field
              label={t("postalCode")}
              error={form.formState.errors.postalCode?.message}
            >
              {(id) => (
                <Input
                  id={id}
                  autoComplete="postal-code"
                  {...form.register("postalCode")}
                />
              )}
            </Field>
          </div>

          {/* state / province (optional) */}
          <Field
            label={t("state")}
            optional
            error={form.formState.errors.state?.message}
          >
            {(id) => (
              <Input
                id={id}
                placeholder={t("statePlaceholder")}
                autoComplete="address-level1"
                {...form.register("state")}
              />
            )}
          </Field>
          </>
          )}

          {/* use as primary address */}
          <Controller
            control={form.control}
            name="useAsPrimary"
            render={({ field }) => (
              <label className="flex items-center gap-2.5 text-ui-sm text-text-secondary">
                <Checkbox
                  checked={field.value}
                  onCheckedChange={(v) => field.onChange(v === true)}
                />
                {t("useAsPrimary")}
              </label>
            )}
          />

          {/* tax id — optional disclosure */}
          {collectTaxId && (
            <TaxIdSection
              show={showTaxId}
              onShow={() => setShowTaxId(true)}
              onHide={() => {
                setShowTaxId(false);
                form.setValue("taxValue", "");
              }}
              form={form}
            />
          )}

          {/* legal paragraph */}
          <p className="text-ui-xs leading-relaxed text-text-tertiary">
            {t("legal", { button: buttonLabel, amount: chargeNow })}
          </p>

          {/* order summary — net, VAT, total, then the monthly charge. ONE product line: for a
              per-seat plan it states the seats the invoice bills (the owner is one of them — there
              is no free "included" member), and the note under it says who takes a seat later. */}
          <CheckoutOrderSummary quote={quote} fallbackNet={planNet}>
            <SummaryProductRow
              label={meta.name}
              detail={
                perSeat
                  ? t("seatsPerMonth", { seats, price: formatMoney(unit, formatLocale) })
                  : t("perMonth")
              }
              amount={planNet}
            />
            {perSeat && (
              <p className="border-t border-border px-4 py-2.5 text-ui-xs text-text-tertiary">
                {t("seatNote")}
              </p>
            )}
          </CheckoutOrderSummary>
        </div>

        <div
          className={cn(
            "space-y-3",
            scrollable && "shrink-0 border-t border-border bg-background pt-4",
          )}
        >
          {form.formState.errors.root?.message && (
            <p role="alert" className="text-ui-sm text-destructive">
              {form.formState.errors.root.message}
            </p>
          )}

          <Button
            type="submit"
            className="w-full"
            pending={submitting}
            disabled={!stripe || !cardReady}
          >
            {submitting ? t("processing") : buttonLabel}
          </Button>
        </div>
      </form>
    </TooltipProvider>
  );
}

/** The optional Tax ID block — a link until opened, then a type selector + value input. */
function TaxIdSection({
  show,
  onShow,
  onHide,
  form,
}: {
  show: boolean;
  onShow: () => void;
  onHide: () => void;
  form: UseFormReturn<FormData>;
}) {
  const t = useTranslations("checkout.card");
  const taxValueId = useId();
  if (!show) {
    return (
      <button
        type="button"
        onClick={onShow}
        className="flex items-center gap-1.5 text-ui-sm text-text-secondary transition-colors hover:text-text-primary"
      >
        <Plus size={13} />
        {t("addTaxId")}
      </button>
    );
  }
  const taxType = form.watch("taxType");
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <label htmlFor={taxValueId} className="text-ui-md font-medium text-text-primary">
          {t("taxId")}
        </label>
        <button
          type="button"
          onClick={onHide}
          aria-label={t("removeTaxId")}
          className="flex items-center gap-1 font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary transition-colors hover:text-text-primary"
        >
          <X size={12} />
          {t("remove")}
        </button>
      </div>
      <div className="grid grid-cols-[180px_1fr] gap-2">
        <Controller
          control={form.control}
          name="taxType"
          render={({ field }) => (
            <Select
              value={field.value}
              onValueChange={(v) =>
                field.onChange(
                  coerceEnum(
                    v,
                    TAX_ID_TYPES.map((t) => t.value),
                    DEFAULT_TAX_ID_TYPE,
                  ),
                )
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TAX_ID_TYPES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(`taxIdTypes.${option.value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
        <Input
          id={taxValueId}
          placeholder={taxIdOption(taxType).example}
          autoComplete="off"
          {...form.register("taxValue")}
        />
      </div>
      {(form.formState.errors.taxValue?.message ?? form.formState.errors.taxType?.message) && (
        <p className="text-ui-xs text-destructive">
          {form.formState.errors.taxValue?.message ?? form.formState.errors.taxType?.message}
        </p>
      )}
    </div>
  );
}

/** A labeled field with an optional error / optional badge. */
function Field({
  label,
  optional,
  error,
  children,
}: {
  label: string;
  optional?: boolean;
  error?: string;
  /** A render function receives the `id` its `<label htmlFor>` names, so the label is the
   * field's accessible name; a plain node (a composite control with no single field) gets the
   * same text with no association. */
  children: React.ReactNode | ((id: string) => React.ReactNode);
}) {
  const t = useTranslations("checkout.card");
  const id = useId();
  const text = (
    <>
      {label}
      {optional && (
        <span className="font-mono text-ui-2xs uppercase tracking-wide text-text-tertiary">
          {t("optional")}
        </span>
      )}
    </>
  );
  const labelClass = "flex items-center gap-1.5 text-ui-md font-medium text-text-primary";
  return (
    <div className="space-y-1.5">
      {typeof children === "function" ? (
        <label htmlFor={id} className={labelClass}>
          {text}
        </label>
      ) : (
        <div className={labelClass}>{text}</div>
      )}
      {typeof children === "function" ? children(id) : children}
      {error && <p className="text-ui-xs text-destructive">{error}</p>}
    </div>
  );
}
