// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who is an INSTANCE ADMIN: the people who may create this self-hosted console's GitHub App
// (GIT-G8, #6882; founder ruling 2026-12-04).
//
// The answer is the deployment's own setting, `ALETHIA_INSTANCE_ADMINS` — a comma-separated list of
// email addresses, set by whoever runs the console, read the way `BREAKGLASS_OPERATORS` is
// (lib/breakglass/config.ts): trimmed, lower-cased, empty entries dropped, compared case-insensitively.
// Unset or empty means NOBODY is an instance admin, so the App setup is refused to everyone. It is
// never "the first person to sign up": a fresh instance on the internet could be claimed by a
// stranger that way.
//
// Organization owners are not instance admins by virtue of owning an org. The App is one per
// instance, shared by every org on it, so no one org's role can stand for it.
//
// AN EMAIL ONLY COUNTS WHEN IT IS VERIFIED. A person can type any address into a sign-up form; an
// unverified account that names an admin's address must not inherit the admin's right.
//
// The list itself is not secret from people who can sign in: a member who cannot set the App up is
// shown who can (the canvas's member view), because naming them is the shortest path to a fix.

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";

/** The environment variable holding the instance admins' emails. */
export const INSTANCE_ADMINS_ENV = "ALETHIA_INSTANCE_ADMINS";

/** A function that reads one environment value; `process.env` in production. */
export type ReadEnv = (key: string) => string | undefined;

const processEnv: ReadEnv = (key) => process.env[key];

/** The parsed, lower-cased, de-duplicated instance admin emails, in the order they were written. */
export function instanceAdminEmails(read: ReadEnv = processEnv): string[] {
	const seen = new Set<string>();
	for (const entry of (read(INSTANCE_ADMINS_ENV) ?? "").split(",")) {
		const email = entry.trim().toLowerCase();
		if (email) seen.add(email);
	}
	return [...seen];
}

/** Whether a person with this email is an instance admin. An unverified email never is. */
export function isInstanceAdminEmail(
	person: { email: string | null | undefined; emailVerified: boolean },
	read: ReadEnv = processEnv,
): boolean {
	if (!person.email || !person.emailVerified) return false;
	return instanceAdminEmails(read).includes(person.email.trim().toLowerCase());
}

/** The parts of a user this module reads. */
export interface InstanceAdminCandidate {
	email: string;
	emailVerified: boolean;
}

/** Reads one user's email and its verification, on the service role. Null when there is no such user. */
export async function readAdminCandidate(userId: string): Promise<InstanceAdminCandidate | null> {
	const [row] = await getServiceDb()
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	return row ?? null;
}

/** Whether the user with this id is an instance admin, read now — never from a cached answer. */
export async function isInstanceAdmin(userId: string, read: ReadEnv = processEnv): Promise<boolean> {
	const candidate = await readAdminCandidate(userId);
	return candidate !== null && isInstanceAdminEmail(candidate, read);
}
