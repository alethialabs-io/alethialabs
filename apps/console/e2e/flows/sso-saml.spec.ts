// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SAML single sign-on against a real IdP (EDN-E2, #6938). Runs in the `sso` project only, driven by
// .github/workflows/e2e-sso.yml, which starts Keycloak (fixtures/idp/start-keycloak.sh) beside the
// built console.
//
// The journey, as a customer would walk it:
//   1. An owner signs up, and the organization is put on the Enterprise plan (a billing row, the way
//      the operator plane grants one; buying the plan is billing's own e2e, not this one).
//   2. The owner registers Keycloak as a SAML provider in Settings → Single Sign-On, typing the
//      IdP's details by hand, and the provider shows "Pending domain".
//   3. Before the domain is verified, the Start URL refuses to sign anyone in.
//   4. The domain is marked verified through a TEST SEAM (a direct row update). Verification itself
//      reads a DNS TXT record, which a CI runner cannot publish; the seam stands in for that one read
//      and nothing else.
//   5. A person who has never used Alethia signs in at the Start URL through Keycloak's own login
//      page, and /dashboard lands them in the org's overview at /{org}: the IdP's organization, not
//      one of their own (#8978). Their membership is the least-privileged role, `member`, which the
//      PDP maps to the viewer bundle, and they own no organization.
//
// OIDC is not driven here; fixtures/idp/keycloak.ts says why.

import { CONSENT_LABELS } from "@repo/privacy/consent";
import { ACCEPTANCE_LABELS } from "@repo/legal/documents";
import { type Page, expect, test } from "@playwright/test";
import { samlSpUrls, samlSpEntityId } from "@/lib/sso/sp-urls";
import { signUpWithOtp } from "../fixtures/auth";
import {
	IDP_ENTITY_ID,
	IDP_HTTPS_ORIGIN,
	IDP_SSO_URL,
	SAML_PROVIDER_ID,
	SSO_DOMAIN,
	SSO_USER,
	idpSigningCertificate,
	realmSamlClient,
} from "../fixtures/idp/keycloak";
import { db, orgIdBySlug } from "../helpers/db";
import { waitForShell } from "../helpers/shell";

const ORIGIN = process.env.E2E_BASE_URL ?? "http://localhost:3000";

/** Dismisses the first-visit telemetry prompt whenever it appears, the way a person would. */
async function rejectTelemetryWhenAsked(page: Page): Promise<void> {
	await page.addLocatorHandler(page.getByRole("button", { name: CONSENT_LABELS.reject, exact: true }), async (button) => {
		await button.click();
	});
}

