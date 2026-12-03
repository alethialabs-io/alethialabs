"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "Release emails" switch in the account dialog: one email per official Alethia release. On by
// default for account holders (lib/release-emails/subscription.ts), and this is where they turn it
// off. Its state is the SES contact list's, read over the GET read router (`orpc.account.releaseEmails`)
// and written by a server action (app/server/actions/release-emails.ts), so a person who unsubscribed
// from an email's own link sees it off here too.
// Where release emails are not offered (a self-managed instance), nothing renders.

import { useQuery } from "@tanstack/react-query";
import { Switch } from "@repo/ui/switch";
import { SectionHeading } from "@repo/ui/section-heading";
import { setReleaseEmails } from "@/app/server/actions/release-emails";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";

/** The cached state with `subscribed` set, for the optimistic patch. Anything else is left as it is. */
export function withSubscribed(current: unknown, subscribed: boolean): unknown {
	if (typeof current !== "object" || current === null || !("available" in current) || current.available !== true) {
		return current;
	}
	return { available: true, subscribed };
}

/** Props for {@link ReleaseEmailsSetting}. */
interface ReleaseEmailsSettingProps {
	/** Whether the dialog is open: the state is fetched only once it is. */
	open: boolean;
}

/** The switch, with its heading and what it promises. Renders nothing until release emails are known to be offered. */
export function ReleaseEmailsSetting({ open }: ReleaseEmailsSettingProps) {
	const key = orpc.account.releaseEmails.queryKey();
	const { data } = useQuery({
		...orpc.account.releaseEmails.queryOptions(),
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
