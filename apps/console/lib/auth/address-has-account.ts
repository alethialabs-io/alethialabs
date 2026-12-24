// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { eq, sql } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";

/**
 * Whether an account exists for `email`, compared case-insensitively. Read with the service role
 * because it runs before any session exists: on the sign-in request (does this address have an
 * account to sign in to?) and when the code email is written (is this code for a new account?).
 */
export async function addressHasAccount(email: string): Promise<boolean> {
	const [row] = await getServiceDb()
		.select({ id: user.id })
		.from(user)
		.where(eq(sql`lower(${user.email})`, email.trim().toLowerCase()))
		.limit(1);
	return Boolean(row);
}
