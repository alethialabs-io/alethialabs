// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The characterization of every plan-name comparison in the console and ee/, against the catalog
// versions and the per-version switch tables.
//
// The entitlements ledger replaces "compare the plan's name" with "read the feature". Before any call
// site moves, this file pins what each one answers today and proves the versioned baseline answers
// the same, for every plan and AI tier:
//
//  1. INVENTORY. The source (`SCANNED`, below) is scanned outside comments and tests for:
//     - `x === "<plan or tier>"`, `x !== …` and the reversed forms, in any quote (', " or `);
//     - `case "<plan or tier>":`;
//     - drizzle `eq(x, "<plan or tier>")`, `ne(…)`, `inArray(x, ["…", …])` and `notInArray(…)`, also
//       when the call is split across lines;
//     - raw SQL `plan = '…'`, `ai_tier <> '…'` (any table prefix) and `plan IN ('…', …)` / `NOT IN`, in
//       a string or a drizzle `sql` template (`${t.plan} = 'pro'`);
//     - Go `x == "<plan or tier>"`, `x != …` and `case "…":` (apps/cli, apps/runner, packages/core);
//     - any of the comparisons above made through a NAMED CONSTANT that holds a plan name
//       (`const ENTERPRISE_PLAN = "enterprise"`, then `row.plan === ENTERPRISE_PLAN`). The constants are
//       collected from the scanned tree (an UPPER_CASE TypeScript `const`, a Go `const`), and the
//       comparison is read as the literal the constant holds.
//     Every comparison found must be listed in `INVENTORY` below, in its file, and every listed one
//     must still be there. A new comparison fails here until it is classified.
//
//     Two plan-name shapes are NOT comparisons and are ledgered separately, by count per file, so they
//     cannot grow silently either (`PLAN_LISTS`, `PLAN_KEYED_TABLES`): a list literal of plan names
//     (`["pro", "enterprise"]`, a `z.enum`, the operand of `.includes(plan)`, a Go `{"pro", …}`), and a
//     table keyed by plan name (`{ community: …, pro: …, enterprise: … }`, read as `TABLE[plan]`, and a
//     Go `map[…]…{"pro": …}`). Neither can be proven by
//     reading its text: what a list or table decides depends on how its caller reads it. They are the
//     call sites the ledger work moves table by table.
//
//     NOT scanned, with the reason:
//     - test files, `tests/`, `e2e/` and `testdata/` directories: they set plans up, they decide nothing;
//     - `node_modules`, `dist`, `build`, `.next`: not our source, or a build of it;
//     - the private admin app (web repository): another repository, outside this test's reach;
//     - a plan name built at run time (string concatenation, a computed key): no such site exists, and
//       none can be found by reading text;
//     - a constant in camelCase or a local variable holding a plan name (`const plan = "pro"` and later
//       `=== plan`): telling a plan-name variable from the plan being compared needs types, not text.
//       The repository names its constants in UPPER_CASE, so the plan constants are found;
//     - a comparison inside a comment, or a trailing part of a line after a block comment opens.
//  2. CLASS. Each listed decision is one of:
//     - `feature`: it decides what the plan unlocks. It is proven equal to the feature's baseline in
//       the version on sale now (a switch, or "the limit is above zero"), for every plan or tier.
//     - `paid`: it asks whether the plan or tier is a paid one. It is proven equal to the catalog's
//       `paid` flag. A billing-record fact, not a ledger read.
//     - `plan`: it asks WHICH plan is sold or held (a seat count, a price, a gift, a trial). The rule
//       is that a whole plan comes from the billing record, so these stay plan reads.
//     - `display`: copy or layout naming a plan, or a value that is not the organization's plan (an
//       alert signal's listed plan, a catalog entry's id, a form's chosen option).
//     - `edition`: an instance edition, not a plan; the scan cannot tell them apart by syntax.
//  3. PROOF. The predicate of each comparison is derived from its source text (`a === "pro"` is
//     "the plan is pro"), never written by hand, so a `feature` or `paid` entry cannot claim an
//     equivalence the code does not have.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AI_CATALOG_VERSIONS,
  type AiPlanId,
  type AiSwitchKey,
  aiPlanMeta,
  type CatalogPlanId,
  currentAiCatalogVersion,
  currentPlanCatalogVersion,
  FEATURES,
  PLAN_CATALOG_VERSIONS,
  PLAN_SWITCH_KEYS,
  type PlanLimitKey,
  type PlanSwitchKey,
  planMeta,
} from "../../../packages/plan-catalog/src/index";
import { PLAN_SWITCH_VERSIONS, type PlanSwitches, planSwitches } from "./versions";

/** The repository root, from ee/src/entitlements. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Where plan names are compared: the console, its scripts, the enterprise module, the packages and the Go code. */
const SCANNED = [
  "apps/console/lib",
  "apps/console/app",
  "apps/console/components",
  "apps/console/scripts",
  "ee/src",
  "packages",
  "apps/cli",
  "apps/runner",
];

/** Directories never read (see the header for why). */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".next", "tests", "e2e", "testdata"]);

const PLANS: readonly CatalogPlanId[] = ["community", "pro", "enterprise"];
const TIERS: readonly AiPlanId[] = ["ai_free", "ai_plus", "ai_max"];

/** Whether the decision is true exactly when the feature is (`same`) or exactly when it is not. */
type Polarity = "same" | "inverse";

/** One decision in the source: one comparison, or several joined by `||`. */
type Decision =
  | {
      readonly exprs: readonly string[];
      readonly class: "feature";
      readonly feature: PlanSwitchKey | PlanLimitKey | AiSwitchKey;
      readonly polarity: Polarity;
    }
  | { readonly exprs: readonly string[]; readonly class: "paid"; readonly polarity: Polarity }
  | { readonly exprs: readonly string[]; readonly class: UnprovenClass; readonly why: string };

