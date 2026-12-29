// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package names

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// PROJECT slugs and the project NAME rule (D2, 2026-12-29), mirroring the "PROJECT slugs" section
// of apps/console/lib/utils/slugify.ts and held to the generated conformance table.
//
// Only a NEW project's slug is derived by ProjectSlugOrEmpty. SlugifyOrEmpty and Slugify stay the
// rule for every other slug and every runtime re-derivation, byte for byte: changing them would
// move names that already exist.

// transliteration is the console's TRANSLITERATION table, row for row: the letters NFKD cannot fold
// to Latin. Cyrillic follows the Bulgarian official table without its word-final `-ия` → `-ia`
// rule; Greek follows ELOT 743 without its digraph rules.
var transliteration = map[rune]string{
	// Cyrillic
	'а': "a", 'б': "b", 'в': "v", 'г': "g", 'д': "d", 'е': "e", 'ж': "zh", 'з': "z", 'и': "i", 'й': "y",
	'к': "k", 'л': "l", 'м': "m", 'н': "n", 'о': "o", 'п': "p", 'р': "r", 'с': "s", 'т': "t", 'у': "u",
	'ф': "f", 'х': "h", 'ц': "ts", 'ч': "ch", 'ш': "sh", 'щ': "sht", 'ъ': "a", 'ь': "y", 'ю': "yu", 'я': "ya",
	'ё': "yo", 'ы': "y", 'э': "e", 'є': "ye", 'і': "i", 'ї': "yi", 'ґ': "g", 'ђ': "dj", 'ј': "j", 'љ': "lj",
	'њ': "nj", 'ћ': "c", 'џ': "dz", 'ѕ': "dz", 'ў': "u",
	'ғ': "gh", 'қ': "q", 'ң': "ng", 'ү': "u", 'ұ': "u", 'һ': "h", 'ә': "a", 'ө': "o",
	// Greek
	'α': "a", 'β': "v", 'γ': "g", 'δ': "d", 'ε': "e", 'ζ': "z", 'η': "i", 'θ': "th", 'ι': "i", 'κ': "k",
	'λ': "l", 'μ': "m", 'ν': "n", 'ξ': "x", 'ο': "o", 'π': "p", 'ρ': "r", 'σ': "s", 'ς': "s", 'τ': "t",
	'υ': "y", 'φ': "f", 'χ': "ch", 'ψ': "ps", 'ω': "o",
	// Latin letters with no decomposition
	'ß': "ss", 'æ': "ae", 'œ': "oe", 'ø': "o", 'đ': "d", 'ð': "d", 'þ': "th", 'ł': "l", 'ı': "i", 'ħ': "h",
	'ŧ': "t", 'ŋ': "n", 'ĸ': "k",
}

// transliterate lowercases raw and replaces every rune of the table with its ASCII form.
func transliterate(raw string) string {
	var out strings.Builder
	out.Grow(len(raw))
	for _, r := range strings.ToLower(raw) {
		if latin, ok := transliteration[r]; ok {
			out.WriteString(latin)
			continue
		}
		out.WriteRune(r)
	}
	return out.String()
}

// isJSWhitespace reports whether r is one of the characters JavaScript's String.prototype.trim
// removes (WhiteSpace and LineTerminator), so NormalizeProjectName trims exactly what the console
// trims. Go's unicode.IsSpace differs on U+FEFF and U+0085.
func isJSWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00A0, 0xFEFF, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// NormalizeProjectName is a project name as it is validated, compared and stored: NFC, trimmed.
func NormalizeProjectName(raw string) string {
	return strings.TrimFunc(norm.NFC.String(raw), isJSWhitespace)
}

// ProjectSlugOrEmpty is a NEW project's slug, which may be empty: NFC, transliterated (before NFKD
// for the letters NFKD would split, after it for the base letters NFKD exposes), accent-folded, then
// the shared SlugifyOrEmpty pipeline. A maxLength of zero or less means SlugMaxLength.
func ProjectSlugOrEmpty(raw string, maxLength int) string {
	var folded strings.Builder
	for _, r := range norm.NFKD.String(transliterate(norm.NFC.String(raw))) {
		if isCombiningMark(r) {
			continue
		}
		folded.WriteRune(r)
	}
	return SlugifyOrEmpty(transliterate(folded.String()), maxLength)
}

// isInvisible reports whether r is a control, format (bidi override, zero-width), line or
// paragraph separator character, or one of the Hangul fillers that render as blank.
func isInvisible(r rune) bool {
	switch r {
	case 0x115F, 0x1160, 0x3164, 0xFFA0:
		return true
	}
	return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp)
}

// Project name problems, as ProjectNameProblem returns them. The values match the console's
// `ProjectNameProblem` type.
const (
	ProjectNameEmpty     = "empty"
	ProjectNameInvisible = "invisible"
	ProjectNameNoAddress = "no-address"
)

// ProjectNameProblem is why a project name is refused, or "" when it is accepted: nothing typed,
// an invisible or controlling character, or no address (no Latin, Cyrillic or Greek letter and no
// digit). The length cap is checked separately. Mirrors the console's `projectNameProblem`.
func ProjectNameProblem(raw string) string {
	name := NormalizeProjectName(raw)
	if name == "" {
		return ProjectNameEmpty
	}
	for _, r := range name {
		if isInvisible(r) {
			return ProjectNameInvisible
		}
	}
	if ProjectSlugOrEmpty(name, 0) == "" {
		return ProjectNameNoAddress
	}
	return ""
}