test.describe("SSO · SAML against Keycloak", () => {
	test.describe.configure({ mode: "serial" });

	test("a new IdP user signs in, becomes a member of the organization, and its overview renders", async ({
		page,
		browser,
	}) => {
		test.setTimeout(240_000);

		// ── 0. The fixture and the console agree on the provider's SP URLs.
		const realm = realmSamlClient();
		expect(realm.spEntityId, "the realm's client id is the SP entity id the console gives the provider").toBe(
			samlSpEntityId(ORIGIN, SAML_PROVIDER_ID),
		);
		expect(realm.acsUrl, "the realm's ACS URL is the console's").toBe(samlSpUrls(ORIGIN, SAML_PROVIDER_ID).acsUrl);
		const certificate = await idpSigningCertificate();

		// A local re-run against the same database: a provider id is unique across the instance.
		await db()`delete from sso_provider where provider_id = ${SAML_PROVIDER_ID}`;

		// ── 1. An owner and an Enterprise organization.
		const { orgSlug } = await signUpWithOtp(page);
		const orgId = await orgIdBySlug(orgSlug);
		expect(orgId, "the new organization's id").toBeTruthy();
		await db()`
			insert into organization_billing (organization_id, plan, status, current_period_end)
			values (${orgId}, 'enterprise', 'active', now() + interval '30 days')
			on conflict (organization_id) do update
				set plan = excluded.plan, status = excluded.status, current_period_end = excluded.current_period_end`;

		// ── 2. Register Keycloak as a SAML provider, by hand.
		await page.goto(`/${orgSlug}/~/settings/sso`);
		await page.getByRole("button", { name: "Connect provider" }).first().click();
		const sheet = page.getByRole("dialog");
		await expect(sheet.getByText("Connect an identity provider")).toBeVisible();
		const proceed = () => sheet.getByRole("button", { name: "Continue", exact: true }).click();

		await sheet.getByRole("button", { name: /^SAML 2\.0/ }).click();
		await proceed();

		await sheet.getByLabel("Provider id", { exact: true }).fill(SAML_PROVIDER_ID);
		await sheet.getByLabel("Email domain", { exact: true }).fill(SSO_DOMAIN);
		await proceed();

		// "Alethia's details for your IdP": exactly the values the realm's client was configured with.
		await expect(sheet.getByText(realm.acsUrl, { exact: true }).first()).toBeVisible();
		await expect(sheet.getByText(realm.spEntityId, { exact: true }).first()).toBeVisible();
		await proceed();

		await sheet.getByRole("button", { name: "Enter manually", exact: true }).click();
		await sheet.getByLabel("IdP entity ID", { exact: true }).fill(IDP_ENTITY_ID);
		await sheet.getByLabel("IdP single sign-on URL", { exact: true }).fill(IDP_SSO_URL);
		await sheet.getByLabel("IdP signing certificate (X.509)", { exact: true }).fill(certificate);
		await proceed();

		// Attribute mapping: the defaults. Keycloak sends `email`, `givenName` and `surname`.
		await proceed();

		await sheet.getByRole("button", { name: "Register provider", exact: true }).click();
		await expect(sheet).toBeHidden({ timeout: 30_000 });
		await expect(page.getByText("Pending domain").first()).toBeVisible({ timeout: 15_000 });

		// ── 3. An unverified domain signs nobody in.
		const startUrl = `/sso/${orgSlug}`;
		const refused = await browser.newContext({ ignoreHTTPSErrors: true });
		const refusedPage = await refused.newPage();
		await refusedPage.goto(startUrl);
		await refusedPage.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
		expect(new URL(refusedPage.url()).searchParams.get("sso_error")).toBe("sso_unavailable");
		await refused.close();

		// ── 4. TEST SEAM: the DNS TXT read that verification performs.
		const verified = await db()`
			update sso_provider set domain_verified = true
			where provider_id = ${SAML_PROVIDER_ID} and organization_id = ${orgId}
			returning id`;
		expect(verified.length, "exactly the provider just registered was marked verified").toBe(1);

		// ── 5. A person new to Alethia signs in through the IdP.
		const person = await browser.newContext({ ignoreHTTPSErrors: true });
		const personPage = await person.newPage();
		await rejectTelemetryWhenAsked(personPage);
		await personPage.goto(startUrl);
		await personPage.waitForURL((url) => url.origin === IDP_HTTPS_ORIGIN, { timeout: 30_000 });
		await personPage.locator("#username").fill(SSO_USER.username);
		await personPage.locator("#password").fill(SSO_USER.password);
		await personPage.locator("#kc-login").click();

		// Back on the console. A brand-new account accepts the Terms once, as an invitee does.
		await personPage.waitForURL((url) => url.origin === ORIGIN && !url.pathname.startsWith("/sso"), {
			timeout: 60_000,
		});
		if (new URL(personPage.url()).pathname === "/accept-terms") {
			await personPage.getByRole("checkbox", { name: new RegExp(ACCEPTANCE_LABELS.checkboxPrefix, "i") }).click();
			await personPage.getByRole("button", { name: ACCEPTANCE_LABELS.submit }).click();
		}
		await personPage.waitForURL((url) => url.pathname !== "/accept-terms" && url.pathname !== "/dashboard", {
			timeout: 60_000,
		});
		await waitForShell(personPage, 30_000);

		// The landing the editions spec promises (goal 1): /dashboard opens the IdP's organization,
		// not an organization of their own (#8978).
		await personPage.goto("/dashboard");
		await personPage.waitForURL((url) => url.pathname !== "/dashboard", { timeout: 30_000 });
		expect(new URL(personPage.url()).pathname, "/dashboard lands in the IdP's organization").toBe(`/${orgSlug}`);
		await waitForShell(personPage, 30_000);

		// The account, the link to the provider, and the least-privileged membership.
		const rows = await db()<{ role: string; status: string; provider_id: string }[]>`
			select m.role, m.status, a.provider_id
			from "user" u
			join member m on m.user_id = u.id and m.organization_id = ${orgId}
			join account a on a.user_id = u.id and a.provider_id = ${SAML_PROVIDER_ID}
			where u.email = ${SSO_USER.email}`;
		expect(rows, "one membership and one account linked to the provider").toHaveLength(1);
		expect(rows[0].role, "SSO provisions the least-privileged role").toBe("member");
		expect(rows[0].status).toBe("active");

		// No organization of their own: just-in-time sign-up makes no personal org (#8978), so the
		// person owns nothing and the IdP's organization is among their memberships.
		const memberships = await db()<{ organization_id: string; role: string }[]>`
			select m.organization_id, m.role
			from member m
			join "user" u on u.id = m.user_id
			where u.email = ${SSO_USER.email}`;
		expect(memberships.map((m) => m.organization_id), "a member of the IdP's organization").toContain(orgId);
		expect(
			memberships.filter((m) => m.role === "owner"),
			"the SSO user owns no organization (no personal org)",
		).toEqual([]);

		await person.close();
	});
});
