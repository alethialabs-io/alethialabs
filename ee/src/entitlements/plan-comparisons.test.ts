// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The characterization of every plan-name comparison in the console and ee/, against the catalog
// versions and the per-version switch tables.
//
// The entitlements ledger replaces "compare the plan's name" with "read the feature". Before any call
// site moves, this file pins what each one answers today and proves the versioned baseline answers
// the same, for every plan and AI tier:
//
//  1. INVENTORY. The source is scanned for `x === "<plan or tier>"`, `x !== "<plan or tier>"`, the
//     reversed forms and `case "<plan or tier>":`, outside comments and tests. Every comparison found
//     must be listed in `INVENTORY` below, in its file, and every listed one must still be there. A new
//     comparison fails here until it is classified, so the count is enumerated, not estimated.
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
  PLAN_CATALOG_VERSIONS,
  PLAN_SWITCH_KEYS,
  type PlanLimitKey,
  type PlanSwitchKey,
  planMeta,
} from "../../../packages/plan-catalog/src/index";
import { PLAN_SWITCH_VERSIONS, type PlanSwitches, planSwitches } from "./versions";

/** The repository root, from ee/src/entitlements. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Where plan names are compared: the console's runtime code and the enterprise module. */
const SCANNED = ["apps/console/lib", "apps/console/app", "apps/console/components", "ee/src"];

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
  | { readonly exprs: readonly string[]; readonly class: "plan" | "display" | "edition"; readonly why: string };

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
  "apps/console/app/(public)/onboarding/onboarding.wizard.ts": [
    plan('values.plan !== "pro"', "the plan chosen in onboarding"),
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
  "apps/console/components/auth/onboarding-form.tsx": [
    plan('values.plan === "pro"', "the plan chosen in onboarding"),
    plan('values.plan === "pro"', "the plan chosen in onboarding"),
    plan('variables.plan === "pro"', "the plan chosen in onboarding"),
    plan('restoredPlan === "pro"', "the plan chosen in onboarding"),
    plan('plan === "pro"', "the plan chosen in onboarding"),
    plan('plan === "pro"', "the plan chosen in onboarding"),
    display('value === "community"', "a radio option"),
    display('value === "pro"', "a radio option"),
  ],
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
    paid('summary.plan === "community"', "inverse"),
    display('layout?.planCard === "enterprise"', "a layout choice"),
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
    feature('(billing?.plan ?? "community") !== "community"', "scans.unlimitedDaily", "same"),
  ],
  "apps/console/lib/test-org/operations.ts": [
    paid('target.plan === "community"', "inverse"),
    paid('target.aiTier === "ai_free"', "inverse"),
  ],
  "apps/console/lib/test-org/presets.ts": [plan('plan !== "pro"', "Pro is billed per seat")],
};

// ── the scan ──────────────────────────────────────────────────────────────────────────────────

const LITERALS = "community|pro|enterprise|ai_free|ai_plus|ai_max";
const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const CALL = String.raw`\((?:[^()]|\([^()]*\))*\)`;
/** An operand: a property chain with calls (`a?.b.c(d)`), or one parenthesised expression. */
const OPERAND = String.raw`(?:${IDENT}(?:${CALL})?(?:\??\.${IDENT}(?:${CALL})?)*|${CALL})`;
const FORWARD = new RegExp(String.raw`(===|!==)\s*"(${LITERALS})"`, "g");
const LEFT_OPERAND = new RegExp(String.raw`${OPERAND}\s*$`);
const REVERSED = new RegExp(String.raw`"(${LITERALS})"\s*(===|!==)\s*(${OPERAND})`, "g");
const CASE = new RegExp(String.raw`^\s*case "(${LITERALS})":`);

/** Every non-test TypeScript source file under `dir`, relative to the repository root. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) {
      if (name !== "node_modules") out.push(...sourceFiles(rel));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(rel);
    }
  }
  return out;
}

/** The plan-name comparisons on one line of code, as `operand op "literal"` or `case "literal"`. */
function comparisonsOn(line: string): string[] {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return [];
  const found: string[] = [];
  for (const m of line.matchAll(FORWARD)) {
    const operand = line.slice(0, m.index).match(LEFT_OPERAND)?.[0].trim() ?? "?";
    found.push(`${operand} ${m[1]} "${m[2]}"`);
  }
  for (const m of line.matchAll(REVERSED)) found.push(`"${m[1]}" ${m[2]} ${m[3]}`);
  const c = line.match(CASE);
  if (c) found.push(`case "${c[1]}"`);
  return found;
}

/** The scan: every file with at least one comparison, and its comparisons in source order. */
function scan(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const dir of SCANNED) {
    for (const file of sourceFiles(dir)) {
      const found = readFileSync(path.join(ROOT, file), "utf8").split("\n").flatMap(comparisonsOn);
      if (found.length > 0) result.set(file.split(path.sep).join("/"), found);
    }
  }
  return result;
}

// ── the predicates ────────────────────────────────────────────────────────────────────────────

/** What a comparison tests, read from its text: `op` against `literal`. */
function parse(expr: string): { op: "===" | "!=="; literal: string } {
  const asCase = expr.match(/^case "(\w+)"$/);
  if (asCase) return { op: "===", literal: asCase[1] ?? "" };
  const forward = expr.match(/(===|!==) "(\w+)"$/);
  if (forward) return { op: forward[1] === "!==" ? "!==" : "===", literal: forward[2] ?? "" };
  const reversed = expr.match(/^"(\w+)" (===|!==)/);
  if (reversed) return { op: reversed[2] === "!==" ? "!==" : "===", literal: reversed[1] ?? "" };
  throw new Error(`Cannot read the comparison "${expr}"`);
}

/** Whether a decision's comparisons are about AI tiers (else organization plans). */
function isAiDecision(d: Decision): boolean {
  return d.exprs.every((e) => parse(e).literal.startsWith("ai_"));
}

/** A decision's answer for one plan or tier: its comparisons joined by `||`, as the source joins them. */
function answer(d: Decision, value: string): boolean {
  return d.exprs.some((e) => {
    const { op, literal } = parse(e);
    return op === "===" ? value === literal : value !== literal;
  });
}

/** A plan's switches on sale now. */
function switchesOf(p: CatalogPlanId): PlanSwitches {
  const switches = planSwitches(p);
  if (!switches) throw new Error(`No switch table for ${p}`);
  return switches;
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

  it("answer null for a version this build does not know", () => {
    expect(planSwitches("pro", "999")).toBeNull();
    expect(planSwitches("pro", "1")).toBe(switchesOf("pro"));
  });
});
