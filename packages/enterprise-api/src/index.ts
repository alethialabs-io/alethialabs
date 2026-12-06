// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: Apache-2.0

/**
 * The deliberately small, edition-neutral protocol between Alethia Community
 * and an optional extension package. Concrete capabilities stay in their owning
 * package; this module only describes registration, edition selection and the
 * report an extension makes about the instance edition.
 */
export type AlethiaEdition = "community" | "enterprise" | "auto";

export type EnterpriseEntrypoint<TCore, TModule> = (core: TCore) => TModule;

export interface EnterprisePackage<TCore, TModule> {
  register: EnterpriseEntrypoint<TCore, TModule>;
}

export function parseAlethiaEdition(value?: string): AlethiaEdition {
  if (value === undefined || value === "") return "auto";
  if (value === "community" || value === "enterprise" || value === "auto") {
    return value;
  }
  throw new Error(
    `Invalid ALETHIA_EDITION=${value}; expected community, enterprise, or auto.`,
  );
}

// ── The instance edition report ──────────────────────────────────────────────────────────────
//
// What an extension package tells the Community application about the instance it is loaded
// into: the state of the instance licence, the capabilities that licence grants, and which of the
// extension's modules are built. It is the ONE channel for those three answers. The application
// treats everything that arrives through it as untrusted input: `parseEnterpriseEditionReport`
// returns null for any shape it does not recognise, and the reader then answers with Community
// capabilities.

/** Where an instance runs: on the hosted service, or on infrastructure its operator manages. */
export type DeploymentMode = "hosted" | "self-managed";

/**
 * The state of an instance licence.
 *
 * - `none`: no licence is installed.
 * - `active`: a valid licence, not close to its end.
 * - `expiring`: a valid licence that ends soon.
 * - `grace`: the licence has ended and its grace period has not.
 * - `expired`: the licence and its grace period have ended.
 * - `invalid`: a licence is installed and could not be verified.
 */
export type LicenseState =
  | "none"
  | "active"
  | "expiring"
  | "grace"
  | "expired"
  | "invalid";

/** Whether an unknown value is one of the six {@link LicenseState} names. */
export function isLicenseState(value: unknown): value is LicenseState {
  return (
    value === "none" ||
    value === "active" ||
    value === "expiring" ||
    value === "grace" ||
    value === "expired" ||
    value === "invalid"
  );
}

/**
 * Whether a licence in this state grants its capabilities: `active`, `expiring` and `grace` do,
 * every other state does not.
 */
export function licenseStateGrants(state: LicenseState): boolean {
  switch (state) {
    case "active":
    case "expiring":
    case "grace":
      return true;
    case "none":
    case "expired":
    case "invalid":
      return false;
  }
}

/** The instance licence as the extension package reports it. Instants are ISO 8601 strings. */
export interface InstanceLicenseReport {
  state: LicenseState;
  /** Who the licence was issued to, or null when there is none to name. */
  subject: string | null;
  /** The licensed tier, or null when there is none to name. */
  tier: string | null;
  /** When the licence ends, or null for a licence with no end and for no licence. */
  expiresAt: string | null;
  /** When the grace period after `expiresAt` ends, or null when there is none. */
  graceEndsAt: string | null;
}

/**
 * One module of the extension package and whether it is built. A module that is planned and not
 * built is reported with `built: false`, so that a surface can name it without offering it.
 */
export interface EnterpriseFeatureReport {
  id: string;
  built: boolean;
}

/** Everything an extension package reports about the instance it is loaded into. */
export interface EnterpriseEditionReport {
  license: InstanceLicenseReport;
  /**
   * The names of the capabilities the licence grants to the whole instance. The application
   * keeps the names it knows and drops the rest.
   */
  capabilities: readonly string[];
  /** Every module of the extension package, built or not. */
  features: readonly EnterpriseFeatureReport[];
}

/**
 * The optional member a registered extension module carries to report the instance edition. A
 * module without it reports nothing, and the application answers with Community capabilities.
 */
export interface EnterpriseEditionReporter {
  instanceEdition?: () =>
    | EnterpriseEditionReport
    | Promise<EnterpriseEditionReport>;
}

/** Whether an unknown registered module carries the {@link EnterpriseEditionReporter} member. */
export function hasEditionReporter(
  value: unknown,
): value is Required<EnterpriseEditionReporter> {
  return (
    typeof value === "object" &&
    value !== null &&
    "instanceEdition" in value &&
    typeof value.instanceEdition === "function"
  );
}

/** A string-or-null field: `ok` is false for any other type. An absent field reads as null. */
function readNullableString(
  value: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value === "string") return { ok: true, value };
  return { ok: false };
}

