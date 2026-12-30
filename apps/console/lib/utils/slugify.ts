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
 * Normalizes a free-text name into a slug, which may be the empty string.
 *
 * Prefer {@link slugify}: the empty case is the live bug this module exists to close
 * (`resolveTargetEnvironment` fed the result straight into an ArgoCD destination namespace).
 * Use this one only where an empty answer is the correct answer — an as-you-type slug preview,
 * or a "would this name survive slugification?" question.
 */
export function slugifyOrEmpty(raw: string, maxLength: number = SLUG_MAX_LENGTH): string {
	const s = raw
		.normalize("NFKD") // split accented letters into base char + combining mark
		.replace(COMBINING_MARKS, "") // strip the marks: José → Jose
		.toLowerCase()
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
	return raw
		.normalize("NFKD")
		.replace(COMBINING_MARKS, "")
		.toLowerCase()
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

// ─────────────────────────────────────────────────────────────────────────────────────────────
// PROJECT slugs (D2, 2026-12-29). A NEW project's address is derived by `projectSlugOrEmpty`, which
// also transliterates the letters NFKD cannot fold, so `Плащания` gets `plashtaniya` rather than
// the fallback. Everything above is UNCHANGED and stays the rule for every other slug (environment
// names, org slugs, chart ids, classification keys) and for every runtime re-derivation: changing
// it would move names that already exist. A stored project slug is never recomputed.
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The scripts a project name can take its address from, as the name rule's sentence says them. */
export const PROJECT_ADDRESS_SCRIPTS = "Latin, Cyrillic or Greek";

/**
 * The transliteration table: lowercase letter → ASCII, for the letters NFKD leaves un-Latin.
 *
 * Cyrillic follows the Bulgarian official table, without its word-final `-ия` → `-ia` rule (the
 * founder's decision: `Плащания` → `plashtaniya`); the letters other Cyrillic alphabets add (`ё`,
 * `ы`, `є`, `ї`, `ђ`, `љ`, Kazakh `қ`, …) take their common Latin forms. Greek follows ELOT 743
 * without its digraph rules. Accented letters NFKD splits (`ά`, `ѓ`) need no row; `й`, `ё` and `ї`
 * do, because NFKD would split them into a base letter and a mark that is then stripped.
 *
 * DATA, mirrored byte for byte in packages/core/names and held there by the generated conformance
 * table: add a row here and there in the same change.
 */
const TRANSLITERATION: Readonly<Record<string, string>> = {
	// Cyrillic
	а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y",
	к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u",
	ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ь: "y", ю: "yu", я: "ya",
	ё: "yo", ы: "y", э: "e", є: "ye", і: "i", ї: "yi", ґ: "g", ђ: "dj", ј: "j", љ: "lj",
	њ: "nj", ћ: "c", џ: "dz", ѕ: "dz", ў: "u",
	ғ: "gh", қ: "q", ң: "ng", ү: "u", ұ: "u", һ: "h", ә: "a", ө: "o",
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
 * A project name as it is validated, compared and stored: trimmed and in Unicode NFC, so a name
 * typed on one keyboard and pasted from a decomposed (NFD) source are the same name with one
 * address.
 */
export function normalizeProjectName(raw: string): string {
	return raw.normalize("NFC").trim();
}

/**
 * A NEW project's slug, which may be empty: NFC, transliterated, accent-folded, then the shared
 * pipeline of {@link slugifyOrEmpty}. The table runs twice: before NFKD for the letters NFKD would
 * split (`й`), after it for the base letters NFKD exposes from a precomposed one (`ή` → `η`).
 */
export function projectSlugOrEmpty(raw: string, maxLength: number = SLUG_MAX_LENGTH): string {
	const folded = transliterate(
		transliterate(raw.normalize("NFC")).normalize("NFKD").replace(COMBINING_MARKS, ""),
	);
	return slugifyOrEmpty(folded, maxLength);
}

/** A NEW project's slug, never empty: the name rule refuses a name with no address, so `fallback`
 *  is reached only by a caller that skipped it. */
export function projectSlug(raw: string, fallback = "project"): string {
	return projectSlugOrEmpty(raw) || slugify(fallback, "project");
}

/**
 * Control, format (bidi overrides, zero-width), surrogate, line and paragraph separator characters,
 * and every default-ignorable code point (combining grapheme joiner, variation selectors, the Hangul
 * fillers): each renders as nothing, so `ab` and `a\u034Fb` would be two names that look the same.
 * A lone surrogate is refused because it is stored as U+FFFD, so the stored name is not the one checked.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Why a project name is refused, or null. Applied to the {@link normalizeProjectName} form. */
export type ProjectNameProblem = "empty" | "invisible" | "no-address";

/**
 * The project name rule's content half (the length cap is the schema's): something must be typed,
 * nothing invisible or controlling (a bidi override, a zero-width space, NUL, a Hangul filler), and
 * the name must give the project an address — a Latin, Cyrillic or Greek letter, or a digit.
 * The Go mirror is `names.ProjectNameProblem`, held to the generated conformance table.
 */
export function projectNameProblem(raw: string): ProjectNameProblem | null {
	const name = normalizeProjectName(raw);
	if (name === "") return "empty";
	if (INVISIBLE.test(name)) return "invisible";
	if (projectSlugOrEmpty(name) === "") return "no-address";
	return null;
}

/**
 * The names a project created before resource names existed (`projects.resource_name` NULL) has its
 * cluster and cloud objects under, as the runner derives them from its display name: the BYO AppProject
 * segment (Go `names.LegacyObjectSegment`), the kubeconfig context segment (`slugifyOrEmpty`, Go
 * `names.SlugifyOrEmpty`), and the display name itself, lowercased, which the templates name cloud
 * objects from. A new project's resource name must equal none of them, or the two projects' objects
 * would share a name (`Bob's API` → `bob-s-api` and a new `Bob S API` → `bob-s-api`).
 */
export function legacyDerivedNames(projectName: string): string[] {
	// Go's strings.ToLower maps U+0130 (İ) to a plain `i`; JavaScript gives `i` + U+0307, which the
	// segment rule would turn into `i-`. Map it first so the segment is the one the runner derives.
	const lower = projectName.trim().replace(/\u0130/g, "i").toLowerCase();
	const segment = lower.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	// The AppProject is `byo-<segment>` cut to 63 characters (Go `names.Bounded`), and `byo-project` when
	// the segment is empty. A new project's AppProject is `byo-<slug>` whole while the slug is at most 59
	// characters, so either of those AppProject names is taken by the slug that spells it.
	const appProject = segment === "" ? "project" : segment.slice(0, LEGACY_APP_PROJECT_SEGMENT_MAX).replace(/-+$/, "");
	return [...new Set([segment, appProject, slugifyOrEmpty(projectName), lower])].filter((n) => n !== "");
}

/** The longest segment `byo-<segment>` keeps within a 63-character AppProject name. */
const LEGACY_APP_PROJECT_SEGMENT_MAX = 63 - "byo-".length;
