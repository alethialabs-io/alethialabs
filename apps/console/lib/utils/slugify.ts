// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE slugifier. One implementation, for every free-text name (org / project / environment /
// chart / classification key) that becomes a URL segment, a Kubernetes object name or an ArgoCD
// Application name.
//
// It replaced five that disagreed (#3665):
//   - lib/slug.ts            — folded accents, optional cap, could return ""
//   - validations/byo-charts.chartSlug — no accent folding, NO CAP AT ALL, and its output became
//                              an ArgoCD Application name via argocd.AddOnAppName ("addon-"+id)
//   - three copies in components/classification/ — no accent folding, cap 64
//   - argocd.ByoProjectName / argocd.namespaceTenantName (Go) — dropped non-ASCII outright, so
//                              `café` slugged to `cafe` in TS and `caf` in Go
//
// The rules, settled in #3612:
//   - transliterate the letters NFKD cannot fold (Cyrillic, Greek, and the Latin letters with no
//     decomposition such as `ß` or `ø`) through one fixed table, so `Плащания` → `plashtaniya`;
//   - NFKD-fold accents, so `José's API` → `joses-api` on BOTH surfaces;
//   - collapse any run of non-alphanumerics to a single dash;
//   - cap at 63 characters (the DNS-1123 label limit — a slug that is not a legal Kubernetes
//     name is a deploy that dies late);
//   - NEVER return "". A name that slugs away entirely takes a caller-supplied fallback.
//
// `packages/core/names` is the Go mirror, held to the conformance table generated from THIS file
// by apps/console/scripts/gen-go-names.ts. Keep it dependency-free: server actions, route
// handlers and client components all import it.

/** The DNS-1123 label limit, and therefore the slug limit. A Kubernetes Namespace, an ArgoCD
 *  Application and a URL segment all live inside it. */
export const SLUG_MAX_LENGTH = 63;

/** Unicode combining diacritical marks — what NFKD splits an accented letter into.
 *  Exactly U+0300–U+036F, the Combining Diacritical Marks block; the Go mirror strips the same
 *  range rather than all of category Mn, because the two are not the same set. */
const COMBINING_MARKS = /[\u0300-\u036f]/g;