/**
 * An instant-or-null field, normalised to ISO 8601. `ok` is false for a value that is not a
 * string or does not parse as a date. An absent field reads as null.
 */
function readNullableInstant(
  value: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const millis = Date.parse(value);
  if (Number.isNaN(millis)) return { ok: false };
  return { ok: true, value: new Date(millis).toISOString() };
}

/** Reads the `license` member of a report, or null when any part of it is not the stated shape. */
function parseLicenseReport(value: unknown): InstanceLicenseReport | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("state" in value)) return null;
  const state: unknown = value.state;
  if (!isLicenseState(state)) return null;
  const subject = readNullableString("subject" in value ? value.subject : null);
  const tier = readNullableString("tier" in value ? value.tier : null);
  const expiresAt = readNullableInstant(
    "expiresAt" in value ? value.expiresAt : null,
  );
  const graceEndsAt = readNullableInstant(
    "graceEndsAt" in value ? value.graceEndsAt : null,
  );
  if (!subject.ok || !tier.ok || !expiresAt.ok || !graceEndsAt.ok) return null;
  return {
    state,
    subject: subject.value,
    tier: tier.value,
    expiresAt: expiresAt.value,
    graceEndsAt: graceEndsAt.value,
  };
}

/** Reads the `capabilities` member: an array of strings, or null for anything else. */
function parseCapabilityNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") return null;
    names.push(entry);
  }
  return names;
}

/** Reads the `features` member: an array of `{ id, built }`, or null for anything else. */
function parseFeatureReports(value: unknown): EnterpriseFeatureReport[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  const features: EnterpriseFeatureReport[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) return null;
    if (!("id" in entry) || typeof entry.id !== "string" || entry.id === "") {
      return null;
    }
    if (!("built" in entry) || typeof entry.built !== "boolean") return null;
    features.push({ id: entry.id, built: entry.built });
  }
  return features;
}

/**
 * Validates what an extension module returned from `instanceEdition()`. Returns the report with
 * its instants normalised, or null when any part of it is not the stated shape: a report is
 * accepted whole or not at all, so a caller never acts on half of one.
 */
export function parseEnterpriseEditionReport(
  value: unknown,
): EnterpriseEditionReport | null {
  if (typeof value !== "object" || value === null) return null;
  const license = parseLicenseReport("license" in value ? value.license : null);
  const capabilities = parseCapabilityNames(
    "capabilities" in value ? value.capabilities : null,
  );
  const features = parseFeatureReports(
    "features" in value ? value.features : null,
  );
  if (license === null || capabilities === null || features === null) {
    return null;
  }
  return { license, capabilities, features };
}

// ── Checking a license ───────────────────────────────────────────────────────────────────────
//
// An operator pastes a license into the console to see what it would do before installing it
// (EDN-E4, #6939). The extension verifies it exactly as it verifies the installed one, stores
// nothing, and answers with one of three outcomes. Why a license did not verify is never part of
// the answer: the extension writes it to the instance log, and the console shows one sentence.

/**
 * What checking a pasted license came to.
 *
 * - `not-a-license`: the text is not in the shape of a license at all.
 * - `unusable`: it is shaped like a license and cannot be used on this instance, for any reason.
 * - `verified`: it can be used; `license` is its state at the moment it was checked, and
 *   `capabilities` what it would grant then (empty when that state grants nothing). `installed`
 *   says whether it is the license the instance is running now.
 */
export type LicenseCheckReport =
  | { outcome: "not-a-license" }
  | { outcome: "unusable" }
  | {
      outcome: "verified";
      installed: boolean;
      license: InstanceLicenseReport;
      capabilities: readonly string[];
    };

/** The optional member a registered extension module carries to check a pasted license. */
export interface EnterpriseLicenseChecker {
  checkLicense?: (token: string) => Promise<LicenseCheckReport>;
}

/** Whether an unknown registered module carries the {@link EnterpriseLicenseChecker} member. */
export function hasLicenseChecker(
  value: unknown,
): value is Required<EnterpriseLicenseChecker> {
  return (
    typeof value === "object" &&
    value !== null &&
    "checkLicense" in value &&
    typeof value.checkLicense === "function"
  );
}

/**
 * Validates what an extension module returned from `checkLicense()`. Returns the report, or null
 * for any shape it does not recognise; the caller then answers that the check failed.
 */
export function parseLicenseCheckReport(value: unknown): LicenseCheckReport | null {
  if (typeof value !== "object" || value === null || !("outcome" in value)) return null;
  if (value.outcome === "not-a-license") return { outcome: "not-a-license" };
  if (value.outcome === "unusable") return { outcome: "unusable" };
  if (value.outcome !== "verified") return null;
  if (!("installed" in value) || typeof value.installed !== "boolean") return null;
  const license = parseLicenseReport("license" in value ? value.license : null);
  const capabilities = parseCapabilityNames(
    "capabilities" in value ? value.capabilities : null,
  );
  if (license === null || capabilities === null) return null;
  return { outcome: "verified", installed: value.installed, license, capabilities };
}