/** The classes no proof covers: their entries carry only a reason, so their count is pinned. */
type UnprovenClass = "plan" | "display" | "edition";

/** A decision that reads a feature. */
function feature(exprs: string | readonly string[], key: PlanSwitchKey | PlanLimitKey | AiSwitchKey, polarity: Polarity): Decision {
  return { exprs: typeof exprs === "string" ? [exprs] : exprs, class: "feature", feature: key, polarity };
}

/** A decision that asks whether the plan or tier is paid. */
function paid(expr: string, polarity: Polarity): Decision {
  return { exprs: [expr], class: "paid", polarity };
}

/** A decision that asks which plan is sold or held. */
function plan(expr: string, why: string): Decision {
  return { exprs: [expr], class: "plan", why };
}

/** Copy or layout, or a value that is not the organization's plan. */
function display(expr: string, why: string): Decision {
  return { exprs: [expr], class: "display", why };
}

/** An instance edition, not a plan. */
function edition(expr: string): Decision {
  return { exprs: [expr], class: "edition", why: "compares an instance edition" };
}

/** Every plan-name comparison in the scanned source, by file. */
const INVENTORY: Readonly<Record<string, readonly Decision[]>> = {
  "apps/console/app/(private)/[org]/layout.tsx": [edition('edition.edition !== "enterprise"')],
  "apps/console/app/(private)/[org]/page.tsx": [plan('search.start === "pro"', "the plan the hand-off sells")],
  // Billing's Start Pro opens the same hand-off over the page, for a Hobby org only (design 2026-12-31).
  "apps/console/app/(private)/[org]/~/settings/billing/page.tsx": [
    plan('search.start === "pro"', "the plan the hand-off sells"),
    paid('summary.plan === "community"', "inverse"),
  ],
  "apps/console/app/server/actions/billing.ts": [
    plan('plan === "pro"', "a Pro checkout carries the trial"),
    plan('plan === "pro"', "Pro is billed per seat"),
    paid('tier === "ai_free"', "inverse"),
    plan('granted === "pro"', "the plan a subscription grants"),
    plan('granted === "enterprise"', "the plan a subscription grants"),
  ],
  "apps/console/app/server/actions/checkout.ts": [
    paid('row.plan !== "community"', "same"),
    paid('(await resolveAiTier(orgId)) === "ai_free"', "inverse"),
    plan('input.item.plan === "pro"', "Pro is billed per seat"),
  ],
  "apps/console/app/server/actions/onboarding.ts": [plan('input.plan === "pro"', "the plan chosen in onboarding")],
  "apps/console/app/server/actions/start-pro.ts": [paid('standing.plan !== "community"', "same")],
  "apps/cli/cmd/license.go": [edition('s.Build == "community"')],
  "apps/console/scripts/seed-demo.ts": [edition('editionState().kind === "enterprise"')],
  "apps/console/scripts/set-org-plan.mjs": [paid('plan === "community"', "inverse"), paid('plan === "community"', "inverse")],
  "apps/console/lib/billing/sale-price-spec.ts": [
    plan('case "pro"', "the catalog terms of the price line being sold"),
    plan('case "ai_plus"', "the catalog terms of the price line being sold"),
    plan('case "ai_max"', "the catalog terms of the price line being sold"),
  ],
  "apps/console/lib/billing/trial/notices.ts": [plan('eq(ob.plan, "pro")', "the trial notices are about the Pro trial")],
  "apps/console/lib/gifts/notices.ts": [plan("b.plan = 'enterprise'", "Enterprise is invoiced off-provider")],
  "packages/enterprise-api/src/index.ts": [edition('value === "community"'), edition('value === "enterprise"')],
  "apps/console/components/agent/chat-error.tsx": [paid('s.tier !== "ai_free"', "same")],
  "apps/console/components/agent/elench/elench-controls.tsx": [
    feature('tier !== "ai_max"', "ai.deepReasoning", "inverse"),
  ],
  "apps/console/components/alerts/alerts-upsell.tsx": [display('s.plan === "pro"', "an alert signal's listed plan")],
  "apps/console/components/alerts/routing-map.tsx": [
    display('s.plan !== "enterprise"', "an alert signal's listed plan"),
    display('s.plan === "enterprise"', "an alert signal's listed plan"),
  ],
  "apps/console/components/alerts/rule-dialog.tsx": [display('s.plan === "enterprise"', "an alert signal's listed plan")],
  "apps/console/components/billing/credit-pack-dialog.tsx": [paid('summary.tier === "ai_free"', "inverse")],
  "apps/console/components/billing/upgrade-ai-sheet.tsx": [
    display('entry.id === "ai_plus"', "a catalog entry's id"),
    display('entry.id === "ai_max"', "a catalog entry's id"),
  ],
  "apps/console/components/enterprise/enterprise-billing.tsx": [
    display('plan === "enterprise"', "which Enterprise section the page shows"),
    display('plan === "community"', "which Enterprise section the page shows"),
    display('plan === "pro"', "which Enterprise section the page shows"),
    display('plan === "enterprise"', "which Enterprise section the page shows"),
    display('plan === "pro"', "which Enterprise section the page shows"),
    paid('standing.returnsTo !== "community"', "same"),
  ],
  "apps/console/components/enterprise/enterprise-notice-bar.tsx": [paid('notice.returnsTo === "community"', "inverse")],
  "apps/console/components/gifts/billing/guest-passes-section.tsx": [paid('a.plan !== "community"', "same")],
  "apps/console/components/gifts/redeem/redeem-screen.tsx": [display('p.id === "pro"', "a catalog entry's id")],
  "apps/console/components/gifts/redeem/redeem-skeleton.tsx": [display('p.id === "pro"', "a catalog entry's id")],
  "apps/console/components/overview/usage-card.tsx": [paid('data.plan === "community"', "inverse")],
  "apps/console/components/settings/audit-stream/audit-stream-section.tsx": [edition('bootstrap.instance === "community"')],
  "apps/console/components/settings/billing/billing-panel.tsx": [
    display('searchParams.get("keep") === "pro"', "a URL parameter"),
    paid('summary.plan === "community"', "inverse"),
    display('layout?.planCard === "enterprise"', "a layout choice"),
    plan('plan === "pro"', "only Pro's included minutes quote a per-minute rate"),
  ],
  // The radio the person picks in Change to a paid plan: their choice, not the organization's plan.
  "apps/console/components/settings/billing/change-to-paid-dialog.tsx": [
    display('chosen === "pro"', "the plan the person picked in the dialog"),
    display('chosen === "enterprise"', "the plan the person picked in the dialog"),
    display('chosen === "pro"', "the plan the person picked in the dialog"),
    display('chosen === "pro"', "the plan the person picked in the dialog"),
  ],
  "apps/console/components/settings/billing/plan-card-model.ts": [
    plan('summary.plan === "enterprise"', "granted Enterprise draws a card of its own (billing Δ1)"),
    paid('summary.plan === "community"', "inverse"),
  ],
  "apps/console/components/settings/license/license-page.tsx": [edition('read.build === "community"')],
  "apps/console/components/settings/upgrade/upsell-actions.tsx": [
    display('meta.requiredPlan === "enterprise"', "an upsell's required plan"),
  ],
  "apps/console/components/settings/upgrade/upsell-requirement.ts": [edition('edition?.offering === "enterprise"')],
  "apps/console/components/settings/usage/ai-usage-section.tsx": [
    display('ai.tier !== "ai_max"', "an upgrade is offered below the top tier"),
    paid('ai.tier !== "ai_free"', "same"),
  ],
  "apps/console/components/settings/usage/usage-panel.tsx": [
    paid('summary.plan === "community"', "inverse"),
    paid('report.plan !== "community"', "same"),
  ],
  "apps/console/lib/abuse/free-ai-pool.ts": [paid('billingAiTier(row.billing, now) !== "ai_free"', "same")],
  "apps/console/lib/auth/scope.ts": [edition('edition.kind === "enterprise"')],
  "apps/console/lib/billing/ai-guard.ts": [paid('tier === "ai_free"', "inverse"), paid('tier === "ai_free"', "inverse")],
  "apps/console/lib/billing/ai-plan.ts": [paid('tier === "ai_free"', "inverse"), paid('tier === "ai_free"', "inverse")],
  "apps/console/lib/billing/config.ts": [
    plan('plan === "enterprise"', "Enterprise has no Stripe price"),
    plan('tier === "ai_plus"', "the price env variable of a tier"),
  ],
  "apps/console/lib/billing/job-quota.ts": [feature('plan !== "community"', "jobs.unlimitedDaily", "same")],
  "apps/console/lib/billing/paddle/checkout.ts": [
    plan('item.plan === "pro"', "the Paddle price of a plan"),
    plan('item.plan === "pro"', "Pro is billed per seat"),
    plan('item.tier === "ai_plus"', "the Paddle price of a tier"),
  ],
  "apps/console/lib/billing/paddle/subscriptions.ts": [
    plan('item.plan === "pro"', "Pro is billed per seat"),
    plan('item.plan === "pro"', "the Paddle price of a plan"),
    plan('item.tier === "ai_plus"', "the Paddle price of a tier"),
  ],
  "apps/console/lib/billing/pricing.ts": [paid('plan === "community"', "inverse"), paid('tier === "ai_free"', "inverse")],
  "apps/console/lib/billing/queries.ts": [plan('standing.plan !== "enterprise"', "an Enterprise pilot overlays a paid plan")],
  "apps/console/lib/billing/runner-minutes-alert.ts": [feature('plan === "community"', "runner.overage", "inverse")],
  "apps/console/lib/billing/trial/local.ts": [plan('row.plan === "pro"', "the no-card trial is a Pro trial")],
  "apps/console/lib/billing/usage-guard.ts": [feature('plan === "community"', "runner.overage", "inverse")],
  "apps/console/lib/config/ai.ts": [
    feature('tier === "ai_max"', "ai.deepReasoning", "same"),
    feature(['tier === "ai_max"', 'tier === "ai_plus"'], "ai.advisor", "same"),
  ],
  "apps/console/lib/early-access/notify.ts": [display('plan === "pro"', "the name of the granted plan")],
  "apps/console/lib/edition/instance-edition.ts": [
    edition('build === "community"'),
    edition('build === "enterprise"'),
    edition('state.kind === "community"'),
  ],
  "apps/console/lib/enterprise-plan/activate.ts": [
    paid('row.plan === "community"', "inverse"),
    plan('billing?.plan === "pro"', "whether the organization pays for Pro"),
    plan('orgPlanLabel(row, now) === "enterprise"', "Enterprise is activated once"),
    plan("row.plan === ENTERPRISE_PLAN", "names the plan the row holds"),
  ],
  "apps/console/lib/enterprise-plan/activations.ts": [
    plan("billing?.plan === ENTERPRISE_PLAN", "an Enterprise plan already running refuses a pilot"),
  ],
  "apps/console/lib/enterprise-plan/plan.ts": [
    plan("row.plan === ENTERPRISE_PLAN", "the row still holds the Enterprise plan an activation wrote"),
  ],
  "apps/console/lib/enterprise.ts": [edition('edition === "community"'), edition('edition !== "enterprise"')],
  "apps/console/lib/gifts/banner.ts": [paid('row.plan !== "community"', "same")],
  "apps/console/lib/gifts/choices.ts": [plan('row.plan === "enterprise"', "what the organization holds now")],
  "apps/console/lib/gifts/constants.ts": [
    plan('case "community"', "a plan's place on the ladder"),
    plan('case "pro"', "a plan's place on the ladder"),
    plan('case "enterprise"', "a plan's place on the ladder"),
  ],
  "apps/console/lib/gifts/decide.ts": [
    paid('row.plan === "community"', "inverse"),
    plan('row.plan === "enterprise"', "a gift cannot replace Enterprise"),
  ],
  "apps/console/lib/gifts/discard-new-org.ts": [paid('billing.plan !== "community"', "same")],
  "apps/console/lib/gifts/guest-passes.ts": [
    feature('row.plan === "community"', "guestPasses.perMonth", "inverse"),
    plan('row.plan === "enterprise"', "Enterprise is invoiced off-provider"),
  ],
  "apps/console/lib/gifts/keep-pro.ts": [plan('row.plan !== "pro"', "gifted Pro time")],
  "apps/console/lib/git/rescan/rescan.ts": [feature('standing.plan !== "community"', "git.rescanOnPush", "same")],
  "apps/console/lib/platform/provision.ts": [paid('row.plan !== "community"', "same")],
  "apps/console/lib/rpc/procedures/audit-stream.ts": [edition('editionState().kind === "community"')],
  "apps/console/lib/rpc/procedures/billing.ts": [
    paid('effectivePlan !== "community"', "same"),
    paid('billing.plan !== "community"', "same"),
  ],
  "apps/console/lib/rpc/procedures/members.ts": [feature('opts.plan === "community"', "organizations", "inverse")],
  "apps/console/lib/scanner/scan-limits.ts": [
    // The scans left today, which the create page shows (`readScanAllowance`), and the refusal itself
    // (`assertScanQuotaAllowed`): one plan rule, read twice.
    feature('(billing?.plan ?? "community") !== "community"', "scans.unlimitedDaily", "same"),
    feature('(billing?.plan ?? "community") !== "community"', "scans.unlimitedDaily", "same"),
  ],
  "apps/console/lib/test-org/operations.ts": [
    paid('target.plan === "community"', "inverse"),
    paid('target.aiTier === "ai_free"', "inverse"),
  ],
  "apps/console/lib/test-org/presets.ts": [plan('plan !== "pro"', "Pro is billed per seat")],
};

