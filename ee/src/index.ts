// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Alethia Enterprise Edition entry point. `register(core)` runs once at app boot
// (via the core's allowlisted lib/enterprise.ts loader); it receives core
// capabilities and returns the implementations the seams consult. Only TYPE imports
// from core (`@/...`) are used (erased at compile time) — runtime data access goes
// through `core.db`, so this package never imports core runtime internals.

import {
  type EnterpriseEditionReport,
  type LicenseCheckReport,
  type EnterpriseEntrypoint,
  GROUP_RECONCILE_UNCHANGED,
  type IdentityGroupsPort,
  type LicenseState,
  SIGN_IN_POLICY_OK,
} from "@alethia/enterprise-api";
import { sso } from "@better-auth/sso";
import { OpenFgaClient } from "@openfga/sdk";
import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins/organization";
import type { Entitlements, ResolvedScope } from "@/lib/authz/types";
import type {
  CoreContext,
  EnterpriseModule,
  EnterpriseWorkersStop,
  SignInPolicyGate,
} from "@/lib/enterprise";
import { activityExportPort } from "./activity-export";
import { agentPolicy } from "./agent-policy";
import { feature as auditStream } from "./audit-stream";
import { feature as enforcedSso } from "./enforced-sso";
import type {
  EnterpriseFeature,
  EnterpriseFeatureContext,
  JitPredicate,
  SsoSignInListener,
} from "./feature";
import { feature as groupMapping } from "./group-mapping";
import { feature as scim } from "./scim";
import { feature as sessionPolicy } from "./session-policy";
import { type PlanLadderInputs, planEntitlements, resolveOrgEntitlements } from "./entitlements";
import { customRolesPort } from "./custom-roles";
import { FgaTupleSync } from "./fga-tuple-sync";
import { advancedAlertingPort } from "./advanced-alerting";
import {
  graceEndsAt,
  type InstanceLicense,
  licenseGrants,
  licenseState,
  resolveInstanceLicense,
} from "./license";
import { checkLicenseToken } from "./license-check";
import { OpenFgaPdp } from "./openfga-pdp";
import { newOrgSetupHooks } from "./new-org-setup-hooks";
import { orgSlugHooks } from "./org-slug-hooks";
import { resolveActiveScope } from "./scope";
import { ssoProviderCapPlugin } from "./sso-provider-cap";
import { SSO_DOMAIN_TOKEN_PREFIX, ssoEntitlementGuardPlugin, ssoPort } from "./sso-ports";
import {
  SSO_PROVISIONED_ROLE,
  SsoSignInCapture,
  ssoProvisioningPlugin,
} from "./sso-provisioning";

export type { EnterpriseFeature, EnterpriseFeatureContext } from "./feature";

/** One OpenFGA client when configured (shared by the engine + the dual-write writer). */
function buildFgaClient(core: CoreContext): OpenFgaClient | null {
  if (!core.fga.isEnabled()) return null;
  const cfg = core.fga.getConfig();
  return new OpenFgaClient({
    apiUrl: cfg.apiUrl,
    storeId: cfg.storeId,
    authorizationModelId: cfg.modelId,
  });
}

/**
 * The entitlements the instance licence grants to every organization at `now`, or null when it
 * grants none. It grants only when the licence verified and its state at `now` is one that grants
 * (`active`, `expiring` or `grace`; see ./license `licenseState`). Every other state is null, so
 * the caller falls back to what the organization's own plan gives it. A licence that names its
 * entitlements grants exactly those; one that names none grants the enterprise plan's, from the
 * one ladder in ./entitlements.
 */
export function licensedEntitlements(
  instance: InstanceLicense,
  now: Date,
  plans: PlanLadderInputs,
): Entitlements | null {
  if (instance.license === undefined || !licenseGrants(licenseState(instance, now, true))) return null;
  return instance.license.entitlements ?? planEntitlements("enterprise", plans);
}

/** The names of the capability switches that are on in a set of entitlements. Quotas are not switches. */
function capabilityNames(entitlements: Entitlements): string[] {
  const entries: [string, unknown][] = Object.entries(entitlements);
  return entries.filter(([, value]) => value === true).map(([name]) => name);
}

