// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE single open-core integration point. The AGPL core never imports `ee/`
// statically — this allowlisted file performs ONE tolerant, synchronous load of the
// enterprise package and registers its implementations; the seams (getPdp /
// getActiveScope / getAuthPlugins / getEntitlements) read them, falling back to
// community defaults when nothing is registered. The boundary-guard lint
// (scripts/check-ee-boundary.mjs) allowlists ONLY this file. See project 12.

import { createRequire } from "node:module";
import { requireFromWorkingDirectory } from "@/lib/enterprise-require";
import {
  parseAlethiaEdition,
  type ActivityExportPort,
  type ActivityExportPortProvider,
  type EnterpriseEditionReporter,
  type EnterpriseLicenseChecker,
  type EnterpriseEntrypoint,
  type EnterprisePackage,
  type CustomRolesPort,
  type IdentityGroupsPort,
  type IdentityGroupsPortProvider,
  type SignInPolicyDecision,
  type SignInPolicyPort,
  type SignInPolicyPortProvider,
  type SsoPort,
  type SsoPortProvider,
  type AdvancedAlertingPort,
} from "@alethia/enterprise-api";
import type { BetterAuthOptions } from "better-auth";
import type { EnterpriseAgentPolicy } from "@/lib/approvals/enterprise-policy";
import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { enforceDecision, recordActivity } from "@/lib/authz/activity";
import { checksFor, denyChecksFor } from "@/lib/authz/fga-mapping";
import { buildAuthorizationModel } from "@/lib/authz/fga-model";
import {
  expandGrant,
  grantScopeFromRow,
  hierarchyTuple,
  teamMemberTuple,
} from "@/lib/authz/fga-tuples";
import { listOrgResourceIds } from "@/lib/authz/resource-tables";
import { orgAc, orgRoles } from "@/lib/authz/org-access-control";
import { canOrgCreateTeams, canOrgInvite } from "@/lib/billing/collaboration";
import { syncOrgSeats } from "@/lib/billing/seats";
import { removalOwnerRefusal, roleChangeOwnerRefusal } from "@/lib/authz/active-owner";
import {
  ensureMemberGrant,
  inviterRefusal,
  isNonActiveMember,
  lacksActiveMembership,
  revokeMemberGrant,
} from "@/lib/authz/grants";
import { INSTANCE_TYPES } from "@/lib/authz/fga-hierarchy";
import { type MemberLifecycle, memberLifecycle } from "@/lib/authz/member-lifecycle";
import { rolePermissionKeys } from "@/lib/authz/role-permissions";
import type { TupleSync } from "@/lib/authz/tuple-sync";
import type { Entitlements, Pdp, ResolvedScope } from "@/lib/authz/types";
import { reportUnknownCatalogVersion, reportUnknownPlan } from "@/lib/billing/catalog-version-alert";
import { COMMUNITY_ENTITLEMENTS, planQuotas } from "@/lib/billing/plan";
import { getOrgPlanStanding } from "@/lib/billing/queries";
import { readLiveGrants } from "@/lib/entitlements/ledger";
import { getOpenFgaConfig, isOpenFgaEnabled } from "@/lib/config/openfga";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import { getServiceDb } from "@/lib/db";
import type { session } from "@/lib/db/schema";
import type { AlertEventContext } from "@/types/jsonb.types";
import { sendInviteEmail } from "@/lib/email/notify-email";
import { assertSafeUrl, safeDeliver } from "@/lib/net/ssrf-guard";
import { log } from "@/lib/observability/log";
import { issuerUrl, mintWorkloadToken, oidcIssuerConfigured } from "@/lib/oidc/issuer";
import { isMember } from "@/lib/platform/provision";
import { reservedOrgSlugRefusal } from "@/lib/routing";
import { orgSlugShapeRefusal } from "@repo/org-slug";
import {
  keepStoredNewOrgMarker,
  recordNewOrgCreated,
  stampNewOrgMetadata,
} from "@/lib/billing/pending-org-setup";