/**
 * How many entries each unproven class holds. Pinned in both directions, like the repository's debt
 * ledgers: a new `plan`, `display` or `edition` entry fails here until this number is raised in the same
 * diff (where a reviewer sees it), and a removed one fails until it is lowered. Raising it needs a reason
 * in the review: an unproven entry is a plan read nothing checks.
 */
const UNPROVEN_COUNTS: Readonly<Record<UnprovenClass, number>> = { plan: 38, display: 22, edition: 15 };

/** Per file, the plan-name LIST literals it holds (`["pro", "enterprise"]`); see the header. Pinned. */
const PLAN_LISTS: Readonly<Record<string, number>> = {
  "apps/console/app/api/internal/platform/set-plan/route.ts": 1,
  "apps/console/app/server/actions/billing.ts": 1,
  "apps/console/app/server/actions/checkout.ts": 3,
  "apps/console/components/billing/early-access-request-panel.tsx": 1,
  "apps/console/lib/db/schema/early-access.ts": 1,
  "apps/console/lib/test-org/options.ts": 2,
  "apps/console/lib/validations/cli-license.ts": 1,
  "apps/console/scripts/set-org-plan.mjs": 1,
  "packages/platform/src/console-refs.ts": 1,
};

/** Per file, the entries of tables KEYED by plan name it holds (`pro: …`); see the header. Pinned. */
const PLAN_KEYED_TABLES: Readonly<Record<string, number>> = {
  "apps/console/app/server/actions/billing.ts": 2,
  "apps/console/components/alerts/routing-map.tsx": 1,
  "apps/console/components/alerts/rule-dialog.tsx": 1,
  "apps/console/components/gifts/redeem/redeem-copy.ts": 2,
  "apps/console/components/gifts/redeem/redeem-screen.tsx": 2,
  "apps/console/lib/approvals/access-change/decide.ts": 1,
  "apps/console/lib/approvals/decidable.ts": 1,
  "apps/console/lib/approvals/gate.ts": 1,
  "apps/console/lib/billing/ai-plan.ts": 3,
  "apps/console/lib/billing/config.ts": 10,
  "apps/console/lib/billing/paddle/config.ts": 4,
  "apps/console/lib/billing/paddle/env-names.ts": 2,
  "apps/console/lib/billing/paddle/subscriptions.ts": 4,
  "apps/console/lib/billing/price-keys.ts": 3,
  "apps/console/lib/billing/pricing.ts": 6,
  "apps/console/lib/billing/sale-prices.ts": 4,
  "apps/console/lib/billing/sync.ts": 3,
  "apps/console/lib/enterprise.ts": 2,
  "apps/console/lib/gifts/constants.ts": 2,
  "apps/console/lib/queries/approvals-inbox.ts": 1,
  "apps/console/lib/rpc/procedures/billing.ts": 1,
  "ee/src/entitlements/index.ts": 1,
  "ee/src/entitlements/versions.ts": 3,
  "ee/src/registry-test-context.ts": 1,
  "packages/brand/src/site/site-text.ts": 2,
  "packages/plan-catalog/src/bg.ts": 6,
  "packages/plan-catalog/src/index.ts": 1,
  "packages/plan-catalog/src/versions.ts": 6,
};

