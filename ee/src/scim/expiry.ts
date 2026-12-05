// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Credential expiry notices (editions identity spec Q15): every SCIM credential expires (one year
// by default), and the organization's owners are emailed 30 days and again 7 days before a live
// credential does, so a rotation is never a surprise outage of provisioning.
//
// The worker runs in every console process. Each notice is sent once per credential and threshold:
// a pass takes a transaction-scoped advisory lock (so two processes never send the same notice) and
// records each notice it sent as a `verification` row whose identifier names the credential and the
// threshold, expiring with the credential. No table of its own is needed.

import { sql } from "drizzle-orm";
import type { CoreContext, OwnerNotice } from "@/lib/enterprise";
import { bool, date, type ScimQueryRunner, str } from "./rows";

/** How many days before expiry the owners are told, largest first. */
export const EXPIRY_NOTICE_DAYS = [30, 7] as const;

/** How often a pass runs, and how long after start the first one does. */
const PASS_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_PASS_DELAY_MS = 60 * 1000;

/** The advisory lock key of a pass ("scim-exp" as an integer). */
const ADVISORY_LOCK_KEY = 0x7363696d;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A live credential nearing its expiry. */
export interface ExpiringCredential {
	credentialId: string;
	organizationId: string;
	expiresAt: Date;
}

/** The threshold a credential has crossed at `now` (30 or 7), or null when it has crossed none. */
export function crossedThreshold(expiresAt: Date, now: Date): number | null {
	const daysLeft = (expiresAt.getTime() - now.getTime()) / DAY_MS;
	if (daysLeft <= 0) return null;
	let crossed: number | null = null;
	for (const days of EXPIRY_NOTICE_DAYS) if (daysLeft <= days) crossed = days;
	return crossed;
}

/** The `verification` identifier that records one sent notice. */
export function noticeIdentifier(credentialId: string, days: number): string {
	return `scim-credential-expiry:${credentialId}:${days}`;
}

/** The notice the owners receive for one credential. */
export function expiryNotice(credential: ExpiringCredential, now: Date): OwnerNotice {
	const daysLeft = Math.max(1, Math.ceil((credential.expiresAt.getTime() - now.getTime()) / DAY_MS));
	return {
		title: `A SCIM credential expires in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`,
		summary:
			`The SCIM credential ${credential.credentialId} expires on ${credential.expiresAt.toISOString().slice(0, 10)}. ` +
			"When it expires, your identity provider can no longer provision or deprovision members. " +
			"Create a new credential, give it to your identity provider, then revoke the old one.",
	};
}

/** Live credentials that expire within the largest notice window. */
async function expiringCredentials(db: ScimQueryRunner, now: Date): Promise<ExpiringCredential[]> {
	const horizon = new Date(now.getTime() + EXPIRY_NOTICE_DAYS[0] * DAY_MS);
	const rows = await db.execute(sql`
		select c.credential_id, mc.provisioning_domain_id, c.expires_at
		  from scim_managed_credential c
		  join scim_managed_connection mc on mc.id = c.connection_record_id
		 where c.status = 'active' and mc.status = 'active'
		   and c.expires_at > ${now.toISOString()}::timestamptz
		   and c.expires_at <= ${horizon.toISOString()}::timestamptz
	`);
	return rows.map((row) => ({
		credentialId: str(row, "credential_id", "expiring credential"),
		organizationId: str(row, "provisioning_domain_id", "expiring credential"),
		expiresAt: date(row, "expires_at", "expiring credential"),
	}));
}

/** What a pass needs: a transactional database and the owner email. */
export interface ExpiryDeps {
	db: CoreContext["db"];
	emailOrgOwners: CoreContext["emailOrgOwners"];
}

/**
 * One pass: emails the owners of every organization with a credential that has crossed a notice
 * threshold not yet noticed, and records each notice. Answers how many notices were sent. A pass
 * that another process holds the lock for sends nothing.
 */
export async function runExpiryPass(deps: ExpiryDeps, now: Date = new Date()): Promise<number> {
	return deps.db.transaction(async (tx) => {
		const locked = await tx.execute(sql`select pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}) as locked`);
		if (locked[0] === undefined || !bool(locked[0], "locked", "advisory lock")) return 0;
		let sent = 0;
		for (const credential of await expiringCredentials(tx, now)) {
			const days = crossedThreshold(credential.expiresAt, now);
			if (days === null) continue;
			const identifier = noticeIdentifier(credential.credentialId, days);
			const seen = await tx.execute(sql`select 1 from verification where identifier = ${identifier} limit 1`);
			if (seen.length > 0) continue;
			await deps.emailOrgOwners(credential.organizationId, expiryNotice(credential, now));
			await tx.execute(sql`
				insert into verification (identifier, value, expires_at)
				values (${identifier}, ${credential.organizationId}, ${credential.expiresAt.toISOString()}::timestamptz)
			`);
			sent++;
		}
		return sent;
	});
}

/** Starts the expiry worker and answers how to stop it. A failed pass is logged; the next one runs. */
export function startExpiryWorker(deps: ExpiryDeps): () => void {
	const pass = (): void => {
		runExpiryPass(deps).catch((err) => console.error("[scim] the credential expiry pass failed", err));
	};
	const first = setTimeout(pass, FIRST_PASS_DELAY_MS);
	const every = setInterval(pass, PASS_INTERVAL_MS);
	first.unref?.();
	every.unref?.();
	return () => {
		clearTimeout(first);
		clearInterval(every);
	};
}