/**
 * Capabilities the core injects into the enterprise module. `ee/` queries through
 * `core.db` (raw SQL), uses `core.orgAc`/`core.orgRoles` so the organization plugin's
 * membership roles match the PDP, `core.ensureMemberGrant`/`core.revokeMemberGrant` to
 * sync membership → PDP grants, `core.sendInviteEmail` to send the invitation email,
 * and `core.fga` (the pure OpenFGA model/tuple helpers + config) so the ee/ engine +
 * tuple writer use core logic without importing core at runtime — only erased type
 * imports. Keeps the dependency direction clean.
 */
export interface CoreContext {
  db: ReturnType<typeof getServiceDb>;
  orgAc: typeof orgAc;
  orgRoles: typeof orgRoles;
  ensureMemberGrant: typeof ensureMemberGrant;
  revokeMemberGrant: typeof revokeMemberGrant;
  sendInviteEmail: typeof sendInviteEmail;
  /**
   * The pay-to-collaborate gate: whether an org may invite members (paid or
   * card-backed trial). Injected so the organization plugin's beforeCreateInvitation
   * hook can block invites on a card-less trial without ee/ importing core billing.
   */
  canOrgInvite: typeof canOrgInvite;
  /**
   * The Enterprise gate for team creation: whether an org may create teams. Injected so
   * the organization plugin's beforeCreateTeam hook can block team creation on a
   * non-Enterprise org without ee/ importing core billing. The hook passes the module's own
   * entitlement resolver as the second argument, so the gate reads the instance licence when
   * one grants and the org's billing record otherwise.
   */
  canOrgCreateTeams: typeof canOrgCreateTeams;
  /**
   * Why a slug is reserved (a console route / the marketing zone / a sibling app owns that path),
   * or null. Injected so the organization plugin's beforeCreateOrganization /
   * beforeUpdateOrganization hooks refuse a reserved slug SERVER-SIDE — the client checks were the
   * only enforcement, so a direct `/organization/create` with slug `docs` succeeded (#5445) — without
   * ee/ importing core's routing table.
   */
  reservedOrgSlugRefusal: typeof reservedOrgSlugRefusal;
  /**
   * Why a slug breaks the org-slug rule's shape (too long, or its characters), or null — the one
   * rule every console form checks (@repo/org-slug). Injected for the same two hooks, so a direct
   * `/organization/create` or `/organization/update` cannot store `-acme` or a 64-character slug
   * that every form refuses (#5509).
   */
  orgSlugShapeRefusal: typeof orgSlugShapeRefusal;
  /**
   * The paid create-a-team setup's two organization-create hooks (#5445): `stampMetadata` keeps the
   * marker that ties a new org to its charge only for the user who owns that charge's setup record
   * (and refuses a second org for one charge); `recordCreated` writes the new org onto that record;
   * `keepStoredMarker` makes an update carry the stored marker, never the request's. Injected so the organization plugin's create hooks can run them without ee/ importing core billing.
   */
  /**
   * Whether a user already holds a membership in an organization. Injected so the organization
   * plugin's `beforeAcceptInvitation` refuses an invitation accepted by an existing member with a
   * reason, instead of the raw unique violation the `member` index raises (#5445).
   */
  isOrgMember: typeof isMember;
  /**
   * Why a member role change would leave the org with no active owner, or null. Injected so the
   * organization plugin's `beforeUpdateMemberRole` refuses it (#5465) without ee/ importing core's
   * role reading or the database.
   */
  roleChangeOwnerRefusal: typeof roleChangeOwnerRefusal;
  /**
   * Why removing a member would leave the org with no active owner, or null. Injected so the
   * organization plugin's `beforeRemoveMember` refuses it (#5472).
   */
  removalOwnerRefusal: typeof removalOwnerRefusal;
  /**
   * Whether a user's member row in an org has a status other than `active`. Injected so the
   * organization plugin's `beforeCreateInvitation` refuses a suspended inviter (#5472).
   */
  isNonActiveMember: typeof isNonActiveMember;
  /**
   * Whether a user is not an active member of an org (a non-active row, or no row outside their
   * personal scope). Injected so the OpenFGA PDP denies such an actor before reading a tuple, the
   * rule `PostgresRbacPDP` applies in its own query (#5472).
   */
  lacksActiveMembership: typeof lacksActiveMembership;
  /**
   * Why an invitation may not be accepted because its inviter is no longer an active member, or
   * null. Injected so the organization plugin's `beforeAcceptInvitation` refuses it (#5472).
   */
  inviterRefusal: typeof inviterRefusal;
  newOrgSetup: {
    stampMetadata: typeof stampNewOrgMetadata;
    recordCreated: typeof recordNewOrgCreated;
    keepStoredMarker: typeof keepStoredNewOrgMarker;
  };
  /**
   * Reconciles an org's per-seat subscription quantity with its billable membership
   * (prorated). Injected so the organization plugin's member lifecycle hooks keep
   * Stripe seats in step without ee/ importing core billing.
   */
  syncOrgSeats: typeof syncOrgSeats;
  /**
   * Emits an alert event (best-effort, fire-and-forget) so ee/ membership hooks can
   * raise `system.member.*` alerts without importing core's alerting runtime — only
   * this core-provided method. Keeps the ee→core boundary clean.
   */
  emitAlertEvent: typeof emitAlertEventSafe;
  /**
   * Records an Activity-log entry (best-effort) so ee/ membership hooks can log
   * invites/removals/role-changes into the org Activity feed without importing core's
   * authz runtime — only this core-provided method.
   */
  recordActivity: typeof recordActivity;
  /**
   * The member lifecycle as the identity provider drives it (lib/authz/member-lifecycle.ts):
   * provisioning a member, suspending or reactivating one, removing one, putting one on or taking
   * one off a team, and setting a member role. Each is the path a person's change takes, with that
   * path's refusals; owners are immune and nobody is made an owner. OpenFGA is mirrored through
   * `TupleSync` inside core, so ee/ never writes a tuple.
   */
  members: MemberLifecycle;
  /** Seals secret fields under the instance keyring (lib/crypto/secrets.ts); re-sealed on rotation. */
  sealSecret: typeof encryptSecret;
  /** Opens an envelope {@link sealSecret} made, under whichever keyring key its kid names. */
  openSecret: typeof decryptSecret;
  /**
   * Checks a customer-supplied URL for outbound use (https, public addresses only) and resolves it
   * (lib/net/ssrf-guard.ts). Called when a destination is saved.
   */
  assertSafeUrl: typeof assertSafeUrl;
  /**
   * Sends one request to a customer-supplied URL through the same guard, every redirect re-checked,
   * and discards the body. Called when an event is delivered.
   */
  safeDeliver: typeof safeDeliver;
  /**
   * Alethia's own OIDC issuer (lib/oidc/issuer.ts): the keyless path the cloud connectors use, and
   * the one an audit stream to S3 assumes its role through. No long-lived key is stored.
   */
  oidcIssuer: {
    configured: typeof oidcIssuerConfigured;
    url: typeof issuerUrl;
    mintToken: typeof mintWorkloadToken;
  };
  /**
   * Emails every active owner of an organization a notice (an audit-stream state change, a SCIM
   * credential nearing its expiry), through the product email stream. Answers how many owners it
   * wrote to. A send that fails is logged and not counted, and the next owner is still written to.
   */
  emailOrgOwners: (organizationId: string, notice: OwnerNotice) => Promise<number>;
  /**
   * Hears every insert into the activity log, as the organization it belongs to (the
   * `authz_activity_log_notify_change_ins` trigger on the `alethia_change` channel). The audit-stream
   * worker's wake-up: a hint to look, never the event itself. Answers the removal.
   */
  onActivityAppended: (listener: (organizationId: string) => void) => () => void;
  /**
   * The console's supervised-loop registry (lib/observability/heartbeats.ts), so a module's
   * background worker (the audit-stream delivery worker) reports its last run, success and error to
   * /api/health like every other in-process loop, instead of running unsupervised. Both load the
   * registry when first called, so loading this file loads no logger.
   */
  loops: {
    /** Registers a loop and its interval, so /health shows it before its first tick. */
    register: (id: string, opts: { intervalMs: number; degradedMultiplier?: number }) => Promise<void>;
    /** Runs one tick under supervision; never throws, and answers undefined when the tick threw. */
    supervise: <T>(id: string, fn: () => Promise<T>) => Promise<T | undefined>;
  };
  /**
   * What the ee/ plan ladder (ee/src/entitlements/) decides from. Core states the facts and the
   * baseline; which capability switches a plan turns on is decided in ee/, never here.
   */
  plans: {
    /** The community baseline: every capability off. What an org with no plan in force holds. */
    community: Entitlements;
    /** A plan's metered allowances — the same table core's hosted metering reads. */
    quotas: typeof planQuotas;
    /** Raises the operator alert for a catalog version this build does not know. */
    unknownVersion?: typeof reportUnknownCatalogVersion;
    /** Raises the operator alert for a billing record whose plan is not a catalog line. */
    unknownPlan?: typeof reportUnknownPlan;
    /** An org's plan and whether it is in force, from its billing record (the hosted path). */
    standing: typeof getOrgPlanStanding;
    /** The entitlements-ledger grants in force for an org now (lib/entitlements/ledger.ts). */
    grants: typeof readLiveGrants;
  };
  fga: {
    buildModel: typeof buildAuthorizationModel;
    expandGrant: typeof expandGrant;
    /**
     * Narrows a raw `grants` row to the typed `GrantScope` `expandGrant` takes — or null when the
     * row resolves to nothing for its effect (under `EMPTY_SCOPE_DENIES = "the_whole_org"`, only
     * an ALLOW row can). Injected here rather than imported in ee/, on
     * the same seam as `expandGrant`, because the two must never be able to disagree: ee's tuple
     * writer decides where a grant's tuples LIVE and `expandGrant` decides what they ARE, and if
     * those two read the scope separately a revoke deletes from an object the write never touched.
     *
     * It applies `targetForEffect` (lib/authz/grant-scope.ts), the one predicate both PDP engines
     * answer "what does this row scope to?" with — effect-aware because an allow row is asked what
     * it CONFERS and a deny row what it EXCLUDES (see `EMPTY_SCOPE_DENIES`).
     */
    grantScopeFromRow: typeof grantScopeFromRow;
    hierarchyTuple: typeof hierarchyTuple;
    teamMemberTuple: typeof teamMemberTuple;
    rolePermissionKeys: typeof rolePermissionKeys;
    checksFor: typeof checksFor;
    denyChecksFor: typeof denyChecksFor;
    enforceDecision: typeof enforceDecision;
    listOrgResourceIds: typeof listOrgResourceIds;
    /**
     * The resource kinds with their own per-instance FGA object (each carries a `parent` tuple to
     * its org). The tuple writer reads them to find which of a user's tuples live in one org.
     */
    instanceTypes: typeof INSTANCE_TYPES;
    isEnabled: typeof isOpenFgaEnabled;
    getConfig: typeof getOpenFgaConfig;
  };
}