// ── the scan ──────────────────────────────────────────────────────────────────────────────────

const LITERALS = "community|pro|enterprise|ai_free|ai_plus|ai_max";
const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const CALL = String.raw`\((?:[^()]|\([^()]*\))*\)`;
/** An operand: a property chain with calls (`a?.b.c(d)`), or one parenthesised expression. */
const OPERAND = String.raw`(?:${IDENT}(?:${CALL})?(?:\??\.${IDENT}(?:${CALL})?)*|${CALL})`;
const Q = "[\"'`]";
const FORWARD = new RegExp(String.raw`(===|!==)\s*${Q}(${LITERALS})${Q}`, "g");
const LEFT_OPERAND = new RegExp(String.raw`${OPERAND}\s*$`);
const REVERSED = new RegExp(String.raw`${Q}(${LITERALS})${Q}\s*(===|!==)\s*(${OPERAND})`, "g");
const CASE = new RegExp(String.raw`^\s*case ${Q}(${LITERALS})${Q}:`);
const DRIZZLE = new RegExp(String.raw`\b(eq|ne)\(\s*(${OPERAND})\s*,\s*${Q}(${LITERALS})${Q}\s*\)`, "g");
const DRIZZLE_LIST = new RegExp(String.raw`\b(inArray|notInArray)\(\s*(${OPERAND})\s*,\s*\[([^\]]*)\]`, "g");
/** A plan column in SQL: `plan`, `b.ai_tier`, or a drizzle `sql` template's `${t.plan}` / `${t.aiTier}`. */
const SQL_COLUMN = String.raw`(?:\b(?:\w+\.)?(?:plan|ai_tier)\b|\$\{[\w.?]*\b(?:plan|aiTier|ai_tier)\})`;
const SQL = new RegExp(String.raw`(${SQL_COLUMN})\s*(=|<>|!=)\s*'(${LITERALS})'`, "g");
const SQL_IN = new RegExp(
  String.raw`(${SQL_COLUMN})\s+((?:NOT\s+)?IN)\s*\(\s*('(?:${LITERALS})'(?:\s*,\s*'(?:${LITERALS})')*)\s*\)`,
  "gi",
);
const GO_FORWARD = new RegExp(String.raw`(==|!=)\s*"(${LITERALS})"`, "g");
const GO_REVERSED = new RegExp(String.raw`"(${LITERALS})"\s*(==|!=)\s*(${OPERAND})`, "g");
const LIST = new RegExp(String.raw`\[\s*${Q}(?:${LITERALS})${Q}(?:\s*,\s*${Q}(?:${LITERALS})${Q})+\s*,?\s*\]`, "g");
const GO_LIST = new RegExp(String.raw`\{\s*"(?:${LITERALS})"(?:\s*,\s*"(?:${LITERALS})")+\s*,?\s*\}`, "g");
/** A TypeScript constant holding a plan name: `export const ENTERPRISE_PLAN = "enterprise";`. */
const TS_CONST = new RegExp(
  String.raw`\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::\s*[\w.<>|\[\] ]+)?=\s*${Q}(${LITERALS})${Q}\s*(?:as const)?\s*;?\s*$`,
);
/** A Go constant holding a plan name, in a `const` line or a `const ( … )` block. */
const GO_CONST = new RegExp(String.raw`^\s*(?:const\s+)?([A-Za-z_]\w*)(?:\s+[\w.]+)?\s*=\s*"(${LITERALS})"\s*$`);
/** A table entry keyed by a plan name: at the start of a line, or after `{` or `,` (a one-line table). */
const KEYED = new RegExp(String.raw`(?:^|[{,])\s*${Q}?(?:${LITERALS})${Q}?\s*:(?!:)`, "g");