/** An instant in Unix seconds as an ISO 8601 string, or null when there is none. */
function isoInstant(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

/**
 * The report this package makes about the instance it is loaded into: the state of the instance
 * licence at `now`, the capabilities that licence grants, and every module of
 * {@link ENTERPRISE_FEATURES} with whether it is built.
 *
 * The state is ./license `licenseState` at `now`. The capabilities are listed exactly when
 * {@link licensedEntitlements} grants, and the list is empty in every other state — the report and
 * the entitlement resolver decide from the same function, so they cannot disagree. A licence that
 * is installed and was not verified is `invalid`; no installed licence is `none`.
 *
 * @param instance the resolved instance licence
 * @param features the module registry to report
 * @param now the instant the licence's end is compared against
 * @param licenseInstalled whether the operator installed a licence at all
 * @param plans what the plan ladder composes the licence's default grant from
 */
export function editionReport(
  instance: InstanceLicense,
  features: readonly EnterpriseFeature[],
  now: Date,
  licenseInstalled: boolean,
  plans: PlanLadderInputs,
): EnterpriseEditionReport {
  const state: LicenseState = licenseState(instance, now, licenseInstalled);
  const granted = licensedEntitlements(instance, now, plans);
  // The claims of a licence are named only when it was verified; an unverified one names nothing.
  const license = instance.verified ? instance.license : undefined;
  return {
    license: {
      state,
      subject: license?.subject ?? null,
      tier: license?.tier ?? null,
      expiresAt: isoInstant(license?.expiresAt),
      graceEndsAt: isoInstant(license ? graceEndsAt(license) : null),
    },
    capabilities: granted === null ? [] : capabilityNames(granted),
    features: features.map(({ id, built }) => ({ id, built })),
  };
}

/**
 * Every enterprise module, in registration order. A module that is not built yet holds its place
 * with the `notBuilt(...)` entry its own directory exports (./feature). The unit that builds it
 * changes that entry inside its own directory; neither this list nor `register` below changes.
 */
export const ENTERPRISE_FEATURES: readonly EnterpriseFeature[] = [
  // Access for a member who arrives through single sign-on, and the sign-in fan-out to the identity
  // modules' listeners (./sso-provisioning).
  {
    id: "sso-provisioning",
    built: true,
    authPlugins: (core, ctx) => [ssoProvisioningPlugin(core, ssoSignInFanOut(ctx))],
  },
  // Enforced single sign-on — ee/src/enforced-sso/
  enforcedSso,
  // Identity-provider group to role mapping — ee/src/group-mapping/
  groupMapping,
  // SCIM provisioning — ee/src/scim/
  scim,
  // Audit-log streaming — ee/src/audit-stream/
  auditStream,
  // Second factor and session policy — ee/src/session-policy/
  sessionPolicy,
  // Agent policy: a different approver and the OAuth client allow-list (./agent-policy).
  {
    id: "agent-policy",
    built: true,
    authPlugins: () => [],
    agentPolicy,
  },
];

/**
 * The one claims capture of this process: the SSO plugin's `provisionUser` callback records into it
 * and ./sso-provisioning's after-hook takes from it (see `SsoSignInCapture`).
 */
const ssoSignInCapture = new SsoSignInCapture();

/** The sign-in listeners of every module that provides one, in registry order. */
function ssoSignInListeners(
  features: readonly EnterpriseFeature[],
  ctx: EnterpriseFeatureContext,
): SsoSignInListener[] {
  return features.flatMap((feature) => (feature.onSsoSignIn ? [feature.onSsoSignIn(ctx)] : []));
}

/**
 * The just-in-time predicate of every module that provides one, combined: an organization allows
 * just-in-time provisioning only when every one of them allows it. Undefined while none provides
 * one, so the SSO path behaves as it always has.
 */
export function jitPredicate(
  features: readonly EnterpriseFeature[],
  ctx: EnterpriseFeatureContext,
): JitPredicate | undefined {
  const predicates = features.flatMap((feature) => (feature.jitAllowed ? [feature.jitAllowed(ctx)] : []));
  if (predicates.length === 0) return undefined;
  return async (organizationId) => {
    for (const allowed of predicates) {
      if (!(await allowed(organizationId))) return false;
    }
    return true;
  };
}

/** What ./sso-provisioning fans a completed sign-in out to, from the registry. */
function ssoSignInFanOut(ctx: EnterpriseFeatureContext) {
  return {
    capture: ssoSignInCapture,
    listeners: ssoSignInListeners(ENTERPRISE_FEATURES, ctx),
    jitAllowed: jitPredicate(ENTERPRISE_FEATURES, ctx),
  };
}

/**
 * The sign-in policy gate the registry composes, or undefined while no module provides a part of
 * it (core then gates nothing, as today). Each part is asked in registry order and the first
 * step-up is the answer. The personal organization — the one whose id is the user's own — is never
 * gated (editions identity spec §6).
 */
export function signInPolicyGate(
  features: readonly EnterpriseFeature[],
  ctx: EnterpriseFeatureContext,
): SignInPolicyGate | undefined {
  const parts = features.flatMap((feature) => (feature.signInPolicy ? [feature.signInPolicy(ctx)] : []));
  if (parts.length === 0) return undefined;
  return async (session, organizationId) => {
    if (organizationId === session.userId) return SIGN_IN_POLICY_OK;
    for (const part of parts) {
      const decision = await part(session, organizationId);
      if (decision.kind !== "ok") return decision;
    }
    return SIGN_IN_POLICY_OK;
  };
}

/**
 * The identity group port of the first module that provides one, or null while none does. A module
 * that needs the port while building its own members reaches it through the context's
 * `identityGroups`, which forwards here once the registry has been read.
 */
function identityGroupsProvider(
  features: readonly EnterpriseFeature[],
  ctx: EnterpriseFeatureContext,
): IdentityGroupsPort | null {
  const provider = features.find((feature) => feature.identityGroups);
  return provider?.identityGroups?.(ctx) ?? null;
}

/**
 * Starts the background loop of every module that has one, in registry order, and answers how to
 * stop them all. A loop that fails to start is logged and the rest still start.
 */
export function startFeatureWorkers(
  features: readonly EnterpriseFeature[],
  ctx: EnterpriseFeatureContext,
): EnterpriseWorkersStop {
  const stops: (() => void | Promise<void>)[] = [];
  for (const feature of features) {
    if (!feature.start) continue;
    try {
      stops.push(feature.start(ctx));
    } catch (err) {
      console.error(`[enterprise] the ${feature.id} worker failed to start`, err);
    }
  }
  return async () => {
    for (const stop of stops) await stop();
  };
}

/**
 * The identity group port every module's context carries: it forwards to the registry's provider
 * once `bind` has run, and answers "nothing changed" and "not managed" before that and while no
 * module provides the port.
 */
export function forwardingIdentityGroups(): {
  port: IdentityGroupsPort;
  bind: (provider: IdentityGroupsPort | null) => void;
} {
  let bound: IdentityGroupsPort | null = null;
  return {
    port: {
      reconcileGroups: async (input) =>
        bound ? bound.reconcileGroups(input) : { ok: true, value: GROUP_RECONCILE_UNCHANGED },
      isTeamManaged: async (input) => (bound ? bound.isTeamManaged(input) : false),
    },
    bind: (provider) => {
      bound = provider;
    },
  };
}

export const register: EnterpriseEntrypoint<CoreContext, EnterpriseModule> = (
  core,
) => {
  const fgaClient = buildFgaClient(core);
  const slugHooks = orgSlugHooks(core.reservedOrgSlugRefusal, core.orgSlugShapeRefusal);
  const setupHooks = newOrgSetupHooks(core.newOrgSetup);
  const tupleSync = fgaClient ? new FgaTupleSync(core, fgaClient) : undefined;

  // Per-org entitlement resolution, and the answer the entitlement gates in this file read (team
  // creation, every single sign-on administration operation through ./sso-ports, and every custom
  // role authoring operation through ./custom-roles; the
  // invitation gate asks core a billing question and is not one of them). An instance licence that grants (see licensedEntitlements) unlocks
  // its entitlements for every organization
  // — an explicit entitlements claim in the licence narrows it, else the full set; otherwise the
  // org's plan + subscription status (from its billing record, via core) decides — so an
  // unsubscribed org falls back to the community baseline and the org-creation gate bites. The
  // licence is a signed JWT verified offline (see ./license). The plan half is the ladder in
  // ./entitlements, reading the billing record through core's `plans.standing`.
  const resolveEntitlements = async (orgId: string): Promise<Entitlements> => {
    const granted = licensedEntitlements(await resolveInstanceLicense(), new Date(), core.plans);
    return granted ?? resolveOrgEntitlements(orgId, core.plans);
  };

  // What every module's members are built from, and the identity group port the registry provides
  // (bound before any member is built, so a module that reconciles through it reaches the provider).
  const groups = forwardingIdentityGroups();
  const features: EnterpriseFeatureContext = {
    core,
    resolveEntitlements,
    identityGroups: groups.port,
  };
  const identityGroups = identityGroupsProvider(ENTERPRISE_FEATURES, features);
  groups.bind(identityGroups);

  // Resolve + log the instance license once at boot (fire-and-forget — never blocks or crashes
  // register). A verified licence in a granting state ⇒ every org is enterprise; otherwise per-org
  // billing decides, and the reason (no licence / bad signature / no built-in key) is surfaced so a
  // misconfigured licence is diagnosable.
  void resolveInstanceLicense().then((instance) => {
    if (instance.verified) {
      const exp = instance.license?.expiresAt;
      console.info(
        `[license] instance licence verified (${instance.license?.subject ?? "unknown"}, tier=${
          instance.license?.tier ?? "enterprise"
        }${
          exp ? `, expires ${new Date(exp * 1000).toISOString()}, grace ${instance.license?.graceDays ?? 0} days` : ", no end"
        }, state=${licenseState(instance, new Date(), true)})`,
      );
    } else {
      console.info(
        `[license] instance not licensed — ${instance.reason}; using per-org billing`,
      );
    }
  });

  // Single sign-on administration: the port the console calls, and the guard in front of the SSO
  // plugin's own endpoints. Both decide from the same resolver (./sso-ports).
  const ssoDeps = { db: core.db, resolveEntitlements };

  // Enterprise SSO (OIDC + SAML): Alethia as the Service Provider consuming the customer's IdP
  // (Okta / Entra ID / AWS IAM Identity Center / …). Built here so the entitlement guard below can
  // derive the paths it covers from the endpoints this plugin mounts.
  const ssoPlugin = sso({
    organizationProvisioning: {
      // better-auth's org role (owner/admin/member) — least-privileged "member",
      // which core's `toPdpRole` maps to Alethia's viewer bundle. The SSO plugin
      // writes the member row itself, outside the `organizationHooks` below; the
      // grant, the seat reconciliation and the activity record for that row are
      // ./sso-provisioning's, which grants this role and no other.
      defaultRole: SSO_PROVISIONED_ROLE,
    },
    saml: {
      // Every SAML response must answer an AuthnRequest this instance issued and
      // still remembers: a response that names no request, an unknown one or an
      // expired one is refused. That also refuses IdP-initiated sign-in — a person
      // starts from Alethia's sign-in page, not from the IdP's app launcher. Both
      // values are the installed plugin's defaults, stated so that the behaviour
      // is this file's decision rather than a dependency's.
      enableInResponseToValidation: true,
      allowIdpInitiated: false,
      // A response, or a provider configuration, that uses a deprecated algorithm
      // (SHA-1 signatures or digests, RSA 1.5 key transport, 3DES) is refused
      // rather than accepted with a warning.
      algorithms: { onDeprecated: "reject" },
    },
    // Prove the customer controls the domain before we trust the IdP for it.
    // This gates TWO things in @better-auth/sso: (1) sign-in through a provider
    // whose domain isn't verified is rejected, and (2) JIT account-linking by
    // email domain ("isTrustedProvider") — without it, registering a provider for
    // a domain you don't own would let you link into existing accounts on it.
    // The token is a DNS TXT record at `_alethia-sso-<providerId>`; the plugin
    // stores it in the core `verification` table (no schema change needed).
    domainVerification: { enabled: true, tokenPrefix: SSO_DOMAIN_TOKEN_PREFIX },
    // The sign-in fan-out (./sso-provisioning): on every sign-in, not only the first, the plugin
    // hands this callback the verified token response (OIDC) or the mapped user info (SAML), which
    // the capture holds until the sign-in's after-hook joins it to the session. It only records;
    // it writes nothing and never throws, so the sign-in itself is unchanged.
    provisionUser: ssoSignInCapture.record,
    provisionUserOnEveryLogin: true,
  });

  return {
    // Better Auth organization plugin: orgs / teams / members / invitations.
    authPlugins: [
      organization({
        creatorRole: "owner",
        // Group-based grants: a grant can target a team (grants.principal_type='team').
        // `defaultTeam.enabled: false` — DON'T let better-auth auto-create a per-org
        // default team on org create: that implicit team trips the Enterprise
        // `beforeCreateTeam` gate below (a new org has no `teams` entitlement), which
        // would 403 the whole `/organization/create`. Teams are created explicitly
        // (and stay Enterprise-gated); orgs don't need a default one.
        teams: { enabled: true, defaultTeam: { enabled: false } },
        // Membership roles = the PDP roles (owner/admin/operator/viewer), injected
        // from core so the org-plugin role vocabulary matches end-to-end.
        ac: core.orgAc,
        roles: core.orgRoles,
        // Send the invitation email (the drafted emails/invite.tsx) via core.
        sendInvitationEmail: async (data) => {
          await core.sendInviteEmail({
            to: data.email,
            inviterName:
              data.inviter.user.name ?? data.inviter.user.email ?? "A teammate",
            workspaceName: data.organization.name,
            role: typeof data.role === "string" ? data.role : data.role[0],
            token: data.id,
          });
          core.emitAlertEvent(data.organization.id, "system.member.invited", {
            title: `Member invited: ${data.email}`,
            severity: "info",
            actor_id: data.inviter.user.id,
            resource_type: "member",
          });
        },
        // Sync org membership → PDP grants on every lifecycle event, so the PDP
        // (which authorizes from grants, not member.role) actually grants access.
        organizationHooks: {
          // A slug a console route / the marketing zone / a sibling app owns (#5445), or one that
          // breaks the org-slug shape every form checks (#5509), is refused HERE, in the endpoint,
          // so a request that skips the console's forms is refused too.
          beforeUpdateOrganization: async (data) => {
            await slugHooks.beforeUpdateOrganization(data);
            return setupHooks.beforeUpdateOrganization(data);
          },
          // The reserved-slug and slug-shape refusals first; then the paid create-a-team marker is kept only for the
          // user who owns that charge's setup record, and stamped with them (#5445).
          beforeCreateOrganization: async (data) => {
            await slugHooks.beforeCreateOrganization(data);
            return setupHooks.beforeCreateOrganization(data);
          },
          // An invitation accepted by someone who is ALREADY in the team is refused with a reason
          // (#5445). better-auth's accept does not check, and `member` is unique on (organization,
          // user) — so the insert failed with a raw unique violation the person saw only as an
          // unexplained error. Before the index it inserted a second row: a second billable seat.
          //
          // An invitation whose inviter is no longer an active member of the org is refused too
          // (#5472): better-auth's accept does not re-check the inviter, so an admin who invited a
          // second account they control and was then suspended or removed still got it in at the
          // role they chose. This holds for every invitation that is accepted through better-auth,
          // including the ones `POST /api/cli/orgs/:id/members` and `provisionOrg` insert directly.
          //
          // A member whose row is NOT active (suspended) is refused with that reason instead (#5463):
          // "already a member, nothing to accept" told them they were in when they are locked out,
          // and an invitation does not reactivate a membership — reactivating is an admin's action.
          beforeAcceptInvitation: async ({ invitation, user }) => {
            // An invitation that names teams was not written by the console or the CLI; accepting it
            // would put the person on those teams around the roster rules, so it is refused.
            if (typeof invitation.teamId === "string" && invitation.teamId.length > 0) {
              throw new APIError("BAD_REQUEST", {
                code: "INVITATION_TEAMS_UNSUPPORTED",
                message: "This invitation names a team, which invitations can no longer do. Ask an admin to invite you again.",
              });
            }
            if (await core.isOrgMember(invitation.organizationId, user.id)) {
              if (await core.isNonActiveMember(invitation.organizationId, user.id)) {
                throw new APIError("FORBIDDEN", {
                  code: "MEMBER_NOT_ACTIVE",
                  message:
                    "Your membership in this team is not active, and an invitation can't reactivate it. Ask a team admin to reactivate your membership.",
                });
              }
              throw new APIError("BAD_REQUEST", {
                code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
                message: "You're already a member of this team, so there is nothing to accept.",
              });
            }
            const refusal = await core.inviterRefusal(
              invitation.organizationId,
              invitation.inviterId,
            );
            if (refusal) {
              throw new APIError("FORBIDDEN", { code: "INVITER_NOT_ACTIVE", message: refusal });
            }
          },
          // Pay-to-collaborate: a card-less Pro trial is solo. Block invites until
          // the org is on a paid (or card-backed) subscription — enforced here so
          // it holds regardless of the client (the UI shows the upsell separately).
          //
          // An inviter whose membership is not active is refused too (#5472): better-auth
          // authorizes an invitation from `member.role` alone, so a suspended admin could invite a
          // second account they control and `afterAcceptInvitation` granted it as an active admin.
          // The auth route refuses this before better-auth runs; this hook holds it inside
          // better-auth's create-invitation endpoint, whichever HTTP route reached that endpoint.
          // It does NOT see an invitation row written outside better-auth: `POST
          // /api/cli/orgs/:id/members` inserts one directly, and is authorized by `authorizeCliOrg`
          // (an ACTIVE member row and the route's permission in the path org, #5480) and by the PDP,
          // which denies a member who is not active. `beforeAcceptInvitation` re-checks the inviter
          // of every invitation at acceptance, whichever path wrote it.
          // An invitation may not name teams: accepting it would put the person on them with no
          // roster rule asked (lib/authz/access-guards.ts `teamRosterRefusal`). The auth route
          // refuses this first; this holds it for any other caller of the endpoint.
          beforeCreateInvitation: async ({ invitation, inviter }) => {
            if (invitation.teamId) {
              throw new APIError("BAD_REQUEST", {
                code: "INVITATION_TEAMS_UNSUPPORTED",
                message: "An invitation can't put someone on a team. Add them to the team once they have joined.",
              });
            }
            if (await core.isNonActiveMember(invitation.organizationId, inviter.id)) {
              throw new APIError("FORBIDDEN", {
                code: "MEMBER_NOT_ACTIVE",
                message: "Your membership in this team is not active, so you can't invite.",
              });
            }
            if (!(await core.canOrgInvite(invitation.organizationId))) {
              throw new APIError("FORBIDDEN", {
                message:
                  "Add a payment method to invite teammates — trials are single-member.",
              });
            }
          },
          // Teams are an Enterprise capability. Block creation server-side so the
          // gate holds regardless of the client (the UI shows the upsell separately).
          // Decided from the same entitlements the organization's scope carries: the
          // instance licence when it grants, else the organization's plan.
          beforeCreateTeam: async ({ team }) => {
            if (!(await core.canOrgCreateTeams(team.organizationId, resolveEntitlements))) {
              throw new APIError("FORBIDDEN", {
                message: "Teams require an Enterprise plan.",
              });
            }
          },
          afterCreateOrganization: async (data) => {
            await core.ensureMemberGrant(data.organization.id, data.user.id, "owner");
            await setupHooks.afterCreateOrganization(data);
          },
          afterAddMember: async ({ organization: org, user, member }) => {
            await core.ensureMemberGrant(org.id, user.id, member.role);
            // Per-seat billing: a new billable member bumps the subscription quantity.
            await core.syncOrgSeats(org.id);
            core.recordActivity({ userId: user.id, orgId: org.id }, "join", {
              type: "member",
              id: user.id,
            });
            core.emitAlertEvent(org.id, "system.member.joined", {
              title: `Member joined: ${user.email ?? user.id}`,
              severity: "info",
              actor_id: user.id,
              resource_type: "member",
              resource_id: user.id,
            });
          },
          // Accepting an invitation creates the member row via a DIFFERENT code path
          // than /organization/add-member: Better Auth fires afterAcceptInvitation
          // here, NOT afterAddMember. Without this hook an accepted member gets a
          // member row but NO PDP grant — and the PDP authorizes from grants, not
          // member.role, so they'd have zero access. Mirror afterAddMember so an
          // invited member is wired (grant + seat + activity) exactly like a direct add.
          afterAcceptInvitation: async ({
            organization: org,
            user,
            member,
          }) => {
            if (!member.role) {
              // An invitation with no role yields a member with no mappable role, so
              // ensureMemberGrant writes nothing (leaving the member ungranted). It now says so
              // itself for EVERY unmappable role — see core's `toPdpRole` / #3730, where
              // better-auth's own `member` role was unmapped and this branch never fired because
              // the role was present, just unrecognised. Kept because this one is the acceptance
              // path's own precondition and names the invitation.
              console.warn(
                `[authz] accepted invitation for user ${user.id} in org ${org.id} has no role — no grant written`,
              );
            }
            await core.ensureMemberGrant(org.id, user.id, member.role);
            // Per-seat billing: a new billable member bumps the subscription quantity.
            await core.syncOrgSeats(org.id);
            core.recordActivity({ userId: user.id, orgId: org.id }, "join", {
              type: "member",
              id: user.id,
            });
            core.emitAlertEvent(org.id, "system.member.joined", {
              title: `Member joined: ${user.email ?? user.id}`,
              severity: "info",
              actor_id: user.id,
              resource_type: "member",
              resource_id: user.id,
            });
          },
          // A role change that would leave the org with no ACTIVE owner is refused (#5465), and so
          // is one that makes a suspended member an owner (#5472). better-auth refuses only an
          // owner demoting themselves as the last member whose role contains `owner`, and it
          // counts suspended owners; core's rule counts active ones.
          beforeUpdateMemberRole: async ({ member, newRole, organization: org }) => {
            const refusal = await core.roleChangeOwnerRefusal(org.id, member.id, newRole);
            if (refusal) {
              throw new APIError("BAD_REQUEST", {
                code: "ORGANIZATION_NEEDS_AN_ACTIVE_OWNER",
                message: refusal,
              });
            }
          },
          // ensureMemberGrant writes no grant for a member who is not active (#5465), so
          // promoting a suspended member changes their stored role and nothing they can reach.
          afterUpdateMemberRole: async ({
            organization: org,
            user,
            member,
          }) => {
            await core.ensureMemberGrant(org.id, user.id, member.role);
            // A role change can flip billable status (e.g. viewer ⇄ operator).
            await core.syncOrgSeats(org.id);
            core.recordActivity(
              { userId: user.id, orgId: org.id },
              "role_change",
              {
                type: "member",
                id: user.id,
              },
            );
          },
          // A removal that would leave the org with no ACTIVE owner is refused (#5472).
          // better-auth refuses removing an owner only when no other member's role contains
          // `owner`, and it counts suspended owners.
          beforeRemoveMember: async ({ member, organization: org }) => {
            const refusal = await core.removalOwnerRefusal(org.id, member.id);
            if (refusal) {
              throw new APIError("BAD_REQUEST", {
                code: "ORGANIZATION_NEEDS_AN_ACTIVE_OWNER",
                message: refusal,
              });
            }
          },
          afterRemoveMember: async ({ organization: org, user }) => {
            await core.revokeMemberGrant(org.id, user.id);
            // Per-seat billing: removing a billable member frees a seat (prorated).
            await core.syncOrgSeats(org.id);
            core.recordActivity({ userId: user.id, orgId: org.id }, "remove", {
              type: "member",
              id: user.id,
            });
            core.emitAlertEvent(org.id, "system.member.removed", {
              title: `Member removed: ${user.email ?? user.id}`,
              severity: "warning",
              actor_id: user.id,
              resource_type: "member",
              resource_id: user.id,
            });
          },
          // Team membership → OpenFGA group tuples (team:T#member@user:U), so
          // team-scoped grants reach members. Postgres resolves team_member at
          // query time; this keeps the FGA store in step.
          afterAddTeamMember: async ({ teamMember, user }) => {
            await tupleSync?.syncTeamMember(teamMember.teamId, user.id);
          },
          afterRemoveTeamMember: async ({ teamMember, user }) => {
            await tupleSync?.removeTeamMember(teamMember.teamId, user.id);
          },
        },
      }),

      // Enterprise SSO (OIDC + SAML), built above. Loaded after organization() so per-org
      // providers (ssoProvider.organizationId) resolve. A person signing in through their
      // organization's IdP for the first time is added to that organization as a least-privileged
      // member, and the `sso-provisioning` entry of ENTERPRISE_FEATURES — mounted after this
      // plugin — gives that member their grant (./sso-provisioning).
      ssoPlugin,

      // The entitlement gate for single sign-on administration. The @better-auth/sso plugin
      // enforces org membership and admin, not the entitlement, so this refuses every
      // administration endpoint the plugin mounts (register, update, delete, and both domain
      // verification steps, as derived by ./sso-ports `ssoAdministrationPaths`) unless the
      // organization the request acts for holds `sso`. The UI shows the upsell instead. Decided
      // from the same entitlements the organization's scope carries: the instance licence when it
      // grants, else the organization's plan.
      ssoEntitlementGuardPlugin(ssoPlugin.endpoints, ssoDeps),

      // The per-organization cap on identity providers (LST-9): the bound the console's
      // unpaged SSO list is recorded against. After sso(), so its after-hook sees the row.
      ssoProviderCapPlugin(core.db),

      // The enterprise modules' own plugins, after organization() and sso() so their
      // hooks see what those two wrote.
      ...ENTERPRISE_FEATURES.flatMap((feature) => feature.authPlugins(core, features)),
    ],

    // Map a verified user to their active org — the personal org named explicitly, else a
    // membership row for the named org, else the primary (earliest) membership, else the
    // personal org. Lifted into ./scope so the rules can be driven directly by a test rather
    // than only through a booted enterprise module; see its JSDoc for why a named org the
    // caller is not a member of still falls back HERE and is refused by the header's reader.
    // STANDUP follow-up: honor session.activeOrganizationId for active-org switching
    // (needs the session/headers threaded into getActiveScope).
    resolveScope: (userId: string, activeOrgId?: string): Promise<ResolvedScope> =>
      resolveActiveScope(core.db, userId, activeOrgId),

    // Per-org entitlement resolution — the resolver the gates above read.
    resolveEntitlements,

    // The custom roles capability port: creating and rewriting a custom role, each operation
    // deciding the `customRoles` entitlement itself. Evaluating a role, deleting one and removing
    // its permissions stay core's.
    customRoles: customRolesPort({ db: core.db, resolveEntitlements }),

    // The advanced alerting capability port: builds security-event alerts, and every operation
    // decides the `advancedAlerting` entitlement itself before core's pipeline delivers one.
    advancedAlerting: advancedAlertingPort({ resolveEntitlements }),

    // The single sign-on capability port: every operation decides the `sso` entitlement itself.
    sso: ssoPort(ssoDeps),

    // The activity export capability port: every operation decides the `activityExport`
    // entitlement itself, and reads the log only through the reader core hands it.
    activityExport: activityExportPort({ resolveEntitlements }),

    // The enterprise agent-policy toggles the approval engine consults, gated by the same
    // entitlement resolver: an organization without `agentPolicy` is answered as core answers.
    agentPolicy: ENTERPRISE_FEATURES.find((feature) => feature.agentPolicy)?.agentPolicy?.(resolveEntitlements),

    // The instance edition report: the licence state, the capabilities it grants and the
    // module registry, read by the console's one edition reader.
    instanceEdition: async (): Promise<EnterpriseEditionReport> =>
      editionReport(
        await resolveInstanceLicense(),
        ENTERPRISE_FEATURES,
        new Date(),
        (process.env.ALETHIA_LICENSE_KEY ?? "") !== "",
        core.plans,
      ),

    // Checking a license an operator pasted into the console (EDN-E4, #6939): verified as the
    // installed one is, stored nowhere, and answered without a reason (./license-check).
    checkLicense: (token: string): Promise<LicenseCheckReport> =>
      checkLicenseToken(token, {
        now: new Date(),
        installedToken: process.env.ALETHIA_LICENSE_KEY,
        capabilitiesOf: (instance, now) => {
          const granted = licensedEntitlements(instance, now, core.plans);
          return granted === null ? [] : capabilityNames(granted);
        },
      }),

    // The identity group port (group mapping), when a module provides it: core's team roster asks it
    // whether a team is managed by the identity provider. Absent ⇒ no team is.
    identityGroups: identityGroups ?? undefined,

    // The sign-in policy gate, when a module provides a part of it. Absent ⇒ core gates nothing.
    signInPolicyGate: signInPolicyGate(ENTERPRISE_FEATURES, features),

    // The sign-in policy port, when a module provides it: an owner's change to the second-factor
    // and session-lifetime policy, by any credential. Absent ⇒ core answers every change the plan
    // refusal.
    signInPolicy: ENTERPRISE_FEATURES.find((feature) => feature.signInPolicyWrite)?.signInPolicyWrite?.(features),

    // Every module's background loop, started once per process by core's startEnterpriseWorkers().
    startWorkers: () => startFeatureWorkers(ENTERPRISE_FEATURES, features),

    // OpenFGA engine + dual-write, both only when OpenFGA is configured; otherwise
    // undefined ⇒ the community PostgresRbacPDP + no-op seam stay in place.
    pdp: fgaClient ? new OpenFgaPdp(core, fgaClient) : undefined,
    tupleSync,
  };
};
