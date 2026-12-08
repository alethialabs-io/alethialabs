// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// OIDC single sign-on against a real IdP on a private address (EDN-E2 #6938, its OIDC half; #9008).
// Runs in the `sso` project only, driven by .github/workflows/e2e-sso.yml, which starts Keycloak
// (fixtures/idp/start-keycloak.sh) beside the built console, lists the IdP's origin in
// ALETHIA_SSO_PRIVATE_ISSUERS, and gives the console's Node process the IdP's certificate to trust.
//
// The journey, as a self-hoster with an internal IdP would walk it:
//   1. An owner signs up, and the organization is put on the Enterprise plan (a billing row, as in the
//      SAML spec).
//   2. The owner registers Keycloak as an OIDC provider in Settings → Single Sign-On with its issuer,
//      client id and client secret. The console's server reads the issuer's discovery document from
//      https://localhost:8443 — loopback, which only the allowlist admits — and the provider shows
//      "Pending domain".
//   3. The domain is marked verified through the same TEST SEAM as the SAML spec (a direct row update
//      standing in for the DNS TXT read).
//   4. A person new to Alethia signs in at the Start URL through Keycloak's login page. The callback's
//      token and JWKS fetches go to the same loopback origin, admitted for that route only. They land
//      with an account linked to the provider and the least-privileged membership, /dashboard opens
//      the IdP's organization, and they own no organization of their own (#8978).