/**
 * What the enterprise package registers. It extends the edition reporter, so the module may carry
 * the optional `instanceEdition()` member: its report of the instance licence, the capabilities
 * that licence grants and its own modules, which `lib/edition/instance-edition.ts` reads and
 * validates. A module without the member reports nothing. It may also carry `checkLicense()`, which
 * verifies a license an operator pasted into the console and stores nothing (lib/license/check.ts).
 *
 * It also extends the capability ports of `@alethia/enterprise-api`: `sso` is the single sign-on
 * administration port, whose every operation decides the `sso` entitlement inside the module, and
 * `activityExport` is the activity log export port, whose every operation decides the
 * `activityExport` entitlement inside the module.
 */
export interface EnterpriseModule
  extends EnterpriseEditionReporter,
    EnterpriseLicenseChecker,
    SsoPortProvider,
    ActivityExportPortProvider,
    IdentityGroupsPortProvider,
    SignInPolicyPortProvider {
  /** Engine override (e.g. OpenFgaPdp). Community uses the default PostgresRbacPDP. */
  pdp?: Pdp;
  /**
   * The advanced alerting capability port (`AdvancedAlertingPortProvider` in
   * `@alethia/enterprise-api`): builds security-event (`authz.*`) alerts and decides the
   * `advancedAlerting` entitlement inside the module before core's pipeline delivers one. Absent =
   * security events raise no alert (lib/alerts/security-events.ts).
   */
  advancedAlerting?: AdvancedAlertingPort;
  /** OpenFGA dual-write writer. Community = absent → the seam's no-op. */
  tupleSync?: TupleSync;
  /**
   * Resolves a user's active tenancy scope (multi-org). `activeOrgId` is the org the
   * session selected (validate membership before honoring it); fall back to the
   * user's primary org, then the personal org. Community = personal org.
   */
  resolveScope?: (userId: string, activeOrgId?: string) => Promise<ResolvedScope>;
  /** Extra Better Auth plugins (organization, SSO). Community = none. */
  authPlugins?: NonNullable<BetterAuthOptions["plugins"]>;
  /**
   * Feature entitlements for an org, resolved per-org (async) when the scope is
   * built: a signed license / dev flag grants instance-wide (self-managed); else the
   * ee/ plan ladder decides from the org's billing record (hosted). This is the ONE
   * entitlement decision the console reads; community (no ee/) = all-off baseline.
   */
  resolveEntitlements?: (orgId: string) => Promise<Entitlements>;
  /**
   * The enterprise agent-policy toggles (agent surface §4.9: a different approver, the OAuth client
   * allow-list), read by the approval engine through lib/approvals/enterprise-policy.ts. Community
   * (absent) = core's answers: the click is the approval, any client, self-approval allowed.
   */
  agentPolicy?: EnterpriseAgentPolicy;
  /**
   * The custom roles port: creating and rewriting an organization's custom roles, each operation
   * deciding the `customRoles` entitlement inside the module. Community (absent) = no custom role
   * can be authored. Evaluating a role is not part of it: the PDP reads every role, custom or built
   * in, in every edition. Neither is narrowing one — deleting it, or removing permissions from it —
   * which core does on any plan (lib/authz/custom-role-store.ts).
   */
  customRoles?: CustomRolesPort;
  /**
   * The sign-in policy gate (editions identity spec §6): what a session must do before it acts in
   * an organization — enforced SSO, a second factor, or signing in again. Evaluated when a request
   * enters an org and on every use of a CLI credential, by the session that approved it. Present
   * only when a module provides a part of it; absent (community, or no identity module built) =
   * every session may act, which is today's behaviour. The personal org is never gated.
   */
  signInPolicyGate?: SignInPolicyGate;
  /**
   * Starts every module's background loop (the audit-stream delivery worker) and answers how to stop
   * them. Called once per process by {@link startEnterpriseWorkers}.
   */
  startWorkers?: () => EnterpriseWorkersStop;
}