/** Every non-test source file under `dir` (TypeScript, JavaScript modules, Go), relative to the root. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) {
      if (!SKIPPED_DIRS.has(name)) out.push(...sourceFiles(rel));
    } else if (/\.(tsx?|mjs|go)$/.test(name) && !/\.test\.tsx?$/.test(name) && !/_test\.go$/.test(name)) {
      out.push(rel);
    }
  }
  return out;
}

/** Whether a line is a comment line, in TypeScript, JavaScript or Go. */
function isComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/** A file's lines with every comment line blanked (so line numbers and multi-line calls survive). */
function codeLines(file: string): string[] {
  return readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .map((line) => (isComment(line) ? "" : line));
}

/** Every scanned file, relative to the root, with `/` separators. */
function scannedFiles(): string[] {
  return SCANNED.flatMap((dir) => sourceFiles(dir)).map((file) => file.split(path.sep).join("/"));
}

/**
 * The named constants that hold a plan name, across the scanned tree: name → the literals it holds. A
 * name holding two different plan names in two files is ambiguous, and {@link parse} refuses it.
 */
function planConstants(): Map<string, Set<string>> {
  const constants = new Map<string, Set<string>>();
  const add = (name: string, literal: string) => {
    const held = constants.get(name) ?? new Set<string>();
    held.add(literal);
    constants.set(name, held);
  };
  for (const file of scannedFiles()) {
    const go = file.endsWith(".go");
    let inConstBlock = false;
    for (const line of codeLines(file)) {
      if (go) {
        if (/^\s*const\s*\($/.test(line)) {
          inConstBlock = true;
          continue;
        }
        if (inConstBlock && /^\s*\)/.test(line)) {
          inConstBlock = false;
          continue;
        }
        const m = inConstBlock || /^\s*const\s/.test(line) ? line.match(GO_CONST) : null;
        if (m?.[1] && m[2]) add(m[1], m[2]);
      } else {
        const m = line.match(TS_CONST);
        if (m?.[1] && m[2]) add(m[1], m[2]);
      }
    }
  }
  return constants;
}

