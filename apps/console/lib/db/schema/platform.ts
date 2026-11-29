// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The platform-operator schema lives in @repo/platform (owned by the staff app, alethialabs-io/web:apps/admin).
// Re-exported here because the console is the sole migration owner, so its drizzle-kit schema barrel
// must see these tables to create them. The operator logic lives in alethialabs-io/web:apps/admin; the
// console writes these tables in two places only: the test-organization operations record
// `platform_audit` rows (lib/test-org/operations.ts), and a contract activation records its
// `enterprise_contract` row (lib/enterprise-plan/). Mirrors how @repo/support is wired.

export * from "@repo/platform/schema";