/** A notice emailed to an organization's owners: its title, and the sentences under it. */
export interface OwnerNotice {
  title: string;
  summary: string;
  /**
   * A console link the owner can follow, if there is one. A path (`/acme/~/settings/sso`) is resolved
   * against the console's own origin, so a background worker with no request can still link a page.
   */
  link?: string;
}

/** `link` as an absolute URL: a path is resolved against the console's public origin, read only then. */
function absoluteConsoleLink(link: string | undefined, origin: () => string): string | undefined {
  if (!link || !link.startsWith("/") || link.startsWith("//")) return link;
  return `${origin().replace(/\/+$/, "")}${link}`;
}

/**
 * The facts about one session the sign-in policy gate decides from: how it signed in, what it
 * proved and when it was last active (the `session` columns of the editions migration). A column
 * that is NULL — a session from before the migration — is non-compliant for every policy that
 * reads it.
 */
export type SignInPolicySession = Pick<
  typeof session.$inferSelect,
  | "id"
  | "userId"
  | "createdAt"
  | "signInMethod"
  | "signInProvider"
  | "ssoProviderId"
  | "idpMfaAsserted"
  | "secondFactorVerifiedAt"
  | "secondFactorKind"
  | "lastActiveAt"
>;

/** The gate: what `session` must do before it acts in organization `organizationId`. */
export type SignInPolicyGate = (
  session: SignInPolicySession,
  organizationId: string,
) => Promise<SignInPolicyDecision>;

