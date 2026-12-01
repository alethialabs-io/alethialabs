// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { LEGAL_ENTITY } from "@repo/legal/entity";
import type { Metadata } from "next";
import { LegalShell } from "@/components/legal/legal-shell";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Company information",
	description: "Registered company and contact information for Alethia Labs.",
};

/**
 * Publishes the registered operator details required for the hosted service.
 *
 * The NRA e-shop registration number (Наредба Н-18) is shown only once it exists: while
 * `LEGAL_ENTITY.eShopRegistrationNumber` is null the line is not rendered at all, rather than
 * saying it is pending (explainer item 22, accepted 2026-12-01). The launch change that sets it is
 * the one that switches direct card checkout on, so the line appears with the first sale.
 */
export default function ImprintPage() {
	const publicPhone = process.env[LEGAL_ENTITY.publicPhoneEnvironmentVariable];
	const eShopNumber: string | null = LEGAL_ENTITY.eShopRegistrationNumber;

	return (
		<LegalShell title="Company information" lastUpdated="December 31, 2026">
			<h2>Service operator</h2>
			<p>
				<strong>{LEGAL_ENTITY.legalName}</strong> (
				{LEGAL_ENTITY.legalNameBulgarian})
				<br />
				{LEGAL_ENTITY.legalForm} ({LEGAL_ENTITY.legalFormBulgarian})
				<br />
				Bulgarian Unified Identification Code (EIK):{" "}
				{LEGAL_ENTITY.registrationNumber}
				<br />
				VAT number: {LEGAL_ENTITY.vatNumber}
				<br />
				{eShopNumber ? (
					<>
						E-shop registration number (NRA, Наредба Н-18): {eShopNumber}
						<br />
					</>
				) : null}
				Manager: {LEGAL_ENTITY.manager} ({LEGAL_ENTITY.managerBulgarian})
			</p>

			<h2>Registered office and contact</h2>
			<p>
				{LEGAL_ENTITY.registeredAddress}
				<br />
				{LEGAL_ENTITY.registeredAddressBulgarian}
				<br />
				Email:{" "}
				<a href={`mailto:${LEGAL_ENTITY.contactEmail}`}>
					{LEGAL_ENTITY.contactEmail}
				</a>
				{publicPhone ? (
					<>
						<br />
						Phone: <a href={`tel:${publicPhone}`}>{publicPhone}</a>
					</>
				) : null}
			</p>

			<p>
				Self-hosted deployments are operated by the person or organization that
				deploys them; that operator is responsible for its own company and
				privacy information.
			</p>
		</LegalShell>
	);
}
