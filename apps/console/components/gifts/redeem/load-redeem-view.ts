// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What `/gift/{code}` and `/pass/{code}` show (#8003), decided on the server: the link's state, then
// who is looking, then — for a signed-in person — the organizations they can choose.
//
// THE ORDER IS THE ORDER A PERSON MEETS THE ANSWERS. A link that is unknown, expired, withdrawn or
// already used says so before anyone is asked to sign in. A guest pass then asks about the PERSON
// (their own organization sent it, their email is unconfirmed, one of their organizations has paid,
// they have used a pass before) before they see a chooser, so an ineligible person never picks an
// organization only to be refused. When the person's only organization cannot take the code, its
// refusal is the screen rather than a chooser with nothing to choose.

import "server-only";
import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { getViewer } from "@/lib/auth/owner";
import { deploymentMode } from "@/lib/billing/config";
import { getServiceDb } from "@/lib/db";
import { user } from "@/lib/db/schema";
import { creditFor, passPersonRefusal, readRedeemChoices } from "@/lib/gifts/choices";
import { type CodePreview, previewCode } from "@/lib/gifts/preview";
import { firstName, type LinkKind, type RedeemScreenReason } from "./redeem-copy";
import { type LinkSummary, linkPath, type RedeemView } from "./redeem-model";

/** The refusal a link's own state ends the flow with, or null while it can still be redeemed. */
function stateRefusal(preview: Extract<CodePreview, { found: true }>): RedeemScreenReason | null {
	switch (preview.state) {
		case "redeemable":
			return null;
		case "expired":
			return "expired";
		case "revoked":
			return "revoked";
		case "redeemed":
			return "already_redeemed";
	}
}

/** The client-safe summary of a link that was found. */
function summaryOf(preview: Extract<CodePreview, { found: true }>, code: string): LinkSummary {
	return {
		kind: preview.kind,
		code,
		termDays: preview.termDays,
		termMonths: preview.kind === "gift" ? preview.termMonths : null,
		expiresAt: preview.expiresAt,
		sender: preview.kind === "pass" ? preview.sender : null,
	};
}

/**
 * The view for a link opened at `/{urlKind}/{rawCode}`. A code of the other kind is sent to its own
 * address; a self-managed deployment, which has no hosted plans, answers not found.
 */
export async function loadRedeemView(urlKind: LinkKind, rawCode: string): Promise<RedeemView> {
	if (deploymentMode() !== "hosted") notFound();
	const code = rawCode.trim();
	const viewer = await getViewer();
	const preview = await previewCode(code, viewer?.id ?? null);

	if (!preview.found) {
		return { step: "refused", reason: "invalid_code", ctx: { kind: preview.kind ?? urlKind }, code };
	}
	if (preview.kind !== urlKind) redirect(linkPath(preview.kind, code));

	const link = summaryOf(preview, code);
	const sender = firstName(link.sender?.name ?? null);
	const refused = stateRefusal(preview);
	if (refused) {
		return {
			step: "refused",
			reason: refused,
			ctx: { kind: preview.kind, expiresAt: preview.expiresAt, sender, mine: preview.mine },
			code,
		};
	}
	if (!viewer) return { step: "landing", link };

	const [person] = await getServiceDb()
		.select({ email: user.email, emailVerified: user.emailVerified })
		.from(user)
		.where(eq(user.id, viewer.id))
		.limit(1);
	if (!person) return { step: "landing", link };

	if (preview.kind === "pass") {
		const refusal = await passPersonRefusal(
			{ userId: viewer.id, email: person.email, emailVerified: person.emailVerified },
			preview.senderOrgId,
		);
		if (refusal) return { step: "refused", reason: refusal, ctx: { kind: "pass", expiresAt: preview.expiresAt, sender }, code };
	}

	const choices = await readRedeemChoices(viewer.id, creditFor(preview.kind, preview.termDays, preview.plan));
	const only = choices.length === 1 ? choices[0] : undefined;
	if (only && only.outcome.kind === "blocked" && only.outcome.reason !== "not_owner_or_admin") {
		return {
			step: "refused",
			reason: only.outcome.reason,
			ctx: {
				kind: preview.kind,
				expiresAt: preview.expiresAt,
				sender,
				org: { name: only.name, slug: only.slug },
				until: only.outcome.until,
				canChooseAgain: false,
			},
			code,
		};
	}
	return { step: "choose", link, email: person.email, choices };
}