// ── Capability ports ─────────────────────────────────────────────────────────────────────────
//
// A capability port is the typed seam between a Community surface and the extension package that
// performs a paid capability. The surface calls the port; the extension implements it. Every
// operation of a port decides, inside the extension, whether the target organization is entitled
// to the capability, so the decision does not depend on the caller remembering to ask.
//
// - An ABSENT port means the capability is not installed.
// - A port that answers a {@link PortRefusal} means the capability is installed and this request
//   may not use it.
//
// This module declares the shapes only. It holds no implementation of any capability.

/**
 * Why a port operation did not run.
 *
 * - `not-entitled`: the target organization does not hold the capability's entitlement.
 * - `not-found`: the operation names a record the port could not find, so it has no organization
 *   to decide for.
 * - `invalid`: the input breaks a rule of the capability (a malformed or unusable configuration).
 * - `conflict`: the input is well formed but the stored state does not allow it (a duplicate, a
 *   limit reached, a change that linked records forbid).
 */
export type PortRefusalReason = "not-entitled" | "not-found" | "invalid" | "conflict";

/** A port operation's refusal, with a sentence that is safe to show the user as it is. */
export interface PortRefusal {
  reason: PortRefusalReason;
  /** The entitlement the operation requires, for example `sso`. */
  capability: string;
  message: string;
}

/** What a port operation answers: its value, or the refusal that stopped it before it ran. */
export type PortResult<T> =
  | { ok: true; value: T }
  | { ok: false; refusal: PortRefusal };

// ── The custom roles port ────────────────────────────────────────────────────────────────────
//
// Authoring an organization's custom roles: creating, rewriting and deleting them. That is the
// paid capability. Evaluating a role — what a grant of an existing custom role confers — is not
// part of this port: the permission registry, the built-in roles, the policy decision point and
// the role tables are the Community application's, and a role that exists keeps working whatever
// the organization's plan.

/**
 * Every operation of {@link CustomRolesPort}, as data. An implementation and its tests enumerate
 * this list, so an operation added to the port without a gate, or without a test case, is visible.
 */
export const CUSTOM_ROLES_PORT_OPERATIONS = [
  "create",
  "update",
  "delete",
] as const satisfies readonly (keyof CustomRolesPort)[];

/** One operation name of {@link CustomRolesPort}. */
export type CustomRolesPortOperation =
  (typeof CUSTOM_ROLES_PORT_OPERATIONS)[number];

/** What the caller gives every {@link CustomRolesPort} operation that writes permission keys. */
export interface CustomRolesPortContext {
  /**
   * Every permission key the application's registry defines. A key outside this set is dropped
   * before anything is stored, so it never reaches the database.
   */
  knownPermissionKeys: ReadonlySet<string>;
  /**
   * The privilege ceiling: resolves when the acting user may confer every key in `keys`, and
   * throws when it may not. The port calls it after the entitlement decision and before any write,
   * and lets what it throws propagate unchanged.
   */
  assertWithinCeiling(keys: readonly string[]): Promise<void>;
}

/** A new custom role for an organization. */
export interface CustomRoleCreateInput {
  organizationId: string;
  name: string;
  /** Trimmed by the port; empty or absent is stored as no description. */
  description?: string;
  /** As the caller received them; the port keeps only known keys, without duplicates. */
  permissionKeys: readonly string[];
}

/** A rewrite of one of an organization's custom roles: its name, description and whole key set. */
export interface CustomRoleUpdateInput extends CustomRoleCreateInput {
  roleId: string;
}

/** One of an organization's custom roles, named by its id. */
export interface CustomRoleRef {
  organizationId: string;
  roleId: string;
}

/** A custom role as stored. */
export interface StoredCustomRole {
  id: string;
  name: string;
  description: string | null;
  permissionKeys: string[];
}

/**
 * Custom role administration. Each operation acts for the organization its input names, refuses
 * unless that organization holds the `customRoles` entitlement, and touches only that
 * organization's roles that are not built in.
 */
export interface CustomRolesPort {
  create(
    input: CustomRoleCreateInput,
    ctx: CustomRolesPortContext,
  ): Promise<PortResult<StoredCustomRole>>;
  /** Refuses with `not-found` when the organization has no such custom role. */
  update(
    input: CustomRoleUpdateInput,
    ctx: CustomRolesPortContext,
  ): Promise<PortResult<StoredCustomRole>>;
  /**
   * Deletes the role. Answers its name, or null when the organization had no such custom role,
   * in which case nothing was deleted.
   */
  delete(input: CustomRoleRef): Promise<PortResult<{ name: string | null }>>;
}

