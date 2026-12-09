"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The modal variant of the upsell, shown when a user attempts a gated ACTION (e.g. clicks
// "Invite member" on a Hobby org, or "Create role" without Enterprise). Same copy + CTAs
// as <FeatureUpsell>. Works both uncontrolled (pass a `trigger`) and controlled (`open` /
// `onOpenChange`) so it can wrap a button or be opened imperatively.

import { type ReactElement, type ReactNode, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@repo/ui/dialog";
import { useLocale, useTranslations } from "next-intl";
import { localizePlan, planMeta } from "@repo/plan-catalog";
import { useShellEdition } from "@/components/shell/shell-edition-provider";
import { FEATURE_UPSELLS, type GatedFeature } from "./feature-catalog";
import { UpsellActions } from "./upsell-actions";
import { upsellModeOf } from "./upsell-requirement";

/** "Available on {plan}" modal for a gated action; "Requires an Enterprise license" when self-managed. */
export function UpgradeDialog({
  feature,
  trigger,
  open: openProp,
  onOpenChange,
}: {
  feature: GatedFeature;
  trigger?: ReactElement<Record<string, unknown>>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;

  const meta = FEATURE_UPSELLS[feature];
  const Icon = meta.icon;
  const t = useTranslations("plans.upsell");
  const locale = useLocale();
  // Shared with FeatureUpsell and UpsellActions: one deployment answer for all three (#6939).
  // The hosted dialog's sentence is unchanged by it.
  const mode = upsellModeOf(meta, useShellEdition());
  const requirement =
    mode.kind === "hosted"
      ? t("dialogAvailableOn", { plan: localizePlan(planMeta(meta.requiredPlan), locale).name })
      : mode.requirement;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger && <DialogTrigger render={trigger} />}
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="mb-1 flex size-10 items-center justify-center rounded-full bg-surface-muted text-text-tertiary">
            <Icon className="size-5" />
          </div>
          <DialogTitle>{t(`features.${feature}.title`)}</DialogTitle>
          <DialogDescription>
            {t(`features.${feature}.blurb`)} {requirement}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:justify-start">
          <UpsellActions feature={feature} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