/** Stops every background loop {@link EnterpriseModule.startWorkers} started. */
export type EnterpriseWorkersStop = () => Promise<void>;

/** `@alethia/ee`'s entry point: receives core capabilities, returns its module. */
export type EnterpriseRegister = EnterpriseEntrypoint<
  CoreContext,
  EnterpriseModule
>;

/**
 * What the one-time load decided. Recorded as an OUTCOME, not a boolean (#6149, R2): the old
 * boolean was latched before the attempt, so a `register()` that threw once left every later
 * `getEnterprise()` answering null — the community edition — in a process configured as enterprise,
 * and `currentActor()` then served every org address from the personal scope with a 200.
 */
export type EditionState =
  | { kind: "community"; reason: "configured" | "not-installed" }
  | { kind: "enterprise" }
  | { kind: "failed"; error: unknown };

let registered: EnterpriseModule | null = null;
let state: EditionState | null = null;

/** Whether an unknown error is Node's missing-module error for the optional package. */
function isMissingEnterprisePackage(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  const normalizedMessage = error.message.replaceAll("\\", "/");
  return (
    code === "MODULE_NOT_FOUND" &&
    (normalizedMessage.includes("'@alethia/ee'") ||
      normalizedMessage.includes('"@alethia/ee"') ||
      normalizedMessage.includes("Cannot find module @alethia/ee") ||
      normalizedMessage.includes("/@alethia/ee/dist/index.js"))
  );
}

