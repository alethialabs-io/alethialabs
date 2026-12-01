// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Validates an XML document against an XSD with libxml2's xmllint compiled to WebAssembly
// (xmllint-wasm, MIT): no native build, so it runs in CI and on any Node. It is a separate entry
// (`@repo/nra/xsd`) so that the console, which imports `@repo/nra`, never bundles the WebAssembly.
//
// xmllint-wasm reads UTF-8 only: pass the build's `utf8Xml`, which is the submitted document with a
// UTF-8 prolog. The encoding does not change what the schema checks.

import { validateXML } from "xmllint-wasm";

/** The outcome of an XSD validation: valid, or every error xmllint reported. */
export interface XsdValidation {
	valid: boolean;
	errors: string[];
}

/** Validates `utf8Xml` against the schema text `xsd` (for the audit file: dex_audit.xsd). */
export async function validateAgainstXsd(utf8Xml: string, xsd: string): Promise<XsdValidation> {
	const result = await validateXML({
		xml: [{ fileName: "audit.xml", contents: utf8Xml }],
		schema: [{ fileName: "dex_audit.xsd", contents: xsd }],
	});
	return { valid: result.valid, errors: result.errors.map((e) => e.rawMessage) };
}