// ── The single sign-on port──────────────────────────────────────────────────────────────────

/**
 * Every operation of {@link SsoPort}, as data. An implementation and its tests enumerate this list,
 * so an operation added to the port without a gate, or without a test case, is visible.
 */
export const SSO_PORT_OPERATIONS = [
  "register",
  "update",
  "delete",
  "requestDomainVerification",
  "verifyDomain",
  "test",
  "readSamlMetadata",
] as const satisfies readonly (keyof SsoPort)[];

/** One operation name of {@link SsoPort}. */
export type SsoPortOperation = (typeof SSO_PORT_OPERATIONS)[number];

/** A field map sent to the authentication server as part of a provider's configuration. */
export interface SsoConfigFields {
  readonly [field: string]: unknown;
}

/**
 * Sends one request, as the calling user, to an endpoint of the authentication server that holds
 * identity-provider records, and answers the parsed JSON body of a success (null for an empty
 * one). A refusal or failure from the endpoint is the transport's to raise, and the port lets it
 * propagate unchanged.
 */
export type SsoAuthTransport = (
  path: string,
  body: SsoConfigFields,
) => Promise<unknown>;

/** The part of an HTTP response the connection test reads. */
export interface SsoFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/**
 * Fetches a URL the tenant supplied (an identity provider's discovery document). The caller
 * provides a fetch that is hardened against requests to private addresses.
 */
export type SsoFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<SsoFetchResponse>;

/** What the caller gives every {@link SsoPort} operation. */
export interface SsoPortContext {
  transport: SsoAuthTransport;
  fetch: SsoFetch;
}

/** An identity provider named by its provider id (not its row id). */
export interface SsoProviderRef {
  providerId: string;
}

/** Which identity-provider claim fills which user field. An empty mapping keeps the defaults. */
export interface SsoAttributeMapping {
  email?: string;
  name?: string;
}

/**
 * A protocol's settings as an administrator gives them. These are the only settings a provider is
 * written with: OIDC endpoints come from the issuer's discovery document, and SAML is configured
 * manually (a sign-on URL, a signing certificate and the identity provider's entity id). A metadata
 * document is only ever read into those three ({@link SsoPort.readSamlMetadata}); it is never stored.
 */
export type SsoProtocolSettings =
  | { type: "oidc"; clientId: string; clientSecret: string; mapping?: SsoAttributeMapping }
  | {
      type: "saml";
      entryPoint: string;
      cert: string;
      idpEntityId: string;
      mapping?: SsoAttributeMapping;
    };

/** A new identity provider for an organization. */
export interface SsoRegisterInput {
  organizationId: string;
  providerId: string;
  /**
   * OIDC: the issuer URL its discovery document is read from. SAML: OUR service-provider entity id
   * (the audience the IdP's assertions name), which the caller sets — never the IdP's entity id.
   */
  issuer: string;
  domain: string;
  settings: SsoProtocolSettings;
}

/**
 * An edit of one organization's identity provider. Every member left out keeps its stored value; a
 * secret (`clientSecret`, `cert`) is never needed to save another change. A protocol section that
 * does not match the stored protocol is refused.
 */
export interface SsoUpdateInput extends SsoProviderRef {
  /** The organization the caller believes owns the provider; any other owner is not-found. */
  organizationId: string;
  domain?: string;
  issuer?: string;
  oidc?: { clientId?: string; clientSecret?: string; mapping?: SsoAttributeMapping };
  saml?: { entryPoint?: string; cert?: string; idpEntityId?: string; mapping?: SsoAttributeMapping };
}

/** One organization's identity provider, named by its provider id. */
export interface SsoOwnedProviderRef extends SsoProviderRef {
  /** The organization the caller believes owns the provider; any other owner is not-found. */
  organizationId: string;
}

/** An identity provider as it is stored, without any of its configuration. */
export interface SsoStoredProvider {
  /** The row id. */
  id: string;
  providerId: string;
  organizationId: string;
  domain: string;
  issuer: string;
  type: "oidc" | "saml";
  domainVerified: boolean;
}

/** How an OIDC provider's token endpoint authenticates the client. */
export type SsoTokenEndpointAuthentication = "client_secret_basic" | "client_secret_post" | "private_key_jwt";

/** An OIDC provider's configuration, read and validated from its issuer's discovery document. */
export interface SsoDiscoveredOidc {
  /** The issuer the document names — equal, character for character, to the one asked for. */
  issuer: string;
  discoveryEndpoint: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksEndpoint: string;
  userInfoEndpoint?: string;
  tokenEndpointAuthentication: SsoTokenEndpointAuthentication;
}

