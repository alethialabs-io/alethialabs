// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The name a new person's first organization starts with. The onboarding form asks for it once,
// with this prefilled (founder ruling 2026-12-29, first-run question F3): a company address names
// the company ("dana@acme.io" → "Acme"), anything else names the person ("Dana Okoye"). It replaced
// "{handle}'s Org", which read as a placeholder, and named a company's first org after one employee.
//
// Pure and dependency-free: the sign-up hook calls it, and a test pins every branch.

/**
 * Mail services whose addresses belong to a person, not to a company. A domain here never names an
 * organization. Not exhaustive: an unlisted personal domain names an org after itself, which the
 * person sees prefilled and can change in the same step.
 */
const PERSONAL_MAIL_DOMAINS: ReadonlySet<string> = new Set([
	"gmail.com",
	"googlemail.com",
	"outlook.com",
	"hotmail.com",
	"live.com",
	"msn.com",
	"yahoo.com",
	"ymail.com",
	"icloud.com",
	"me.com",
	"mac.com",
	"aol.com",
	"proton.me",
	"protonmail.com",
	"pm.me",
	"gmx.com",
	"gmx.net",
	"gmx.de",
	"web.de",
	"mail.com",
	"zoho.com",
	"fastmail.com",
	"hey.com",
	"tutanota.com",
	"tuta.io",
	"yandex.com",
	"yandex.ru",
	"mail.ru",
	"abv.bg",
	"mail.bg",
	"dir.bg",
	"libero.it",
	"virgilio.it",
	"orange.fr",
	"free.fr",
	"laposte.net",
	"t-online.de",
	"qq.com",
	"163.com",
]);

/** Provider prefixes that make a domain personal whatever its country suffix (`yahoo.co.uk`). */
const PERSONAL_MAIL_BRANDS: readonly string[] = ["yahoo", "hotmail", "outlook", "live", "gmx", "yandex"];

/** Second-level labels that sit under a country code and are not the company (`acme.co.uk`). */
const GENERIC_SECOND_LEVEL: ReadonlySet<string> = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ltd", "plc"]);

/** The new person, as the sign-up hook knows them. */
export interface FirstOrgPerson {
	email: string;
	name?: string | null;
	username?: string | null;
}

/** The prefilled name of a first organization, and the text its slug is made from. */
export interface FirstOrgName {
	name: string;
	/** Fed to `slugify`; the company label, or the person's handle. */
	slugSource: string;
	/** Which rule named it. */
	from: "company" | "person";
}

/** The domain of an address, lower-cased, or "" when it has none. */
function domainOf(email: string): string {
	const at = email.lastIndexOf("@");
	return at < 0 ? "" : email.slice(at + 1).trim().toLowerCase();
}

/** Whether `domain` is a personal mail service rather than a company's. */
export function isPersonalMailDomain(domain: string): boolean {
	if (PERSONAL_MAIL_DOMAINS.has(domain)) return true;
	const first = domain.split(".")[0] ?? "";
	return PERSONAL_MAIL_BRANDS.includes(first);
}

/**
 * The label that names the company: the one before the public suffix. `mail.acme.io` → `acme`,
 * `acme.co.uk` → `acme`, `acme-labs.de` → `acme-labs`. Null when the domain has no such label.
 */
export function companyLabel(domain: string): string | null {
	const labels = domain.split(".").filter(Boolean);
	if (labels.length < 2) return null;
	let i = labels.length - 2;
	const tld = labels[labels.length - 1] ?? "";
	const second = labels[i] ?? "";
	if (tld.length === 2 && GENERIC_SECOND_LEVEL.has(second) && i > 0) i -= 1;
	const label = labels[i] ?? "";
	return /[a-z0-9]/.test(label) ? label : null;
}

/** `acme-labs` → `Acme Labs`; digits and the rest of each word are kept as written. */
function titleCase(label: string): string {
	return label
		.split(/[-_]+/)
		.filter(Boolean)
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" ");
}

/** The person's name for an org: their display name, else their username, else the address's local part. */
function personName(p: FirstOrgPerson): string {
	const name = p.name?.trim();
	// Some sign-ups store the address as the name; that is not a name.
	if (name && !name.includes("@")) return name;
	const username = p.username?.trim();
	if (username) return username;
	const local = p.email.split("@")[0]?.trim();
	return local || "user";
}

/**
 * The first organization's prefilled name. `invited` is true when an invitation to another
 * organization is waiting for this address: that person's company org already exists, so their own
 * is named after them rather than given a second copy of the company's name.
 */
export function firstOrgName(p: FirstOrgPerson, invited = false): FirstOrgName {
	const domain = domainOf(p.email);
	const label = !invited && domain && !isPersonalMailDomain(domain) ? companyLabel(domain) : null;
	if (label) return { name: titleCase(label), slugSource: label, from: "company" };
	const name = personName(p);
	return { name, slugSource: p.username?.trim() || name, from: "person" };
}