const PLAN_CONSTANTS = planConstants();

/** The comparison shapes through a plan constant, built from the constants found (none: match nothing). */
function constantMatchers(): { forward: RegExp; reversed: RegExp; drizzle: RegExp } {
  const names = PLAN_CONSTANTS.size > 0 ? [...PLAN_CONSTANTS.keys()].join("|") : "(?!)";
  return {
    forward: new RegExp(String.raw`(===|!==|==|!=)\s*(${names})\b(?![.(])`, "g"),
    reversed: new RegExp(String.raw`\b(${names})\s*(===|!==|==|!=)\s*(${OPERAND})`, "g"),
    drizzle: new RegExp(String.raw`\b(eq|ne)\(\s*(${OPERAND})\s*,\s*(${names})\s*\)`, "g"),
  };
}

const CONSTANT = constantMatchers();

/** The comparisons on one line of code (comment lines are already blank), as the inventory writes them. */
function comparisonsOn(line: string, go: boolean): string[] {
  if (!line) return [];
  const found: string[] = [];
  if (go) {
    for (const m of line.matchAll(GO_FORWARD)) {
      const operand = line.slice(0, m.index).match(LEFT_OPERAND)?.[0].trim() ?? "?";
      found.push(`${operand} ${m[1]} "${m[2]}"`);
    }
    for (const m of line.matchAll(GO_REVERSED)) found.push(`"${m[1]}" ${m[2]} ${m[3]}`);
  } else {
    for (const m of line.matchAll(FORWARD)) {
      const operand = line.slice(0, m.index).match(LEFT_OPERAND)?.[0].trim() ?? "?";
      found.push(`${operand} ${m[1]} "${m[2]}"`);
    }
    for (const m of line.matchAll(REVERSED)) found.push(`"${m[1]}" ${m[2]} ${m[3]}`);
    for (const m of line.matchAll(SQL)) found.push(`${m[1]} ${m[2]} '${m[3]}'`);
    for (const m of line.matchAll(SQL_IN)) {
      const items = [...(m[3] ?? "").matchAll(new RegExp(String.raw`'(${LITERALS})'`, "g"))].map((x) => `'${x[1]}'`);
      found.push(`${m[1]} ${(m[2] ?? "").toUpperCase().replace(/\s+/, " ")} (${items.join(", ")})`);
    }
  }
  for (const m of line.matchAll(CONSTANT.forward)) {
    const operand = line.slice(0, m.index).match(LEFT_OPERAND)?.[0].trim() ?? "?";
    found.push(`${operand} ${m[1]} ${m[2]}`);
  }
  for (const m of line.matchAll(CONSTANT.reversed)) found.push(`${m[1]} ${m[2]} ${m[3]}`);
  const c = line.match(CASE);
  if (c) found.push(`case "${c[1]}"`);
  return found;
}

/** The drizzle comparisons in a file's code, read over the whole text so a call split across lines is found. */
function drizzleComparisons(code: string): string[] {
  const found: string[] = [];
  const flat = (operand: string | undefined) => (operand ?? "").replace(/\s+/g, "");
  for (const m of code.matchAll(DRIZZLE)) found.push(`${m[1]}(${flat(m[2])}, "${m[3]}")`);
  for (const m of code.matchAll(CONSTANT.drizzle)) found.push(`${m[1]}(${flat(m[2])}, ${m[3]})`);
  for (const m of code.matchAll(DRIZZLE_LIST)) {
    const items = [...(m[3] ?? "").matchAll(new RegExp(String.raw`${Q}(${LITERALS})${Q}`, "g"))].map((x) => `"${x[1]}"`);
    if (items.length > 0) found.push(`${m[1]}(${flat(m[2])}, [${items.join(", ")}])`);
  }
  return found;
}

/** The scan: every file with at least one comparison, and its comparisons. */
function scan(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const file of scannedFiles()) {
    const go = file.endsWith(".go");
    const lines = codeLines(file);
    const found = lines.flatMap((line) => comparisonsOn(line, go));
    if (!go) found.push(...drizzleComparisons(lines.join("\n")));
    if (found.length > 0) result.set(file, found);
  }
  return result;
}

/** Per file, how many plan-name list literals and plan-keyed table entries it holds (not comparisons). */
function scanShapes(): { lists: Map<string, number>; keyed: Map<string, number> } {
  const lists = new Map<string, number>();
  const keyed = new Map<string, number>();
  for (const file of scannedFiles()) {
    const go = file.endsWith(".go");
    let l = 0;
    let k = 0;
    for (const line of codeLines(file)) {
      if (!line) continue;
      l += [...line.matchAll(go ? GO_LIST : LIST)].length;
      k += [...line.matchAll(KEYED)].length;
    }
    if (l > 0) lists.set(file, l);
    if (k > 0) keyed.set(file, k);
  }
  return { lists, keyed };
}

// ── the predicates ────────────────────────────────────────────────────────────────────────────