/** A discovery's result: the validated configuration, or a sentence for a person saying why not. */
export type SsoOidcDiscovery = { ok: true; config: SsoDiscoveredOidc } | { ok: false; message: string };

/**
 * What the caller gives every {@link SsoPort} operation that writes a provider. The port writes the
 * rows itself, so these are the parts of the authentication server it repeats the checks of.
 */
export interface SsoWriteContext {
  /** The administrator making the change. A new provider is recorded as theirs. */
  actorUserId: string;
  /**
   * Reads an OIDC issuer's discovery document (`<issuer>/.well-known/openid-configuration`) through
   * the server's outbound guard for customer-supplied URLs (https only, public addresses only, every
   * redirect re-checked) and validates it: the issuer it names is the one asked for, the required
   * endpoints are present, and every endpoint is https on a public address (#8362). The server's
   * trusted origins play no part — they govern redirect and callback trust, and are never widened
   * for an identity provider.
   */
  discoverOidc: (issuer: string) => Promise<SsoOidcDiscovery>;
  /** The provider ids the authentication server already uses for another way of signing in. */
  reservedProviderIds: readonly string[];
  /** Stores a short-lived verification value the way the authentication server stores its own. */
  storeVerificationValue: (value: {
    identifier: string;
    value: string;
    expiresAt: Date;
  }) => Promise<void>;
}

/** The DNS TXT record an administrator publishes to prove control of a provider's domain. */
export interface SsoDomainVerificationToken {
  /** The record's name. */
  record: string;
  /** The record's value. */
  token: string;
}

/** A registered provider and the DNS TXT record that will verify its domain. */
export interface SsoRegistered {
  provider: SsoStoredProvider;
  domainVerification: SsoDomainVerificationToken;
}

/**
 * A SAML identity provider's metadata document to read, for one organization. The caller has
 * already fetched a metadata URL through its outbound guard; the port only ever reads XML.
 */
export interface SsoSamlMetadataInput {
  organizationId: string;
  xml: string;
}

/**
 * What a SAML identity provider's metadata says, in the three values a provider is configured with
 * by hand: the IdP's entity id, its single sign-on URL, and its signing certificates (PEM, in the
 * order the document lists them; more than one while the IdP rotates its key). Nothing else in the
 * document is kept.
 */
export interface SsoSamlIdpMetadata {
  entityId: string;
  ssoUrl: string;
  certificates: string[];
}

/** One check of a connection test. */
export interface SsoConnectionCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

/** The result of a connection test: whether every check passed, and each check. */
export interface SsoConnectionTestResult {
  ok: boolean;
  checks: SsoConnectionCheck[];
}

/**
 * Single sign-on administration. Each operation resolves the organization it acts for (named in the
 * input for `register`, else the organization that owns the provider) and refuses unless that
 * organization holds the `sso` entitlement.
 */
export interface SsoPort {
  /**
   * Validates and writes a new provider, and stores its domain-verification token. Refuses an
   * organization at its provider limit, a provider id already taken or reserved, and a configuration
   * the identity provider's own checks reject.
   */
  register(
    input: SsoRegisterInput,
    ctx: SsoWriteContext,
  ): Promise<PortResult<SsoRegistered>>;
  /**
   * Merges an edit into a provider. Changing the domain un-verifies it; changing who the provider's
   * identities are (the issuer, the client id, the IdP entity id or sign-on URL) is refused while
   * any account still signs in through it.
   */
  update(
    input: SsoUpdateInput,
    ctx: SsoWriteContext,
  ): Promise<PortResult<SsoStoredProvider>>;
  /** Removes a provider and the sign-in accounts linked through it. */
  delete(input: SsoOwnedProviderRef): Promise<PortResult<{ deleted: true }>>;
  requestDomainVerification(
    input: SsoProviderRef,
    ctx: SsoPortContext,
  ): Promise<PortResult<SsoDomainVerificationToken>>;
  verifyDomain(
    input: SsoProviderRef,
    ctx: SsoPortContext,
  ): Promise<PortResult<{ verified: true }>>;
  test(
    input: SsoProviderRef,
    ctx: SsoPortContext,
  ): Promise<PortResult<SsoConnectionTestResult>>;
  /**
   * Reads a SAML identity provider's metadata document into the values a provider is configured
   * with (#8363). Writes nothing. Refuses, as `invalid`, a document that is not SAML metadata, one
   * that describes a service provider rather than an identity provider, and one without a single
   * sign-on URL or a signing certificate.
   */
  readSamlMetadata(input: SsoSamlMetadataInput): Promise<PortResult<SsoSamlIdpMetadata>>;
}

/**
 * The optional member a registered extension module carries to provide single sign-on
 * administration. A module without it does not provide the capability.
 */
