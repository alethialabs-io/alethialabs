"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "Release emails" switch in the account dialog: one email per official Alethia release. Opt-in,
// so it reads off until the person turns it on. Its state is Resend's (app/server/actions/
// release-emails.ts), so a person who unsubscribed from an email's own link sees it off here too.
// Where release emails are not offered (a self-managed instance), nothing renders.

import { useQuery } from "@tanstack/react-query";
import { Switch } from "@repo/ui/switch";
import { SectionHeading } from "@repo/ui/section-heading";
import {
	getReleaseEmails,
	setReleaseEmails,
	type ReleaseEmailsState,
} from "@/app/server/actions/release-emails";
import { ActionFailure } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";

/** The cache key for the signed-in user's release-email state. One entry per person. */
export function releaseEmailsKey(userId: string) {
	return ["account", "release-emails", userId] as const;
}

/** Reads the state through the server action, raising its failure so the query shows an error. */
async function fetchReleaseEmails(): Promise<ReleaseEmailsState> {
	const result = await getReleaseEmails();
	if (!result.ok) throw new ActionFailure(result.error);
	return result.data;
}

/** The cached state with `subscribed` set, for the optimistic patch. Anything else is left as it is. */
export function withSubscribed(current: unknown, subscribed: boolean): unknown {
	if (typeof current !== "object" || current === null || !("available" in current) || current.available !== true) {
		return current;
	}
	return { available: true, subscribed };
}

/** Props for {@link ReleaseEmailsSetting}. */
interface ReleaseEmailsSettingProps {
	/** The signed-in user, whose own address the switch acts on. */
	userId: string;
	/** Whether the dialog is open: the state is fetched only once it is. */
	open: boolean;
}

/** The switch, with its heading and what it promises. Renders nothing until release emails are known to be offered. */
export function ReleaseEmailsSetting({ userId, open }: ReleaseEmailsSettingProps) {
	const key = releaseEmailsKey(userId);
	const { data } = useQuery({
		queryKey: key,
		queryFn: fetchReleaseEmails,
		enabled: open,
		staleTime: 60_000,
	});
	const change = useActionMutation((subscribed: boolean) => setReleaseEmails({ subscribed }), {
		invalidates: [key],
		optimistic: [{ key, update: (current, subscribed) => withSubscribed(current, subscribed) }],
		successMessage: (next) =>
			next.subscribed ? "Release emails on. You'll get one email per release." : "Release emails off.",
	});

	if (!data?.available) return null;

	return (
		<>
			<div className="h-px bg-border" />
			<SectionHeading
				title="Release emails"
				level={4}
				description="One email when a new Alethia release ships. No marketing. Every email has a one-click unsubscribe."
				actions={
					<Switch
						checked={data.subscribed}
						disabled={change.isPending}
						aria-busy={change.isPending || undefined}
						onCheckedChange={(next) => change.submit(next)}
						aria-label="Release emails"
					/>
				}
			/>
		</>
	);
}
