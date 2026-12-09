"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button } from "@repo/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import {
  CheckCircle2,
  ChevronDown,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { useTranslations } from "next-intl";
import {
  closeCase,
  reopenCase,
  resolveCase,
} from "@/app/server/actions/support";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { SupportCaseStatus } from "@/lib/db/schema/enums";
import { supportCaseKeys } from "./case-queries";

/** The lifecycle actions available on a case, resolved from its current status. */
type CaseAction = "resolve" | "reopen" | "close";

/** Maps each status to the transitions a customer may perform from it. */
const AVAILABLE_ACTIONS: Record<SupportCaseStatus, CaseAction[]> = {
  open: ["resolve", "close"],
  pending_support: ["resolve", "close"],
  pending_customer: ["resolve", "close"],
  resolved: ["reopen", "close"],
  closed: ["reopen"],
};

/**
 * The server action, icon and words for each lifecycle transition. The words are keys in
 * `support.actions`: `label` names the menu item, `pending` is the progressive verb the control
 * shows while the transition is in flight, and `done` is the confirmation.
 */
const ACTION_META = {
  resolve: { label: "resolve", pending: "resolving", done: "resolved", run: resolveCase, icon: CheckCircle2 },
  reopen: { label: "reopen", pending: "reopening", done: "reopened", run: reopenCase, icon: RotateCcw },
  close: { label: "close", pending: "closing", done: "closed", run: closeCase, icon: XCircle },
} as const satisfies Record<
  CaseAction,
  {
    label: string;
    pending: string;
    done: string;
    run: (input: { id: string }) => Promise<ActionResult<{ id: string }>>;
    icon: typeof CheckCircle2;
  }
>;

/**
 * The status-transition control for a case. Presents only the transitions valid for the current
 * status. Each goes through the mutation contract (`useActionMutation`): the control is disabled
 * while one is in flight (the double-submit guard), a refusal — the case moved under you — is a
 * readable toast, and on settle it invalidates every key that shows a case: the case view, every
 * "My cases" bucket and the shell's bell feed, so the badge, the buckets and the bell move together.
 *
 * `variant="reopen"` is the closed-case notice's single button: a closed case's only way forward.
 */
export function CaseActions({
  caseId,
  status,
  variant = "menu",
}: {
  caseId: string;
  status: SupportCaseStatus;
  variant?: "menu" | "reopen";
}) {
  const t = useTranslations("support.actions");
  const mutation = useActionMutation(
    async (action: CaseAction): Promise<ActionResult<{ action: CaseAction }>> => {
      const result = await ACTION_META[action].run({ id: caseId });
      return result.ok ? { ok: true, data: { action } } : result;
    },
    {
      invalidates: supportCaseKeys(),
      successMessage: ({ action }) => t(ACTION_META[action].done),
    },
  );

  if (variant === "reopen") {
    return (
      <Button
        size="sm"
        variant="outline"
        className="mt-1"
        pending={mutation.isPending}
        onClick={() => mutation.mutate("reopen")}
      >
        <RotateCcw className="size-4" />
        {mutation.isPending ? t(ACTION_META.reopen.pending) : t(ACTION_META.reopen.label)}
      </Button>
    );
  }

  const actions = AVAILABLE_ACTIONS[status];
  if (actions.length === 0) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="sm" pending={mutation.isPending}>
            {/* While a transition runs the trigger names IT, not the menu: "Closing…". */}
            {mutation.isPending && mutation.variables ? t(ACTION_META[mutation.variables].pending) : t("menu")}
            <ChevronDown className="size-4" />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        {actions.map((action) => {
          const { label, icon: Icon } = ACTION_META[action];
          return (
            <DropdownMenuItem
              key={action}
              onSelect={() => mutation.mutate(action)}
            >
              <Icon className="size-4" />
              {t(label)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