export interface SsoPortProvider {
  sso?: SsoPort;
}

// ── The activity export port ─────────────────────────────────────────────────────────────────

/**
 * Every operation of {@link ActivityExportPort}, as data. An implementation and its tests
 * enumerate this list, so an operation added to the port without a gate, or without a test case,
 * is visible.
 */
export const ACTIVITY_EXPORT_PORT_OPERATIONS = [
  "exportCsv",
] as const satisfies readonly (keyof ActivityExportPort)[];

/** One operation name of {@link ActivityExportPort}. */
export type ActivityExportPortOperation =
  (typeof ACTIVITY_EXPORT_PORT_OPERATIONS)[number];

/** One entry of an organization's activity log, as the export reads it. */
export interface ActivityExportEntry {
  /** When the event was recorded. */
  ts: Date;
  /** The user who acted. */
  actorId: string;
  /** That user's email address, or null when the user no longer exists. */
  actorEmail: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  /** Whether the action was allowed. */
  decision: boolean;
  reason: string | null;
  /** The resource's display name as recorded with the event, or null. */
  resourceName: string | null;
}

/**
 * Reads up to `limit` entries of one organization's activity log, newest first. The activity log
 * belongs to the caller: the port reads it only through this function, and only for the
 * organization it has decided is entitled.
 */
export type ActivityLogReader = (query: {
  organizationId: string;
  limit: number;
}) => Promise<readonly ActivityExportEntry[]>;

/** What the caller gives every {@link ActivityExportPort} operation. */
export interface ActivityExportPortContext {
  readEntries: ActivityLogReader;
}

/** The organization whose activity log is exported. */
export interface ActivityExportInput {
  organizationId: string;
}

/**
 * Activity log export. Each operation refuses unless the organization it names holds the
 * `activityExport` entitlement, and reads nothing when it refuses.
 */
export interface ActivityExportPort {
  /** The organization's activity log as a CSV document: a header row, then one row per entry. */
  exportCsv(
    input: ActivityExportInput,
    ctx: ActivityExportPortContext,
  ): Promise<PortResult<string>>;
}

/**
 * The optional member a registered extension module carries to provide activity log export. A
 * module without it does not provide the capability.
 */
export interface ActivityExportPortProvider {
  activityExport?: ActivityExportPort;
}

// ── The advanced alerting port ───────────────────────────────────────────────────────────────

/**
 * Every operation of {@link AdvancedAlertingPort}, as data. An implementation and its tests
 * enumerate this list, so an operation added to the port without a gate, or without a test case,
 * is visible.
 */
export const ADVANCED_ALERTING_PORT_OPERATIONS = [
  "securityEvent",
  "decision",
] as const satisfies readonly (keyof AdvancedAlertingPort)[];

/** One operation name of {@link AdvancedAlertingPort}. */
export type AdvancedAlertingPortOperation =
  (typeof ADVANCED_ALERTING_PORT_OPERATIONS)[number];

/** How severe an alert is, lowest first. */
export type AlertSeverityName = "info" | "warning" | "critical";

/**
 * The fields of one alert event, as the caller's alert pipeline stores and matches them. Every
 * field except the title is optional.
 */
export interface AlertEventFields {
  title: string;
  summary?: string;
  severity?: AlertSeverityName;
  actor_id?: string;
  action?: string;
  resource_type?: string;
  resource_id?: string;
  reason?: string;
  job_id?: string;
  job_type?: string;
  project_id?: string;
  connector_slug?: string;
  link?: string;
}

/** One security alert for one organization: its event key and its fields. */
export interface SecurityAlert {
  organizationId: string;
  /** A security event key, `authz.` followed by the event's segments. */
  eventKey: string;
  fields: AlertEventFields;
}

/**
 * What the caller's alert catalog says about event keys. The catalog belongs to the caller: the
 * port names and labels events only through these functions.
 */
export interface AlertCatalog {
  /** The event key of an authorization decision on `resourceType` for `action`. */
  decisionKey(resourceType: string, action: string, allowed: boolean): string;
  /** Whether `eventKey` is a security event key. */
  isSecurityKey(eventKey: string): boolean;
  /** The human label of `eventKey`. */
  label(eventKey: string): string;
}

/**
 * What the caller gives every {@link AdvancedAlertingPort} operation. The alert pipeline (rules,
 * channels, throttling, dispatch) belongs to the caller; the port reaches it only through
 * `matches` and `deliver`.
 */
export interface AdvancedAlertingPortContext {
  catalog: AlertCatalog;
  /**
   * Whether an enabled rule of the alert's organization would deliver it. Reads only; asked before
   * the entitlement, so an organization with no rule for the event costs no entitlement read.
   */
  matches(alert: SecurityAlert): Promise<boolean>;
  /** Delivers the alert through the caller's pipeline, and answers how many deliveries it created. */
  deliver(alert: SecurityAlert): Promise<number>;
}