/** What a comparison tests, read from its text: equal (`===`) or not (`!==`) to one of `literals`. */
function parse(expr: string): { op: "===" | "!=="; literals: string[] } {
  const asCase = expr.match(/^case "(\w+)"$/);
  if (asCase) return { op: "===", literals: [asCase[1] ?? ""] };
  const drizzle = expr.match(/^(eq|ne)\(.*, "(\w+)"\)$/);
  if (drizzle) return { op: drizzle[1] === "ne" ? "!==" : "===", literals: [drizzle[2] ?? ""] };
  const list = expr.match(/^(inArray|notInArray)\(.*, \[(.*)\]\)$/);
  if (list) {
    const literals = [...(list[2] ?? "").matchAll(/"(\w+)"/g)].map((x) => x[1] ?? "");
    return { op: list[1] === "notInArray" ? "!==" : "===", literals };
  }
  const sqlIn = expr.match(/ (NOT IN|IN) \((.*)\)$/);
  if (sqlIn) {
    const literals = [...(sqlIn[2] ?? "").matchAll(/'(\w+)'/g)].map((x) => x[1] ?? "");
    return { op: sqlIn[1] === "NOT IN" ? "!==" : "===", literals };
  }
  const constant = expr.match(/^(?:(eq|ne)\(.*, ([A-Za-z_]\w*)\)|.* (===|!==|==|!=) ([A-Za-z_]\w*)|([A-Za-z_]\w*) (===|!==|==|!=) .*)$/);
  const constantName = constant?.[2] ?? constant?.[4] ?? constant?.[5];
  if (constant && constantName && PLAN_CONSTANTS.has(constantName)) {
    const held = [...(PLAN_CONSTANTS.get(constantName) ?? [])];
    if (held.length !== 1) throw new Error(`The constant ${constantName} holds ${held.length} plan names`);
    const op = constant[1] ?? constant[3] ?? constant[6] ?? "";
    return { op: op === "ne" || op.startsWith("!") ? "!==" : "===", literals: held };
  }
  const sql = expr.match(/ (=|<>|!=) '(\w+)'$/);
  if (sql) return { op: sql[1] === "=" ? "===" : "!==", literals: [sql[2] ?? ""] };
  const forward = expr.match(/(===|!==|==|!=) "(\w+)"$/);
  if (forward) return { op: forward[1]?.startsWith("!") ? "!==" : "===", literals: [forward[2] ?? ""] };
  const reversed = expr.match(/^"(\w+)" (===|!==|==|!=)/);
  if (reversed) return { op: reversed[2]?.startsWith("!") ? "!==" : "===", literals: [reversed[1] ?? ""] };
  throw new Error(`Cannot read the comparison "${expr}"`);
}

/** Whether a decision's comparisons are about AI tiers (else organization plans). */
function isAiDecision(d: Decision): boolean {
  return d.exprs.every((e) => parse(e).literals.every((l) => l.startsWith("ai_")));
}

/** A decision's answer for one plan or tier: its comparisons joined by `||`, as the source joins them. */
function answer(d: Decision, value: string): boolean {
  return d.exprs.some((e) => {
    const { op, literals } = parse(e);
    return op === "===" ? literals.includes(value) : !literals.includes(value);
  });
}

/** A plan's switches on sale now. */
function switchesOf(p: CatalogPlanId): PlanSwitches {
  return planSwitches(p).switches;
}

/** Whether a key is an organization-plan switch. */
function isPlanSwitch(key: string): key is PlanSwitchKey {
  return PLAN_SWITCH_KEYS.some((k) => k === key);
}

/** Whether a key is an AI-tier switch. */
function isAiSwitch(key: string): key is AiSwitchKey {
  return key === "ai.advisor" || key === "ai.deepReasoning";
}

/** The baseline of a feature for a plan, as a yes/no: a switch's value, or a limit above zero. */
function planBaseline(key: PlanSwitchKey | PlanLimitKey, p: CatalogPlanId): boolean {
  if (isPlanSwitch(key)) return switchesOf(p)[key];
  const limit = currentPlanCatalogVersion(p).limits[key];
  return limit === null || limit > 0;
}

// ── the tests ─────────────────────────────────────────────────────────────────────────────────

describe("plan-name comparisons: the scan reads each shape", () => {
  it("a comparison through a named plan constant, read as the literal it holds", () => {
    expect(PLAN_CONSTANTS.get("ENTERPRISE_PLAN")).toEqual(new Set(["enterprise"]));
    expect(comparisonsOn("  return row.plan === ENTERPRISE_PLAN ? 1 : 2;", false)).toEqual(["row.plan === ENTERPRISE_PLAN"]);
    expect(parse("row.plan === ENTERPRISE_PLAN")).toEqual({ op: "===", literals: ["enterprise"] });
    expect(parse("eq(t.plan, GUEST_PASS_PLAN)")).toEqual({ op: "===", literals: ["pro"] });
  });

  it("a drizzle sql template, and SQL IN / NOT IN", () => {
    const column = ["$", "{t.plan}"].join(""); // a template placeholder, written so it is not one here
    expect(comparisonsOn(`  .where(sql\`${column} = 'pro'\`)`, false)).toEqual([`${column} = 'pro'`]);
    expect(comparisonsOn("  WHERE b.plan IN ('pro', 'enterprise')", false)).toEqual(["b.plan IN ('pro', 'enterprise')"]);
    expect(comparisonsOn("  and ai_tier not in ('ai_plus')", false)).toEqual(["ai_tier NOT IN ('ai_plus')"]);
    expect(parse("b.plan IN ('pro', 'enterprise')")).toEqual({ op: "===", literals: ["pro", "enterprise"] });
    expect(parse("ai_tier NOT IN ('ai_plus')")).toEqual({ op: "!==", literals: ["ai_plus"] });
  });

  it("a drizzle call split across lines", () => {
    expect(drizzleComparisons('and(\n  eq(\n    ob.plan,\n    "pro"\n  ),\n)')).toEqual(['eq(ob.plan, "pro")']);
  });
});

