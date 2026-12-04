// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Every read and write of the second factor and session policy, as SQL through `core.db` (the
// tables are core's: `user_second_factor`, `passkey`, `session`, `org_sign_in_policy`; spec §3).
// The rules live in ./second-factor, ./policy-write and ./gate, which reach the database only
// through the {@link SessionPolicyStore} built here, so each rule is tested against an in-memory
// store and these statements against real Postgres (tests/integration/second-factor-*,
// tests/integration/sign-in-policy-*).
//
// Two statements carry a guarantee of their own rather than leaving it to the caller:
//
// - accepting a TOTP code moves `last_used_at` forward only if it is behind the code's step, so two
//   requests carrying the same code cannot both be accepted;
// - consuming a recovery code removes its hash only where it is present, in one statement, so a
//   code is used once however many requests carry it.

import { type SQL, sql } from "drizzle-orm";
import type { SessionSecondFactorKind } from "@/lib/db/schema";
import type { EncryptedSecret } from "@/types/jsonb.types";
import type { ScopeQueryRunner } from "../scope";
import type { HeldFactors, SessionPolicyColumns } from "./evaluate";
import { TOTP_PERIOD_SECONDS } from "./totp";

/** Failed codes in a row that lock the factor. */
export const MAX_FAILED_ATTEMPTS = 5;

/** How long a locked factor stays locked. */
export const LOCKOUT_MINUTES = 15;

/** A person's authenticator-app factor, as the rules read it. */
export interface StoredFactor {
  id: string;
  /** The seed, sealed under the instance keyring. */
  sealedSeed: EncryptedSecret;
  /** Confirmed with a code; an unconfirmed enrolment counts for nothing. */
  verified: boolean;
  /** Unused recovery codes. */
  recoveryCodesLeft: number;
  /** Locked by repeated failures, now. */
  locked: boolean;
  /** The time step of the last accepted code, or null. */
  lastUsedStep: number | null;
}

/** The second-factor and session-policy statements, over one query runner. */
export interface SessionPolicyStore {
  /** The person's authenticator-app factor, or null. */
  readFactor(userId: string): Promise<StoredFactor | null>;
  /**
   * Stores a new, unconfirmed factor with `sealedSeed`, replacing an unconfirmed one. False when the
   * person already has a confirmed factor, which is left as it is.
   */
  startEnrolment(userId: string, sealedSeed: EncryptedSecret): Promise<boolean>;
  /**
   * Confirms an unconfirmed factor with the step of the code that proved it and the hashes of its
   * first recovery codes. False when it is no longer unconfirmed.
   */
  confirmEnrolment(factorId: string, step: number, recoveryCodeHashes: readonly string[]): Promise<boolean>;
  /** Accepts a code of `step` on a confirmed factor. False for a step at or before the last one. */
  acceptCode(factorId: string, step: number): Promise<boolean>;
  /** Counts one failed code, locking the factor at {@link MAX_FAILED_ATTEMPTS}. */
  recordFailure(factorId: string): Promise<void>;
  /** Removes one unused recovery code by its hash; the codes left, or null when it was not there. */
  consumeRecoveryCode(factorId: string, hash: string): Promise<number | null>;
  /** Replaces every recovery code of a confirmed factor. */
  replaceRecoveryCodes(factorId: string, hashes: readonly string[]): Promise<void>;
  /** Deletes the person's authenticator-app factor and its recovery codes. */
  removeFactor(userId: string): Promise<void>;
  /** Whether the session has proved a factor: a recorded proof, or a passkey sign-in. */
  sessionProvedFactor(sessionId: string): Promise<boolean>;
  /** Records that `sessionId` (of `userId`) proved a second factor of `kind`, now. */
  markSessionVerified(sessionId: string, userId: string, kind: SessionSecondFactorKind): Promise<void>;
  /** Which factors the person holds. */
  heldFactors(userId: string): Promise<HeldFactors>;
  /** Whether `providerRowId` is one of the organization's identity providers. */
  isOrgSsoProvider(providerRowId: string, organizationId: string): Promise<boolean>;
  /** Marks the session active now, at most once a minute (the idle timeout's clock). */
  touchSession(sessionId: string): Promise<void>;
  /** Whether the person is an active owner of the organization. */
  isActiveOwner(organizationId: string, userId: string): Promise<boolean>;
  /** Writes the second-factor and lifetime columns, leaving every other column of the row as it is. */
  writePolicy(organizationId: string, columns: SessionPolicyColumns, updatedBy: string): Promise<void>;
  /** Records whether the identity provider asserted MFA for the sign-in that created the session. */
  recordIdpMfa(sessionId: string, asserted: boolean): Promise<void>;
}