/** An authorization decision the policy decision point made, to be raised as a security alert. */
export interface AuthorizationDecisionInput {
  organizationId: string;
  /** The user who asked. */
  actorId: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  allowed: boolean;
}

/** What an operation that delivered answers: how many deliveries it created. */
export interface SecurityAlertOutcome {
  deliveries: number;
}

/**
 * Security-event alerting. Each operation builds or checks the alert, and when an enabled rule of
 * the organization would deliver it, refuses unless that organization holds the
 * `advancedAlerting` entitlement. It delivers nothing when it refuses.
 */
export interface AdvancedAlertingPort {
  /** Raises a security event a surface of the caller produced, for example a grant change. */
  securityEvent(
    input: SecurityAlert,
    ctx: AdvancedAlertingPortContext,
  ): Promise<PortResult<SecurityAlertOutcome>>;
  /** Builds the security alert of an authorization decision and raises it. */
  decision(
    input: AuthorizationDecisionInput,
    ctx: AdvancedAlertingPortContext,
  ): Promise<PortResult<SecurityAlertOutcome>>;
}

/**
 * The optional member a registered extension module carries to provide security-event alerting.
 * A module without it does not provide the capability.
 */
export interface AdvancedAlertingPortProvider {
  advancedAlerting?: AdvancedAlertingPort;
}

// ── Identity governance ──────────────────────────────────────────────────────────────────────
//
// The capability ids, the sign-in policy decision and the group port of the editions wave's
// identity features: enforced single sign-on, SCIM provisioning, identity-provider group mapping,
// audit-log streaming, the session policy and the second-factor requirement. Each feature has its
// own capability id, so a plan or a licence grants them one by one.

/**
 * The capability ids of the identity features, as data. Each is the name of an entitlement switch
 * the application reads for the target organization:
 *
 * - `enforcedSso`: members of the organization must sign in through its identity provider.
 * - `scim`: the organization's identity provider provisions and deprovisions its members.
 * - `groupMapping`: identity-provider groups decide team membership and the member role.
 * - `auditStream`: the organization's activity log is streamed to a destination it owns.
 * - `sessionPolicy`: the organization limits how long a session lives and may stay idle.
 * - `requireSecondFactor`: the organization requires its members to prove a second factor.
 */
export const IDENTITY_CAPABILITIES = [
  "enforcedSso",
  "scim",
  "groupMapping",
  "auditStream",
  "sessionPolicy",
  "requireSecondFactor",
] as const;

/** One identity capability id. */
export type IdentityCapability = (typeof IDENTITY_CAPABILITIES)[number];

/** Whether an unknown value is one of the {@link IDENTITY_CAPABILITIES}. */
export function isIdentityCapability(value: unknown): value is IdentityCapability {
  return (
    typeof value === "string" &&
    IDENTITY_CAPABILITIES.some((capability) => capability === value)
  );
}

// ── The sign-in policy decision ──────────────────────────────────────────────────────────────

/**
 * What a session must do before it may act in an organization, as data. Each is a step-up the
 * application shows the person:
 *
 * - `sso`: sign in again through the organization's identity provider.
 * - `second_factor`: prove a second factor the person already has.
 * - `enrol_second_factor`: set up a second factor, then prove it.
 * - `reauthenticate`: the session is too old or was idle too long; sign in again.
 */
export const SIGN_IN_POLICY_STEP_UPS = [
  "sso",
  "second_factor",
  "enrol_second_factor",
  "reauthenticate",
] as const;

/** One step-up of {@link SIGN_IN_POLICY_STEP_UPS}. */
export type SignInPolicyStepUp = (typeof SIGN_IN_POLICY_STEP_UPS)[number];

/**
 * The answer of the sign-in policy gate for one session entering one organization: `ok`, or the
 * step-up the session must complete first.
 *
 * A step-up names the capability whose policy asked for it, so a surface can explain which rule
 * applies, and carries a sentence that is safe to show the person as it is.
 */
export type SignInPolicyDecision =
  | { kind: "ok" }
  | {
      kind: SignInPolicyStepUp;
      capability: IdentityCapability;
      message: string;
    };

/** The `ok` decision: the session may act in the organization. */
export const SIGN_IN_POLICY_OK: SignInPolicyDecision = { kind: "ok" };

// ── The sign-in policy port ──────────────────────────────────────────────────────────────────

