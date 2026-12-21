// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { markOnboardingComplete } from "@/app/server/actions/onboarding";
import { AcceptInviteScreen } from "./accept-invite";
import { invitedAddressForToken } from "./invited-address-read";

interface AcceptInvitePageProps {
	searchParams: Promise<{ token?: string }>;
}

/**
 * `/invites/accept` — a server page so the server action that completes an invitee's setup is
 * handed to the client screen as a prop, rather than imported by a client module. It also resolves
 * the invited address from the link's token (`invited-address-read.ts`), so the link need not carry
 * the address in its query.
 */
export default async function AcceptInvitePage({ searchParams }: AcceptInvitePageProps) {
	const { token } = await searchParams;
	const invitedEmail = await invitedAddressForToken(token);
	return <AcceptInviteScreen completeSetup={markOnboardingComplete} invitedEmail={invitedEmail} />;
}