/** A column of a row, or a thrown error naming it. */
function column(row: unknown, name: string): unknown {
  if (typeof row !== "object" || row === null || !(name in row)) {
    throw new Error(`session-policy: row has no "${name}"`);
  }
  return Reflect.get(row, name);
}

/** A boolean column, or a thrown error. */
function bool(row: unknown, name: string): boolean {
  const value = column(row, name);
  if (typeof value === "boolean") return value;
  throw new Error(`session-policy: "${name}" is not a boolean`);
}

/** A string column, or a thrown error. */
function text(row: unknown, name: string): string {
  const value = column(row, name);
  if (typeof value === "string") return value;
  throw new Error(`session-policy: "${name}" is not text`);
}

/** An integer column (postgres-js hands int4 as a number), or a thrown error. */
function int(row: unknown, name: string): number {
  const value = column(row, name);
  if (typeof value === "number" && Number.isInteger(value)) return value;
  throw new Error(`session-policy: "${name}" is not an integer`);
}

/** A nullable integer column, or a thrown error. */
function intOrNull(row: unknown, name: string): number | null {
  return column(row, name) === null ? null : int(row, name);
}

/**
 * A sealed envelope read back as JSON text, checked field by field: an envelope this module cannot
 * read must not be handed to the keyring as if it were one.
 */
export function parseSealedSeed(json: string): EncryptedSecret {
  const value: unknown = JSON.parse(json);
  if (typeof value !== "object" || value === null) throw new Error("session-policy: the seed is not an envelope");
  const v: unknown = Reflect.get(value, "v");
  const iv: unknown = Reflect.get(value, "iv");
  const tag: unknown = Reflect.get(value, "tag");
  const data: unknown = Reflect.get(value, "data");
  const kid: unknown = Reflect.get(value, "kid");
  if (typeof v !== "number" || typeof iv !== "string" || typeof tag !== "string" || typeof data !== "string") {
    throw new Error("session-policy: the seed is not an envelope");
  }
  const envelope: EncryptedSecret = { v, iv, tag, data };
  if (typeof kid === "string") envelope.kid = kid;
  return envelope;
}

/** `array['a', 'b']::text[]` for a list of hashes. */
function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

/** The start of time step `step`, as SQL. */
function stepStart(step: number): SQL {
  return sql`to_timestamp(${step * TOTP_PERIOD_SECONDS})`;
}