import { ACCEPTANCE_LABELS } from "@repo/legal/documents";
import { CONSENT_LABELS } from "@repo/privacy/consent";
import { type Page, expect, test } from "@playwright/test";
import { oidcRedirectUri } from "@/lib/sso/sp-urls";
import { signUpWithOtp } from "../fixtures/auth";
import {
	IDP_HTTPS_ORIGIN,
	OIDC_CLIENT,
	OIDC_DOMAIN,
	OIDC_ISSUER,
	OIDC_PROVIDER_ID,
	OIDC_USER,
	realmOidcClient,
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

test.describe("SSO · OIDC against Keycloak on a private address", () => {
	test.describe.configure({ mode: "serial" });

	test("an issuer the operator listed registers, and a new IdP user signs in as a member", async ({ page, browser }) => {
		test.setTimeout(240_000);

		// ── 0. The fixture, the workflow and the console agree.
		const realm = realmOidcClient();
		expect(realm.redirectUri, "the realm's redirect URI is the console's").toBe(oidcRedirectUri(ORIGIN, OIDC_PROVIDER_ID));
		expect(realm.clientId).toBe(OIDC_CLIENT.clientId);
		expect(realm.clientSecret).toBe(OIDC_CLIENT.clientSecret);
		expect(
			process.env.ALETHIA_SSO_PRIVATE_ISSUERS?.split(",").map((entry) => entry.trim()),
			"the run lists the IdP's origin, or this spec proves nothing about the allowlist",
		).toContain(IDP_HTTPS_ORIGIN);

		// A local re-run against the same database: a provider id is unique across the instance.
		await db()`delete from sso_provider where provider_id = ${OIDC_PROVIDER_ID}`;

		// ── 1. An owner and an Enterprise organization.
		const { orgSlug } = await signUpWithOtp(page);
		const orgId = await orgIdBySlug(orgSlug);
		expect(orgId, "the new organization's id").toBeTruthy();
		await db()`
			insert into organization_billing (organization_id, plan, status, current_period_end)
			values (${orgId}, 'enterprise', 'active', now() + interval '30 days')
			on conflict (organization_id) do update
				set plan = excluded.plan, status = excluded.status, current_period_end = excluded.current_period_end`;

		// ── 2. Register Keycloak as an OIDC provider.
		await page.goto(`/${orgSlug}/~/settings/sso`);
		await page.getByRole("button", { name: "Connect provider" }).first().click();
		const sheet = page.getByRole("dialog");
		await expect(sheet.getByText("Connect an identity provider")).toBeVisible();
		const proceed = () => sheet.getByRole("button", { name: "Continue", exact: true }).click();

		await sheet.getByRole("button", { name: /^OIDC/ }).click();
		await proceed();

		await sheet.getByLabel("Provider id", { exact: true }).fill(OIDC_PROVIDER_ID);
		await sheet.getByLabel("Email domain", { exact: true }).fill(OIDC_DOMAIN);
		await proceed();

		// "Alethia's details for your IdP": the redirect URI the realm's client allows.
		await expect(sheet.getByText(realm.redirectUri, { exact: true }).first()).toBeVisible();
		await proceed();

		await sheet.getByLabel("Issuer URL", { exact: true }).fill(OIDC_ISSUER);
		await sheet.getByLabel("Client ID", { exact: true }).fill(OIDC_CLIENT.clientId);
		await sheet.getByLabel("Client secret", { exact: true }).fill(OIDC_CLIENT.clientSecret);
		await proceed();

		// Claim mapping: the defaults. Keycloak's ID token carries `email` and `name`.
		await proceed();

		await sheet.getByRole("button", { name: "Register provider", exact: true }).click();
		await expect(sheet).toBeHidden({ timeout: 30_000 });
		await expect(page.getByText("Pending domain").first()).toBeVisible({ timeout: 15_000 });

		// Discovery stored the issuer's own endpoints, all on the listed loopback origin.
		const stored = await db()<{ issuer: string; oidc_config: string | null }[]>`
			select issuer, oidc_config from sso_provider where provider_id = ${OIDC_PROVIDER_ID} and organization_id = ${orgId}`;
		expect(stored, "exactly the provider just registered").toHaveLength(1);
		expect(stored[0].issuer).toBe(OIDC_ISSUER);
		expect(stored[0].oidc_config ?? "").toContain(`"tokenEndpoint":"${OIDC_ISSUER}/protocol/openid-connect/token"`);

		// ── 3. TEST SEAM: the DNS TXT read that verification performs.
		const verified = await db()`
			update sso_provider set domain_verified = true
			where provider_id = ${OIDC_PROVIDER_ID} and organization_id = ${orgId}
			returning id`;
		expect(verified.length, "exactly the provider just registered was marked verified").toBe(1);

		// ── 4. A person new to Alethia signs in through the IdP.
		const person = await browser.newContext({ ignoreHTTPSErrors: true });
		const personPage = await person.newPage();
		await rejectTelemetryWhenAsked(personPage);
		// Every console URL the sign-in passes through: a refused callback redirects with `error` and
		// `error_description`, and the page it lands on may drop them, so a failure names them here.
		const visited: string[] = [];
		// Every hop of a redirect chain is its own navigation request, so the callback's redirect is seen
		// even when it is never committed as a page.
		personPage.on("request", (request) => {
			if (request.isNavigationRequest() && request.frame() === personPage.mainFrame()) visited.push(request.url());
		});
		await personPage.goto(`/sso/${orgSlug}`);
		await personPage.waitForURL((url) => url.origin === IDP_HTTPS_ORIGIN, { timeout: 30_000 });
		await personPage.locator("#username").fill(OIDC_USER.username);
		await personPage.locator("#password").fill(OIDC_USER.password);
		await personPage.locator("#kc-login").click();

		// Back on the console, past the callback (whose token and JWKS fetches reached the IdP).
		await personPage.waitForURL((url) => url.origin === ORIGIN && !url.pathname.startsWith("/sso") && !url.pathname.startsWith("/api/auth"), {
			timeout: 60_000,
		});
		const refused = visited.find((url) => url.startsWith(ORIGIN) && new URL(url).searchParams.has("error"));
		expect(refused, `the callback did not refuse the sign-in; console URLs visited: ${visited.join(" → ")}`).toBeUndefined();
		if (new URL(personPage.url()).pathname === "/accept-terms") {
			await personPage.getByRole("checkbox", { name: new RegExp(ACCEPTANCE_LABELS.checkboxPrefix, "i") }).click();
			await personPage.getByRole("button", { name: ACCEPTANCE_LABELS.submit }).click();
		}
		await personPage.waitForURL((url) => url.pathname !== "/accept-terms" && url.pathname !== "/dashboard", {
			timeout: 60_000,
		});
		await waitForShell(personPage, 30_000);

		// /dashboard opens the IdP's organization, not an organization of their own (#8978).
		await personPage.goto("/dashboard");
		await personPage.waitForURL((url) => url.pathname !== "/dashboard", { timeout: 30_000 });
		expect(new URL(personPage.url()).pathname, "/dashboard lands in the IdP's organization").toBe(`/${orgSlug}`);
		await waitForShell(personPage, 30_000);

		// The account, the link to the provider, and the least-privileged membership.
		const rows = await db()<{ role: string; status: string }[]>`
			select m.role, m.status
			from "user" u
			join member m on m.user_id = u.id and m.organization_id = ${orgId}
			join account a on a.user_id = u.id and a.provider_id = ${OIDC_PROVIDER_ID}
			where u.email = ${OIDC_USER.email}`;
		expect(rows, "one membership and one account linked to the provider").toHaveLength(1);
		expect(rows[0].role, "SSO provisions the least-privileged role").toBe("member");
		expect(rows[0].status).toBe("active");

		// No organization of their own: just-in-time sign-up makes no personal org (#8978), so the
		// person owns nothing and the IdP's organization is among their memberships.
		const memberships = await db()<{ organization_id: string; role: string }[]>`
			select m.organization_id, m.role
			from member m
			join "user" u on u.id = m.user_id
			where u.email = ${OIDC_USER.email}`;
		expect(memberships.map((m) => m.organization_id), "a member of the IdP's organization").toContain(orgId);
		expect(
			memberships.filter((m) => m.role === "owner"),
			"the SSO user owns no organization (no personal org)",
		).toEqual([]);

		await person.close();
	});
});
