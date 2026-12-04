// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// An in-memory {@link SessionPolicyStore} for this module's unit tests: the same answers as the SQL
// statements in ./store, on a clock the test controls. Not imported by ./index, so it is never part
// of the built module. The SQL itself is tested against real Postgres by the console's integration
// suite (tests/integration/second-factor-*, tests/integration/sign-in-policy-*).

import type { SessionSecondFactorKind, SessionSignInMethod } from "@/lib/db/schema";
import type { EncryptedSecret } from "@/types/jsonb.types";
import type { SessionPolicyColumns } from "./evaluate";
import { LOCKOUT_MINUTES, MAX_FAILED_ATTEMPTS, type SessionPolicyStore } from "./store";
import { TOTP_PERIOD_SECONDS } from "./totp";

/** One stored factor row. */
export interface MemoryFactor {
  id: string;
  userId: string;
  sealedSeed: EncryptedSecret;
  recoveryCodeHashes: string[];
  verifiedAt: Date | null;
  failedCount: number;
  lockedUntil: Date | null;
  lastUsedAt: Date | null;
}

/** One stored session row, as far as this module reads and writes it. */
export interface MemorySession {
  id: string;
  userId: string;
  signInMethod: SessionSignInMethod | null;
  secondFactorVerifiedAt: Date | null;
  secondFactorKind: SessionSecondFactorKind | null;
  lastActiveAt: Date | null;
  idpMfaAsserted: boolean | null;
}

/** The tables, open for a test to seed and read. */
export interface MemoryTables {
  factors: MemoryFactor[];
  sessions: MemorySession[];
  /** User ids holding at least one passkey. */
  passkeys: Set<string>;
  /** `${providerRowId}:${organizationId}` for each provider an organization owns. */
  ssoProviders: Set<string>;
  /** `${organizationId}:${userId}` for each active owner. */
  owners: Set<string>;
  policies: Map<string, SessionPolicyColumns & { updatedBy: string }>;
}

/** Empty tables. */
export function memoryTables(): MemoryTables {
  return {
    factors: [],
    sessions: [],
    passkeys: new Set(),
    ssoProviders: new Set(),
    owners: new Set(),
    policies: new Map(),
  };
}

/** The in-memory store over `tables`, on the clock `now`. */
export function memorySessionPolicyStore(tables: MemoryTables, now: () => Date): SessionPolicyStore {
  let nextId = 1;
  const byId = (id: string) => tables.factors.find((f) => f.id === id);
  const stepStart = (step: number) => new Date(step * TOTP_PERIOD_SECONDS * 1000);
  return {
    async readFactor(userId) {
      const f = tables.factors.find((row) => row.userId === userId);
      if (!f) return null;
      return {
        id: f.id,
        sealedSeed: f.sealedSeed,
        verified: f.verifiedAt !== null,
        recoveryCodesLeft: f.recoveryCodeHashes.length,
        locked: f.lockedUntil !== null && f.lockedUntil > now(),
        lastUsedStep: f.lastUsedAt === null ? null : Math.floor(f.lastUsedAt.getTime() / 1000 / TOTP_PERIOD_SECONDS),
      };
    },
    async startEnrolment(userId, sealedSeed) {
      const existing = tables.factors.find((row) => row.userId === userId);
      if (existing?.verifiedAt) return false;
      const row: MemoryFactor = {
        id: existing?.id ?? `factor-${nextId++}`,
        userId,
        sealedSeed,
        recoveryCodeHashes: [],
        verifiedAt: null,
        failedCount: 0,
        lockedUntil: null,
        lastUsedAt: null,
      };
      tables.factors = [...tables.factors.filter((f) => f.userId !== userId), row];
      return true;
    },
    async confirmEnrolment(factorId, step, hashes) {
      const f = byId(factorId);
      if (!f || f.verifiedAt) return false;
      Object.assign(f, {
        verifiedAt: now(),
        lastUsedAt: stepStart(step),
        failedCount: 0,
        lockedUntil: null,
        recoveryCodeHashes: [...hashes],
      });
      return true;
    },
    async acceptCode(factorId, step) {
      const f = byId(factorId);
      if (!f || !f.verifiedAt) return false;
      if (f.lastUsedAt !== null && f.lastUsedAt >= stepStart(step)) return false;
      Object.assign(f, { lastUsedAt: stepStart(step), failedCount: 0, lockedUntil: null });
      return true;
    },
    async recordFailure(factorId) {
      const f = byId(factorId);
      if (!f) return;
      if (f.failedCount + 1 >= MAX_FAILED_ATTEMPTS) {
        f.failedCount = 0;
        f.lockedUntil = new Date(now().getTime() + LOCKOUT_MINUTES * 60_000);
      } else {
        f.failedCount += 1;
      }
    },
    async consumeRecoveryCode(factorId, hash) {
      const f = byId(factorId);
      if (!f || !f.verifiedAt || !f.recoveryCodeHashes.includes(hash)) return null;
      Object.assign(f, {
        recoveryCodeHashes: f.recoveryCodeHashes.filter((h) => h !== hash),
        failedCount: 0,
        lockedUntil: null,
      });
      return f.recoveryCodeHashes.length;
    },
    async replaceRecoveryCodes(factorId, hashes) {
      const f = byId(factorId);
      if (f?.verifiedAt) f.recoveryCodeHashes = [...hashes];
    },
    async removeFactor(userId) {
      tables.factors = tables.factors.filter((f) => f.userId !== userId);
    },
    async sessionProvedFactor(sessionId) {
      const s = tables.sessions.find((row) => row.id === sessionId);
      return s !== undefined && (s.secondFactorVerifiedAt !== null || s.signInMethod === "passkey");
    },
    async markSessionVerified(sessionId, userId, kind) {
      const s = tables.sessions.find((row) => row.id === sessionId && row.userId === userId);
      if (s) Object.assign(s, { secondFactorVerifiedAt: now(), secondFactorKind: kind });
    },
    async heldFactors(userId) {
      return {
        totp: tables.factors.some((f) => f.userId === userId && f.verifiedAt !== null),
        passkey: tables.passkeys.has(userId),
      };
    },
    async isOrgSsoProvider(providerRowId, organizationId) {
      return tables.ssoProviders.has(`${providerRowId}:${organizationId}`);
    },
    async touchSession(sessionId) {
      const s = tables.sessions.find((row) => row.id === sessionId);
      if (!s) return;
      if (s.lastActiveAt === null || s.lastActiveAt.getTime() < now().getTime() - 60_000) s.lastActiveAt = now();
    },
    async isActiveOwner(organizationId, userId) {
      return tables.owners.has(`${organizationId}:${userId}`);
    },
    async writePolicy(organizationId, columns, updatedBy) {
      tables.policies.set(organizationId, { ...columns, updatedBy });
    },
    async recordIdpMfa(sessionId, asserted) {
      const s = tables.sessions.find((row) => row.id === sessionId);
      if (s) s.idpMfaAsserted = asserted;
    },
  };
}