/** The statements of {@link SessionPolicyStore} over `db`. */
export function sqlSessionPolicyStore(db: ScopeQueryRunner): SessionPolicyStore {
  return {
    async readFactor(userId) {
      const rows = await db.execute(sql`
        select id, secret::text as secret, verified_at is not null as verified,
               cardinality(recovery_code_hashes) as codes_left,
               coalesce(locked_until > now(), false) as locked,
               case when last_used_at is null then null
                    else floor(extract(epoch from last_used_at) / ${TOTP_PERIOD_SECONDS})::int end as last_used_step
        from user_second_factor
        where user_id = ${userId}
        limit 1
      `);
      const row: unknown = rows[0];
      if (row === undefined) return null;
      return {
        id: text(row, "id"),
        sealedSeed: parseSealedSeed(text(row, "secret")),
        verified: bool(row, "verified"),
        recoveryCodesLeft: int(row, "codes_left"),
        locked: bool(row, "locked"),
        lastUsedStep: intOrNull(row, "last_used_step"),
      };
    },

    async startEnrolment(userId, sealedSeed) {
      const rows = await db.execute(sql`
        insert into user_second_factor (user_id, secret)
        values (${userId}, ${JSON.stringify(sealedSeed)}::jsonb)
        on conflict (user_id) do update
          set secret = excluded.secret, recovery_code_hashes = '{}'::text[], failed_count = 0,
              locked_until = null, last_used_at = null, created_at = now()
          where user_second_factor.verified_at is null
        returning id
      `);
      return rows.length > 0;
    },

    async confirmEnrolment(factorId, step, recoveryCodeHashes) {
      const rows = await db.execute(sql`
        update user_second_factor
        set verified_at = now(), last_used_at = ${stepStart(step)}, failed_count = 0, locked_until = null,
            recovery_code_hashes = ${textArray(recoveryCodeHashes)}
        where id = ${factorId} and verified_at is null
        returning id
      `);
      return rows.length > 0;
    },

    async acceptCode(factorId, step) {
      const rows = await db.execute(sql`
        update user_second_factor
        set last_used_at = ${stepStart(step)}, failed_count = 0, locked_until = null
        where id = ${factorId} and verified_at is not null
          and (last_used_at is null or last_used_at < ${stepStart(step)})
        returning id
      `);
      return rows.length > 0;
    },

    async recordFailure(factorId) {
      await db.execute(sql`
        update user_second_factor
        set failed_count = case when failed_count + 1 >= ${MAX_FAILED_ATTEMPTS} then 0 else failed_count + 1 end,
            locked_until = case when failed_count + 1 >= ${MAX_FAILED_ATTEMPTS}
                                then now() + make_interval(mins => ${LOCKOUT_MINUTES})
                                else locked_until end
        where id = ${factorId}
      `);
    },

    async consumeRecoveryCode(factorId, hash) {
      const rows = await db.execute(sql`
        update user_second_factor
        set recovery_code_hashes = array_remove(recovery_code_hashes, ${hash}), failed_count = 0, locked_until = null
        where id = ${factorId} and verified_at is not null and ${hash} = any(recovery_code_hashes)
        returning cardinality(recovery_code_hashes) as codes_left
      `);
      const row: unknown = rows[0];
      return row === undefined ? null : int(row, "codes_left");
    },

    async replaceRecoveryCodes(factorId, hashes) {
      await db.execute(sql`
        update user_second_factor set recovery_code_hashes = ${textArray(hashes)}
        where id = ${factorId} and verified_at is not null
      `);
    },

    async removeFactor(userId) {
      await db.execute(sql`delete from user_second_factor where user_id = ${userId}`);
    },

    async sessionProvedFactor(sessionId) {
      const rows = await db.execute(sql`
        select (second_factor_verified_at is not null or coalesce(sign_in_method = 'passkey', false)) as proved
        from session where id = ${sessionId} limit 1
      `);
      const row: unknown = rows[0];
      return row !== undefined && bool(row, "proved");
    },

    async markSessionVerified(sessionId, userId, kind) {
      await db.execute(sql`
        update session set second_factor_verified_at = now(), second_factor_kind = ${kind}
        where id = ${sessionId} and user_id = ${userId}
      `);
    },

    async heldFactors(userId) {
      const rows = await db.execute(sql`
        select exists (select 1 from user_second_factor where user_id = ${userId} and verified_at is not null) as totp,
               exists (select 1 from passkey where user_id = ${userId}) as passkey
      `);
      const row: unknown = rows[0];
      return { totp: bool(row, "totp"), passkey: bool(row, "passkey") };
    },

    async isOrgSsoProvider(providerRowId, organizationId) {
      const rows = await db.execute(sql`
        select 1 as found from sso_provider where id = ${providerRowId} and organization_id = ${organizationId} limit 1
      `);
      return rows.length > 0;
    },

    async touchSession(sessionId) {
      await db.execute(sql`
        update session set last_active_at = now()
        where id = ${sessionId} and (last_active_at is null or last_active_at < now() - interval '1 minute')
      `);
    },

    async isActiveOwner(organizationId, userId) {
      const rows = await db.execute(sql`
        select 1 as found from member
        where organization_id = ${organizationId} and user_id = ${userId} and status = 'active'
          and 'owner' = any(string_to_array(role, ','))
        limit 1
      `);
      return rows.length > 0;
    },

    async writePolicy(organizationId, columns, updatedBy) {
      await db.execute(sql`
        insert into org_sign_in_policy (org_id, require_second_factor, second_factor_phishing_resistant_only,
                                        require_idp_mfa_claim, session_max_age_minutes, session_idle_minutes,
                                        updated_at, updated_by)
        values (${organizationId}, ${columns.requireSecondFactor}, ${columns.secondFactorPhishingResistantOnly},
                ${columns.requireIdpMfaClaim}, ${columns.sessionMaxAgeMinutes}, ${columns.sessionIdleMinutes},
                now(), ${updatedBy})
        on conflict (org_id) do update
          set require_second_factor = excluded.require_second_factor,
              second_factor_phishing_resistant_only = excluded.second_factor_phishing_resistant_only,
              require_idp_mfa_claim = excluded.require_idp_mfa_claim,
              session_max_age_minutes = excluded.session_max_age_minutes,
              session_idle_minutes = excluded.session_idle_minutes,
              updated_at = now(), updated_by = excluded.updated_by
      `);
    },

    async recordIdpMfa(sessionId, asserted) {
      await db.execute(sql`update session set idp_mfa_asserted = ${asserted} where id = ${sessionId}`);
    },
  };
}