/** Apostrophes / quotes that should vanish rather than become a dash (`bob's` → `bobs`). */
const APOSTROPHES = /['\u2019\u02bc`]+/g;

/**
 * The transliteration table: lowercase letter → ASCII, for the letters NFKD leaves un-Latin.
 *
 * Cyrillic follows the Bulgarian official system (Transliteration Act 2009: `щ` → `sht`, `ъ` → `a`),
 * because Bulgarian is the console's second language; the letters other Cyrillic alphabets add
 * (`ё`, `ы`, `э`, `є`, `ї`, `ђ`, `љ`, …) take their common Latin forms. Greek follows ELOT 743
 * without its digraph rules. Accented Greek and Cyrillic letters that NFKD splits (`ά`, `ѓ`) need
 * no row; `й`, `ё` and `ї` do, because NFKD would split them into a base letter and a mark and the
 * mark would be stripped (`й` → `и` → `i` instead of `y`).
 *
 * It is applied to LOWERCASED input before NFKD. It is DATA, mirrored byte for byte in
 * packages/core/names (and held there by the generated conformance table): add a row here and
 * there in the same change. No ICU, no locale: the same name gives the same slug everywhere.
 */
const TRANSLITERATION: Readonly<Record<string, string>> = {
	// Cyrillic
	а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y",
	к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u",
	ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ь: "y", ю: "yu", я: "ya",
	ё: "yo", ы: "y", э: "e", є: "ye", і: "i", ї: "yi", ґ: "g", ђ: "dj", ј: "j", љ: "lj",
	њ: "nj", ћ: "c", џ: "dz", ѕ: "dz", ў: "u",
	// Greek
	α: "a", β: "v", γ: "g", δ: "d", ε: "e", ζ: "z", η: "i", θ: "th", ι: "i", κ: "k",
	λ: "l", μ: "m", ν: "n", ξ: "x", ο: "o", π: "p", ρ: "r", σ: "s", ς: "s", τ: "t",
	υ: "y", φ: "f", χ: "ch", ψ: "ps", ω: "o",
	// Latin letters with no decomposition
	ß: "ss", æ: "ae", œ: "oe", ø: "o", đ: "d", ð: "d", þ: "th", ł: "l", ı: "i", ħ: "h",
	ŧ: "t", ŋ: "n", ĸ: "k",
};

/** `raw` lowercased, with every letter of {@link TRANSLITERATION} replaced by its ASCII form. */
function transliterate(raw: string): string {
	let out = "";
	for (const ch of raw.toLowerCase()) out += TRANSLITERATION[ch] ?? ch;
	return out;
}

/**
 * `raw` lowercased, transliterated and accent-folded: the shared first half of every slug.
 *
 * The table is applied twice, on purpose. Before NFKD it catches the letters NFKD would split into a
 * base and a stripped mark (`й` must be `y`, not `и` → `i`); after it, it catches the base letters
 * NFKD exposes from a precomposed accented one (`ή` → `η` + mark → `i`). Both passes leave ASCII as
 * it was.
 */
function fold(raw: string): string {
	return transliterate(
		transliterate(raw)
			.normalize("NFKD") // split accented letters into base char + combining mark
			.replace(COMBINING_MARKS, ""), // strip the marks: José → Jose
	);
}

/** Any letter or digit, in any script. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Whether `raw` contains a letter or a digit in ANY script — the rule a project NAME is held to.
 * Unlike {@link canSlugify} it accepts a name whose slug is empty (`支付`): the address then takes
 * the caller's fallback, and the name is still the person's own.
 */
export function hasLetterOrDigit(raw: string): boolean {
	return LETTER_OR_DIGIT.test(raw);
}

/**
 * Normalizes a free-text name into a slug, which may be the empty string.
 *
 * Prefer {@link slugify}: the empty case is the live bug this module exists to close
 * (`resolveTargetEnvironment` fed the result straight into an ArgoCD destination namespace).
 * Use this one only where an empty answer is the correct answer — an as-you-type slug preview,
 * or {@link canSlugify}'s "would this name survive slugification?" question.
 */
export function slugifyOrEmpty(raw: string, maxLength: number = SLUG_MAX_LENGTH): string {
	const s = fold(raw) // Плащания → plashtaniya, José → jose
		.replace(APOSTROPHES, "") // bob's → bobs (not bob-s)
		.replace(/[^a-z0-9]+/g, "-") // any other non-alphanumeric run → a single dash
		.replace(/^-+|-+$/g, ""); // trim leading/trailing dashes
	// The cut can expose a trailing dash ("ab-cd-ef" capped at 6 is "ab-cd-"), so re-trim.
	return s.length > maxLength ? s.slice(0, maxLength).replace(/-+$/g, "") : s;
}

/**
 * Normalizes what a person is TYPING into a slug field, keystroke by keystroke (#5453).
 *
 * The same pipeline as {@link slugifyOrEmpty} — fold accents, lowercase, drop apostrophes,
 * collapse any non-alphanumeric run to ONE dash, cap — except that it keeps a trailing dash.
 * {@link slugifyOrEmpty} trims it, and an input that re-slugs its own value on every keystroke
 * therefore turned `acme-` into `acme` before the next letter arrived: a hyphen could not be typed.
 *
 * The result is a DRAFT, not a slug: `acme-` is not a legal one. Whatever submits it must finish
 * it with {@link finishSlugDraft} first, and the server's format checks refuse it if that is
 * skipped. A leading dash is still dropped here, because nothing typed after it can make it legal.
 */
export function slugifyDraft(raw: string, maxLength: number = SLUG_MAX_LENGTH): string {
	return fold(raw)
		.replace(APOSTROPHES, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, maxLength);
}

/**
 * Finishes a slug field's value for submission: trims the dashes at either end, which
 * {@link slugifyDraft} leaves in place so a hyphen can be typed. It changes nothing else — a value
 * that is not slug-shaped for any other reason is left for the form's own format check to refuse.
 */
export function finishSlugDraft(draft: string): string {
	return draft.replace(/^-+|-+$/g, "");
}

/**
 * Normalizes a free-text name into a slug that is never empty.
 *
 * `fallback` is used when `raw` slugs away entirely (`"@#$%"`, `"''"`, `""`). It is itself
 * slugified and capped, so the return value always satisfies the DNS-1123 label grammar.
 *
 * Throws when `fallback` ALSO slugs to nothing. That is a caller bug and there is no honest
 * answer to return: silently handing back "" is precisely the failure mode this signature
 * exists to make impossible.
 */
export function slugify(
	raw: string,
	fallback: string,
	maxLength: number = SLUG_MAX_LENGTH,
): string {
	const slug = slugifyOrEmpty(raw, maxLength);
	if (slug) return slug;
	const fromFallback = slugifyOrEmpty(fallback, maxLength);
	if (fromFallback) return fromFallback;
	throw new TypeError(
		`slugify(${JSON.stringify(raw)}, ${JSON.stringify(fallback)}): the fallback slugs to nothing, ` +
			`so there is no non-empty slug to return. Pass a fallback containing at least one letter or digit.`,
	);
}

/** Whether `raw` survives slugification — i.e. contains at least one letter or digit that
 *  {@link slugifyOrEmpty} keeps. The question a form's "enter at least one letter or number"
 *  refinement is asking. */
export function canSlugify(raw: string, maxLength: number = SLUG_MAX_LENGTH): boolean {
	return slugifyOrEmpty(raw, maxLength).length > 0;
}
