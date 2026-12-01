// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// nra:audit: the monthly Наредба Н-18 Приложение № 38 audit file of the e-shop (чл. 52т, ал. 2–3),
// due by the 15th of the next month, from one JSON file, with no database, no network and no
// secrets. The file is @repo/nra's (buildAuditFile); this script reads the input, checks the result
// against dex_audit.xsd and writes it.
//
//   pnpm -C apps/console run nra:audit -- --input=<audit-YYYY-MM.json> --out=<dir> [--xsd=<dex_audit.xsd>] [--encoding=windows-1251|UTF-8]
//
// audit-YYYY-MM.json is the AuditInput of packages/nra/src/audit-input.ts. Its `stripe.paym`,
// `stripe.procId` and `taxGroups.noVatCharged` are the accountant's open questions; the script
// prints them on every run until they are settled. Writes <out>/audit-<e_shop_n>-<YYYY>-<MM>.xml and
// refuses to overwrite it. Without --xsd the file is checked against the committed third-party copy
// of the schema (packages/nra/tests/dex-audit/README.md), which must be compared with the official
// copy from nra.bg before go-live; pass the official file with --xsd once it is downloaded.
//
// Exit codes: 0 — written; 1 — refused or could not run (nothing written); 2 — the month has no
// orders, so no file can exist (the reason is printed; nothing written).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AUDIT_OPEN_QUESTIONS, buildAuditFile, centsToDecimal, parseAuditInput } from "@repo/nra";
import { validateAgainstXsd } from "@repo/nra/xsd";
import { userCwd } from "./lib/esm-only-packages";

/** The committed third-party copy of dex_audit.xsd. */
const COMMITTED_XSD = resolve(__dirname, "../../../packages/nra/tests/dex-audit/dex_audit.xsd");

/** The value of `--name=value` in `argv`, or null. */
function arg(argv: readonly string[], name: string): string | null {
	const prefix = `--${name}=`;
	return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? null;
}

/** Runs the command for `argv`; returns the exit code. */
async function main(argv: readonly string[]): Promise<number> {
	const inputPath = arg(argv, "input");
	const outArg = arg(argv, "out");
	const encodingArg = arg(argv, "encoding") ?? "windows-1251";
	const encoding = encodingArg === "UTF-8" ? "UTF-8" : encodingArg === "windows-1251" ? "windows-1251" : null;
	if (!inputPath || !outArg || !encoding) {
		console.error("usage: nra:audit -- --input=<audit-YYYY-MM.json> --out=<dir> [--xsd=<dex_audit.xsd>] [--encoding=windows-1251|UTF-8]");
		return 1;
	}
	const cwd = userCwd();
	const parsed = parseAuditInput(await readFile(resolve(cwd, inputPath), "utf8"));
	if (!parsed.ok) {
		console.error(`refused: ${inputPath} is not a valid audit input:`);
		for (const problem of parsed.problems) console.error(`  ${problem}`);
		return 1;
	}
	const built = buildAuditFile(parsed.value, { encoding });
	if (built.status === "refused") {
		console.error("refused: the audit file cannot be built as specified:");
		for (const problem of built.problems) console.error(`  ${problem}`);
		return 1;
	}
	for (const q of AUDIT_OPEN_QUESTIONS) console.warn(`open question: ${q}`);
	if (built.status === "no_file") {
		for (const n of built.notes) console.warn(`note: ${n}`);
		console.log(`no file: ${built.reason}`);
		return 2;
	}
	const xsdArg = arg(argv, "xsd");
	const xsdPath = xsdArg ? resolve(cwd, xsdArg) : COMMITTED_XSD;
	const check = await validateAgainstXsd(built.utf8Xml, await readFile(xsdPath, "utf8"));
	if (!check.valid) {
		console.error(`refused: the file does not validate against ${xsdPath}:`);
		for (const e of check.errors) console.error(`  ${e}`);
		return 1;
	}
	if (!xsdArg) console.warn("note: checked against the committed third-party copy of dex_audit.xsd, not the official one from nra.bg (pass --xsd=<file>)");
	const out = resolve(cwd, outArg);
	await mkdir(out, { recursive: true });
	const target = join(out, built.fileName);
	await writeFile(target, built.bytes, { flag: "wx" });
	for (const n of built.notes) console.warn(`note: ${n}`);
	const t = built.totals;
	console.log(
		`wrote ${target} (${encoding}, valid against ${xsdPath}): ${t.orders} order(s), EUR ${centsToDecimal(t.net)} net + ${centsToDecimal(t.vat)} VAT = ${centsToDecimal(t.gross)}; ` +
			`${t.refunds} returned order(s), EUR ${centsToDecimal(t.refunded)}. Due by ${built.dueDate}.`,
	);
	for (const g of t.byTaxGroup) console.log(`  tax group ${g.group} (${g.ratePercent} %): EUR ${centsToDecimal(g.net)} net, ${centsToDecimal(g.vat)} VAT`);
	return 0;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(err: unknown) => {
		console.error("nra:audit failed:", err instanceof Error ? err.message : err);
		process.exit(1);
	},
);
