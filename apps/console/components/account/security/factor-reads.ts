"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE READS BEHIND SIGN-IN SECURITY (EDN-E9-UI, #8656): the signed-in person's own factors, their
// passkeys, and which of their organizations require a second factor.
//
// The first two are the enterprise session-policy module's own endpoints, read from the browser with
// the person's session (`authClient`), as the dialog already reads the linked sign-in providers:
// `/alethia/second-factor/status` (ee/src/session-policy/plugin.ts) and the passkey plugin's
// `/passkey/list-user-passkeys`. Neither answers a secret: the status is whether an app is set up,
// how many recovery codes are left and whether it is locked; a passkey row is its name, when it was
// added and what kind of device holds it. In a build without the module both endpoints answer 404,
// which is read as "not available" and the section is not drawn.
//
// The third is the read router's `account.secondFactorRequirements` (lib/rpc/procedures/account.ts).
//
// Fetched only once the dialog is OPEN (#6114): the shell mounts the dialog up to three times.

import { type QueryClient, useQuery } from "@tanstack/react-query";
import { authClient } from "@/lib/auth/client";
import { orpc } from "@/lib/rpc/client";

/** The person's factors, without any secret. */
export interface FactorStatus {
	/** False in a build without the session-policy module: there is nothing to set up. */
	available: boolean;
	/** The authenticator app, set up or still waiting for its first code; null when there is none. */
	totp: { verified: boolean; recoveryCodesLeft: number; locked: boolean } | null;
	/** Whether the person holds at least one passkey or security key. */
	passkey: boolean;
}

/** One passkey or security key, as the list shows it. */
export interface PasskeyRow {
	id: string;
	/** The name the person gave it; null when it was added without one. */
	name: string | null;
	createdAt: Date;
	/** `multiDevice`: a synced passkey; `singleDevice`: it lives on one device or key. */
	deviceType: string;
}

/** What a build without the module answers. */
const UNAVAILABLE: FactorStatus = { available: false, totp: null, passkey: false };

/** A property of an unknown value, when it is an object that has it. */
function prop(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** The module's status answer, parsed; anything it does not say is read as absent. */
export function parseFactorStatus(body: unknown): FactorStatus {
	const totp = prop(body, "totp");
	const left = prop(totp, "recoveryCodesLeft");
	return {
		available: true,
		totp:
			typeof totp === "object" && totp !== null
				? {
						verified: prop(totp, "verified") === true,
						recoveryCodesLeft: typeof left === "number" ? left : 0,
						locked: prop(totp, "locked") === true,
					}
				: null,
		passkey: prop(body, "passkey") === true,
	};
}

/** A passkey row of the plugin's list, or null when the row is not one. */
export function parsePasskeyRow(row: unknown): PasskeyRow | null {
	const id = prop(row, "id");
	if (typeof id !== "string") return null;
	const name = prop(row, "name");
	const created = prop(row, "createdAt");
	const deviceType = prop(row, "deviceType");
	return {
		id,
		name: typeof name === "string" && name.trim() !== "" ? name : null,
		createdAt: created instanceof Date ? created : new Date(typeof created === "string" ? created : 0),
		deviceType: typeof deviceType === "string" ? deviceType : "singleDevice",
	};
}

/** The status, or "not available" for a 404. Any other failure lands in the query's error state. */
async function readFactorStatus(): Promise<FactorStatus> {
	const res = await authClient.$fetch("/alethia/second-factor/status", { method: "GET" });
	if (res.error) {
		if (res.error.status === 404) return UNAVAILABLE;
		throw new Error("Couldn't read your second factors");
	}
	return parseFactorStatus(res.data);
}

/** The person's passkeys, oldest first. */
async function readPasskeys(): Promise<PasskeyRow[]> {
	const res = await authClient.passkey.listUserPasskeys();
	if (res.error) throw new Error("Couldn't list your passkeys");
	const rows: unknown[] = Array.isArray(res.data) ? res.data : [];
	return rows
		.map(parsePasskeyRow)
		.filter((row): row is PasskeyRow => row !== null)
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** The cache keys of the person's factors, per signed-in user. Not oRPC keys: these are auth endpoints. */
export const factorKeys = {
	all: (userId: string) => ["auth", "second-factor", userId] as const,
	status: (userId: string) => ["auth", "second-factor", userId, "status"] as const,
	passkeys: (userId: string) => ["auth", "second-factor", userId, "passkeys"] as const,
};

/** The person's factor status; fetched while `enabled`. */
export function useFactorStatus(userId: string, enabled: boolean) {
	return useQuery({ queryKey: factorKeys.status(userId), queryFn: readFactorStatus, enabled });
}

/** The person's passkeys; fetched while `enabled` (and only where the module is mounted). */
export function usePasskeys(userId: string, enabled: boolean) {
	return useQuery({ queryKey: factorKeys.passkeys(userId), queryFn: readPasskeys, enabled });
}

/** The organizations the person belongs to that require a second factor. */
export function useSecondFactorRequirements(enabled: boolean) {
	return useQuery({ ...orpc.account.secondFactorRequirements.queryOptions(), enabled });
}

/** Marks every read of the person's factors stale, after a change to them. */
export function refreshFactors(client: QueryClient, userId: string): Promise<void> {
	return client.invalidateQueries({ queryKey: factorKeys.all(userId) });
}