/** An organization's second-factor and session-lifetime settings. */
export interface SignInPolicySettings {
  requireSecondFactor: boolean;
  secondFactorPhishingResistantOnly: boolean;
  requireIdpMfaClaim: boolean;
  /** Absolute session lifetime in minutes; null is the instance default. */
  sessionMaxAgeMinutes: number | null;
  /** Idle timeout in minutes; null is none. */
  sessionIdleMinutes: number | null;
}

/** Why a sign-in policy change was refused. */
export type SignInPolicyRefusalCode =
  | "PERSONAL_ORGANIZATION"
  | "NOT_AN_OWNER"
  | "OUT_OF_BOUNDS"
  | "ENTITLEMENT_REQUIRED"
  | "OWNER_NEEDS_SECOND_FACTOR"
  | "OWNER_NEEDS_PASSKEY";

/** A refusal: its code, a sentence safe to show, and the capability an entitlement refusal names. */
export interface SignInPolicyRefusal {
  code: SignInPolicyRefusalCode;
  message: string;
  capability?: IdentityCapability;
}

/** One owner's change to one organization's policy: only the settings named change. */
export interface SignInPolicyUpdate {
  organizationId: string;
  /** The person making the change; the module checks they are an active owner. */
  userId: string;
  patch: Partial<SignInPolicySettings>;
}

/** A change's answer: the settings now in force and whether this call changed them, or its refusal. */
export type SignInPolicyUpdateResult =
  | { ok: true; value: { policy: SignInPolicySettings; changed: boolean } }
  | { ok: false; refusal: SignInPolicyRefusal };

/**
 * Changing an organization's second-factor and session-lifetime policy, for a caller the
 * application has already authenticated by any credential (a browser session, a CLI token, the
 * approver of an agent's request). The module decides every rule: owners only, the bounds, the plan
 * (the second-factor settings need `requireSecondFactor`, the lifetimes `sessionPolicy`; relaxing to
 * the defaults never needs a plan), and an owner holding the factor they are about to require.
 */
export interface SignInPolicyPort {
  update(input: SignInPolicyUpdate): Promise<SignInPolicyUpdateResult>;
}

/**
 * The optional member a registered extension module carries to change the sign-in policy. A module
 * without it does not provide the capability, and every change answers the plan refusal.
 */
export interface SignInPolicyPortProvider {
  signInPolicy?: SignInPolicyPort;
}

// ── The identity group port ──────────────────────────────────────────────────────────────────

/**
 * Every operation of {@link IdentityGroupsPort}, as data. An implementation and its tests enumerate
 * this list, so an operation added to the port without a test case is visible.
 */
export const IDENTITY_GROUPS_PORT_OPERATIONS = [
  "reconcileGroups",
  "isTeamManaged",
] as const satisfies readonly (keyof IdentityGroupsPort)[];

/** One operation name of {@link IdentityGroupsPort}. */
export type IdentityGroupsPortOperation =
  (typeof IDENTITY_GROUPS_PORT_OPERATIONS)[number];

/** One member of one organization. */
export interface OrganizationMemberRef {
  organizationId: string;
  userId: string;
}

/** One team of one organization. */
export interface OrganizationTeamRef {
  organizationId: string;
  teamId: string;
}

/** What one group reconcile changed for one member. */
export interface GroupReconcileResult {
  /** The teams the member was added to. */
  teamsAdded: readonly string[];
  /** The teams the member was removed from. */
  teamsRemoved: readonly string[];
  /** The member role that was written, or null when the role was left as it was. */
  roleSet: string | null;
}

/** The reconcile result that changed nothing. */
export const GROUP_RECONCILE_UNCHANGED: GroupReconcileResult = {
  teamsAdded: [],
  teamsRemoved: [],
  roleSet: null,
};

/**
 * Identity-provider groups applied to an organization's members.
 *
 * `reconcileGroups` makes one member's team memberships and member role match what the
 * organization's one group source says about them. It runs after a sign-in that carried group
 * claims, after a SCIM group change, after a mapping change, after a reactivation and in the daily
 * sweep. It refuses unless the organization holds the `groupMapping` entitlement.
 *
 * `isTeamManaged` answers whether a team's membership is managed by the identity provider, in
 * which case a person's hand edit of it is refused. It is deliberately NOT gated by the
 * entitlement: when a licence or a contract lapses, a linked team stays managed, because
 * enforcement keeps enforcing and only its settings become read-only.
 */
export interface IdentityGroupsPort {
  reconcileGroups(input: OrganizationMemberRef): Promise<PortResult<GroupReconcileResult>>;
  isTeamManaged(input: OrganizationTeamRef): Promise<boolean>;
}

/**
 * The optional member a registered extension module carries to apply identity-provider groups. A
 * module without it does not provide the capability, and no team is managed.
 */
export interface IdentityGroupsPortProvider {
  identityGroups?: IdentityGroupsPort;
}
