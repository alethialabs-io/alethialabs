// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Reading a control's accessible name out of a component's SOURCE, the way the audit self-tests do,
// once the console speaks two languages.
//
// A self-test that reads a name off the source (`aria-label="Expand to full screen"`) breaks the day
// the component is translated: the attribute becomes `aria-label={t("expand")}`, and a regex for the
// literal form matches nothing. The audit runs the console in English, so the name a reach step must
// match is the ENGLISH message behind that key. This resolves either form — the literal, or a call on
// a `useTranslations("<namespace>")` / `getTranslations("<namespace>")` translator — against the
// console's own English catalogue (`apps/console/i18n/messages/en/*.json`). A key that the catalogue
// lacks, or a translator whose namespace this cannot read, returns undefined, so the caller's
// `expect(…).toBeTruthy()` still fails loudly on a relabel or a refactor this does not understand.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const EN_DIR = path.resolve(__dirname, "..", "..", "i18n", "messages", "en");

let catalogue: Record<string, unknown> | null = null;

/** The English catalogue, one namespace per file: `billing-settings.json` is `billingSettings`, as in `messages/index.ts`. */
function englishCatalogue(): Record<string, unknown> {
	if (catalogue) return catalogue;
	const out: Record<string, unknown> = {};
	for (const file of readdirSync(EN_DIR)) {
		if (!file.endsWith(".json")) continue;
		const namespace = file.slice(0, -".json".length).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
		out[namespace] = JSON.parse(readFileSync(path.join(EN_DIR, file), "utf8"));
	}
	catalogue = out;
	return out;
}

/** The English message at dotted `key`, or undefined when there is none or it is not a string. */
export function englishMessage(key: string): string | undefined {
	let node: unknown = englishCatalogue();
	for (const part of key.split(".")) {
		if (typeof node !== "object" || node === null) return undefined;
		const next: unknown = Object.getOwnPropertyDescriptor(node, part)?.value;
		node = next;
	}
	return typeof node === "string" ? node : undefined;
}

/**
 * The English accessible name of the element whose `aria-label` sits right before `anchor` in `src`
 * (for example `onClick=\{maximize\}`), in either form: `aria-label="…"` or `aria-label={t("key")}`
 * where `t` is a translator bound in the same file. Undefined when neither form resolves.
 *
 * @param src the component's source text
 * @param anchor a regex SOURCE (not a RegExp) for what follows the attribute
 */
export function englishAriaLabelBefore(src: string, anchor: string): string | undefined {
	const literal = new RegExp(`aria-label="([^"]+)"\\s*${anchor}`).exec(src)?.[1];
	if (literal) return literal;
	const call = new RegExp(`aria-label=\\{(\\w+)\\("([^"]+)"\\)\\}\\s*${anchor}`).exec(src);
	if (!call) return undefined;
	const [, translator, key] = call;
	const binding = new RegExp(
		`\\b${translator}\\s*=\\s*(?:await\\s+)?(?:useTranslations|getTranslations)\\("([^"]+)"\\)`,
	).exec(src);
	if (!binding) return undefined;
	return englishMessage(`${binding[1]}.${key}`);
}