/** Validate the intentionally dynamic module before invoking its entry point. */
function isEnterprisePackage(
  value: unknown,
): value is EnterprisePackage<CoreContext, EnterpriseModule> {
  return (
    typeof value === "object" &&
    value !== null &&
    "register" in value &&
    typeof value.register === "function"
  );
}

/**
 * One-time, tolerant, SYNCHRONOUS load of the enterprise package. Synchronous so the
 * enterprise auth plugins are available when lib/auth/index.ts builds betterAuth()
 * at module-eval (getAuthPlugins → getEnterprise → here). Community: `@alethia/ee` is
 * not installed → require throws → `registered` stays null → seams keep their
 * defaults. The specifier is held in a variable so the bundler can't statically
 * resolve (and fail to find) it in a community build.
 */
function loadEnterprise(): void {
  if (state) return;
  const edition = parseAlethiaEdition(process.env.ALETHIA_EDITION);
  if (edition === "community") {
    registered = null;
    state = { kind: "community", reason: "configured" };
    return;
  }
  const pkg = "@alethia/ee";
  try {
    let mod: unknown;
    try {
      mod = createRequire(import.meta.url)(pkg);
    } catch (error) {
      if (!isMissingEnterprisePackage(error)) throw error;
      mod = requireFromWorkingDirectory(pkg);
      if (mod === undefined) throw error;
    }
    if (!isEnterprisePackage(mod)) {
      throw new Error("@alethia/ee does not export register(core).");
    }
    registered = mod.register({
      db: getServiceDb(),
      orgAc,
      orgRoles,
      ensureMemberGrant,
      revokeMemberGrant,
      sendInviteEmail,
      canOrgInvite,
      canOrgCreateTeams,
      reservedOrgSlugRefusal,
      orgSlugShapeRefusal,
      isOrgMember: isMember,
      roleChangeOwnerRefusal,
      removalOwnerRefusal,
      isNonActiveMember,
      lacksActiveMembership,
      inviterRefusal,
      newOrgSetup: {
        stampMetadata: stampNewOrgMetadata,
        recordCreated: recordNewOrgCreated,
        keepStoredMarker: keepStoredNewOrgMarker,
      },
      syncOrgSeats,
      emitAlertEvent: emitAlertEventSafe,
      recordActivity,
      members: memberLifecycle,
      // Each is wrapped, so the module it comes from is read only when the enterprise module calls
      // it: a test that mocks one of those modules without this member still loads the edition.
      sealSecret: (fields) => encryptSecret(fields),
      openSecret: (envelope) => decryptSecret(envelope),
      assertSafeUrl: (url) => assertSafeUrl(url),
      safeDeliver: (url, init) => safeDeliver(url, init),
      oidcIssuer: {
        configured: () => oidcIssuerConfigured(),
        url: () => issuerUrl(),
        mintToken: (request) => mintWorkloadToken(request),
      },
      emailOrgOwners,
      onActivityAppended,
      loops: {
        register: async (id, opts) => {
          (await import("@/lib/observability/heartbeats")).registerLoop(id, opts);
        },
        supervise: async (id, fn) => (await import("@/lib/observability/heartbeats")).superviseLoop(id, fn),
      },
      plans: {
        community: COMMUNITY_ENTITLEMENTS,
        quotas: planQuotas,
        unknownVersion: reportUnknownCatalogVersion,
        unknownPlan: reportUnknownPlan,
        standing: getOrgPlanStanding,
        grants: readLiveGrants,
      },
      fga: {
        buildModel: buildAuthorizationModel,
        expandGrant,
        grantScopeFromRow,
        hierarchyTuple,
        teamMemberTuple,
        rolePermissionKeys,
        checksFor,
        denyChecksFor,
        enforceDecision,
        listOrgResourceIds,
        instanceTypes: INSTANCE_TYPES,
        isEnabled: isOpenFgaEnabled,
        getConfig: getOpenFgaConfig,
      },
    });
    state = { kind: "enterprise" };
  } catch (error) {
    if (edition !== "enterprise" && isMissingEnterprisePackage(error)) {
      // `auto` concluding "community" is a legitimate answer for an AGPL install, but it is also
      // what a resolution failure looks like (F049) — so it is SAID, once per process, rather than
      // left for a scope collapse three layers up to reveal.
      console.warn(
        "[enterprise] ALETHIA_EDITION is unset (auto) and @alethia/ee could not be resolved — " +
          "running as the community edition. Set ALETHIA_EDITION explicitly to make this a decision.",
      );
      registered = null;
      state = { kind: "community", reason: "not-installed" };
      return;
    }
    registered = null;
    state = { kind: "failed", error };
    throw error;
  }
}