describe("plan-name comparisons: the inventory", () => {
  const scanned = scan();

  it("lists exactly the files that compare a plan name", () => {
    expect([...scanned.keys()].sort()).toEqual(Object.keys(INVENTORY).sort());
  });

  it("lists exactly the comparisons each file makes", () => {
    for (const [file, decisions] of Object.entries(INVENTORY)) {
      const listed = decisions.flatMap((d) => d.exprs).sort();
      expect({ file, comparisons: [...(scanned.get(file) ?? [])].sort() }).toEqual({ file, comparisons: listed });
    }
  });

  it("reads every listed comparison", () => {
    for (const decisions of Object.values(INVENTORY)) {
      for (const d of decisions) for (const e of d.exprs) expect(() => parse(e)).not.toThrow();
    }
  });

  it("pins the count of each unproven class: it can only change in a diff that says so", () => {
    const counts: Record<UnprovenClass, number> = { plan: 0, display: 0, edition: 0 };
    for (const decisions of Object.values(INVENTORY)) {
      for (const d of decisions) if (d.class === "plan" || d.class === "display" || d.class === "edition") counts[d.class] += 1;
    }
    expect(counts).toEqual(UNPROVEN_COUNTS);
  });

  it("pins the plan-name lists and plan-keyed tables, file by file", () => {
    const shapes = scanShapes();
    expect(Object.fromEntries([...shapes.lists].sort())).toEqual(PLAN_LISTS);
    expect(Object.fromEntries([...shapes.keyed].sort())).toEqual(PLAN_KEYED_TABLES);
  });
});

describe("plan-name comparisons: each feature decision equals the versioned baseline", () => {
  const decisions = Object.entries(INVENTORY).flatMap(([file, ds]) => ds.map((d) => ({ file, d })));

  it("covers every feature decision with a proof", () => {
    expect(decisions.filter(({ d }) => d.class === "feature").length).toBeGreaterThan(0);
  });

  for (const { file, d } of decisions) {
    if (d.class !== "feature") continue;
    it(`${file}: ${d.exprs.join(" || ")} is ${d.polarity === "same" ? "" : "not "}${d.feature}`, () => {
      const key = d.feature;
      if (isAiSwitch(key)) {
        expect(isAiDecision(d)).toBe(true);
        for (const t of TIERS) {
          const expected = currentAiCatalogVersion(t).switches[key];
          expect({ tier: t, answer: answer(d, t) }).toEqual({ tier: t, answer: d.polarity === "same" ? expected : !expected });
        }
        return;
      }
      expect(isAiDecision(d)).toBe(false);
      for (const p of PLANS) {
        const expected = planBaseline(key, p);
        expect({ plan: p, answer: answer(d, p) }).toEqual({ plan: p, answer: d.polarity === "same" ? expected : !expected });
      }
    });
  }
});

describe("plan-name comparisons: each paid decision equals the catalog's paid flag", () => {
  for (const [file, ds] of Object.entries(INVENTORY)) {
    for (const d of ds) {
      if (d.class !== "paid") continue;
      it(`${file}: ${d.exprs.join(" || ")}`, () => {
        if (isAiDecision(d)) {
          for (const t of TIERS) {
            const expected = aiPlanMeta(t).paid;
            expect({ tier: t, answer: answer(d, t) }).toEqual({ tier: t, answer: d.polarity === "same" ? expected : !expected });
          }
          return;
        }
        for (const p of PLANS) {
          const expected = planMeta(p).paid;
          expect({ plan: p, answer: answer(d, p) }).toEqual({ plan: p, answer: d.polarity === "same" ? expected : !expected });
        }
      });
    }
  }
});

describe("the per-version switch tables", () => {
  it("publish the same version ids as the plan catalog, line by line", () => {
    for (const p of PLANS) {
      expect(PLAN_SWITCH_VERSIONS[p].map((v) => v.version)).toEqual(PLAN_CATALOG_VERSIONS[p].map((v) => v.version));
    }
    expect(Object.keys(AI_CATALOG_VERSIONS).sort()).toEqual([...TIERS].sort());
  });

  it("are exactly as published (written out by hand)", () => {
    const off = Object.fromEntries(PLAN_SWITCH_KEYS.map((k) => [k, false]));
    const metering = {
      "runner.overage": true,
      "jobs.unlimitedDaily": true,
      "scans.unlimitedDaily": true,
      "git.rescanOnPush": true,
    };
    expect(PLAN_SWITCH_VERSIONS.community).toEqual([{ version: "1", switches: off }]);
    expect(PLAN_SWITCH_VERSIONS.pro).toEqual([
      {
        version: "1",
        switches: {
          ...off,
          organizations: true,
          alerting: true,
          byoRunners: true,
          requireSecondFactor: true,
          ...metering,
        },
      },
    ]);
    expect(PLAN_SWITCH_VERSIONS.enterprise).toEqual([
      { version: "1", switches: Object.fromEntries(PLAN_SWITCH_KEYS.map((k) => [k, true])) },
    ]);
  });

  it("answer the newest known table of the SAME plan for a version this build does not know", () => {
    for (const p of PLANS) {
      expect(planSwitches(p, "999")).toEqual({ switches: switchesOf(p), version: "1", known: false });
      expect(planSwitches(p, "1")).toEqual({ switches: switchesOf(p), version: "1", known: true });
    }
  });

  it("every published version satisfies the registry's dependencies (enforced SSO needs SSO)", () => {
    expect(FEATURES.enforcedSso.dependsOn).toEqual(["sso"]);
    for (const p of PLANS) {
      for (const v of PLAN_SWITCH_VERSIONS[p]) {
        for (const key of PLAN_SWITCH_KEYS) {
          if (!v.switches[key]) continue;
          for (const dep of FEATURES[key].dependsOn) {
            if (!isPlanSwitch(dep)) continue;
            expect({ plan: p, version: v.version, key, dep, on: v.switches[dep] }).toEqual({
              plan: p,
              version: v.version,
              key,
              dep,
              on: true,
            });
          }
        }
      }
    }
  });
});