/** Explicit registration hook (tests / non-bundler hosts). Marks load complete. */
export function registerEnterprise(mod: EnterpriseModule): void {
  registered = mod;
  state = { kind: "enterprise" };
}

/**
 * The edition this process decided on, loading it on first call. Unlike {@link getEnterprise} this
 * does not throw for a failed load: it reports it, so a caller can name the misconfiguration.
 */
export function editionState(): EditionState {
  if (!state) {
    try {
      loadEnterprise();
    } catch {
      // Recorded in `state` as `failed`; reported to the caller rather than thrown here.
    }
  }
  return state ?? { kind: "failed", error: new Error("edition load did not record an outcome") };
}

/** The registered enterprise module, or null in a community build. */
export function getEnterprise(): EnterpriseModule | null {
  if (!state) loadEnterprise();
  // A failed load is rethrown on EVERY call, never degraded to community after the first (R2).
  if (state?.kind === "failed") throw state.error;
  return registered;
}

/**
 * The custom roles port, or null when no enterprise module provides it (the community edition, or a
 * module without the capability). Callers answer null with the same refusal they give an
 * organization without the entitlement.
 */
export function getCustomRolesPort(): CustomRolesPort | null {
  return getEnterprise()?.customRoles ?? null;
}

/**
 * The advanced alerting port, or null when no enterprise module provides it (the community
 * edition, or a module without the capability). Core answers null by raising no security alert,
 * which is what an organization without the entitlement gets.
 */
export function getAdvancedAlertingPort(): AdvancedAlertingPort | null {
  return getEnterprise()?.advancedAlerting ?? null;
}

/**
 * The single sign-on administration port, or null when no enterprise module provides it (the
 * community edition, or a module without the capability). Callers answer null with the same
 * refusal they give an organization without the entitlement.
 */
export function getSsoPort(): SsoPort | null {
  return getEnterprise()?.sso ?? null;
}

/**
 * The activity log export port, or null when no enterprise module provides it (the community
 * edition, or a module without the capability). Callers answer null with the same refusal they give
 * an organization without the entitlement.
 */
export function getActivityExportPort(): ActivityExportPort | null {
  return getEnterprise()?.activityExport ?? null;
}

/**
 * The identity group port, or null when no enterprise module provides it (the community edition,
 * or no group-mapping module built). Core answers null as "no team is managed by an identity
 * provider", so every roster stays editable by hand.
 */
export function getIdentityGroupsPort(): IdentityGroupsPort | null {
  return getEnterprise()?.identityGroups ?? null;
}

/**
 * The sign-in policy port, or null when no enterprise module provides it (the community edition).
 * Core answers null as the plan refusal: there is no second-factor or session-lifetime policy to
 * change.
 */
export function getSignInPolicyPort(): SignInPolicyPort | null {
  return getEnterprise()?.signInPolicy ?? null;
}

/**
 * The sign-in policy gate, or null when no enterprise module provides one. Core answers null by
 * letting every session act, which is what an organization with no policy gets.
 */
export function getSignInPolicyGate(): SignInPolicyGate | null {
  return getEnterprise()?.signInPolicyGate ?? null;
}

let workersStop: EnterpriseWorkersStop | null = null;

/**
 * Starts the enterprise module's background loops, once per process (instrumentation.ts calls it at
 * boot), and answers how to stop them. The community edition has none, and neither has an
 * enterprise module whose modules start none. A second call answers the first call's stop.
 */
export function startEnterpriseWorkers(): EnterpriseWorkersStop {
  if (workersStop) return workersStop;
  const start = getEnterprise()?.startWorkers;
  workersStop = start ? start() : async () => {};
  return workersStop;
}

/** The `alethia_change` topic the activity log's insert trigger notifies on. */
const ACTIVITY_TOPIC = "activity";

/**
 * Hears every insert into the activity log, as its organization (see `CoreContext.onActivityAppended`).
 * The transport is imported when first subscribed to, so loading this file opens no connection.
 */
function onActivityAppended(listener: (organizationId: string) => void): () => void {
  let stopped = false;
  let untap: (() => void) | null = null;
  void import("@/lib/realtime").then(({ getChangeTransport }) => {
    if (stopped) return;
    untap = getChangeTransport().tap((value) => {
      if (value.kind === "change" && value.t === ACTIVITY_TOPIC && value.o !== null) listener(value.o);
    });
  });
  return () => {
    stopped = true;
    untap?.();
  };
}

/**
 * Emails every active owner of `organizationId` the notice (see `CoreContext.emailOrgOwners`), with
 * the alert email template. The email modules are imported when first used.
 */
export async function emailOrgOwners(organizationId: string, notice: OwnerNotice): Promise<number> {
  const [{ activeOwnerEmails }, { getEmailConfig }, { sendGuardedEmail }, { AlertEmail }, { getAuthConfig }] = await Promise.all([
    import("@/lib/authz/member-lifecycle"),
    import("@repo/email/config"),
    import("@/lib/email/guard"),
    import("@/emails/alert"),
    import("@/lib/config/auth"),
  ]);
  const { from, configSet } = getEmailConfig();
  const context: AlertEventContext = {
    title: notice.title,
    summary: notice.summary,
    severity: "warning",
    link: absoluteConsoleLink(notice.link, () => getAuthConfig().baseURL),
  };
  let sent = 0;
  for (const to of await activeOwnerEmails(organizationId)) {
    try {
      await sendGuardedEmail({
        from: from.general,
        configurationSetName: configSet.general,
        to,
        subject: `[Alethia] ${notice.title}`,
        react: AlertEmail({ context, eventLabel: notice.title }),
      });
      sent++;
    } catch (err) {
      log.error("[enterprise] could not email an owner of an organization", {
        err,
        org_id: organizationId,
      });
    }
  }
  return sent;
}
