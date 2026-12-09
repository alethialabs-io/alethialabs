// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// nra:audit: the monthly Наредба Н-18 Приложение № 38 audit file of the e-shop (чл. 52т, ал. 2–3),
// due by the 15th of the next month, from one JSON file, with no database, no network and no
// secrets. The file is @repo/nra's (buildAuditFile); this script reads the input, checks the result
// against dex_audit.xsd and writes it.
//
//   pnpm -C apps/console run nra:audit -- --orders=<audit-orders-YYYY-MM.json> --feed=<audit-feed.json> --out=<dir> [--creation-date=YYYY-MM-DD] [--xsd=…] [--encoding=…]
//   pnpm -C apps/console run nra:audit -- --input=<audit-YYYY-MM.json> --out=<dir> [--xsd=<dex_audit.xsd>] [--encoding=windows-1251|UTF-8]
//
// The first form is the monthly one: `--orders` is the console export's audit-orders-M.json
// (`factura:export`), `--feed` the books' months/M/stripe/audit-feed.json (its refunds), joined by
// @repo/nra `assembleAuditInput`, which refuses while the feed lists a problem. It also writes the
// joined input as <out>/audit-YYYY-MM.input.json, the record of what the file was built from. The
// books repo runs it as `pnpm nra-audit --month M --export <dir>` (its docs/connectors.md).
// `--creation-date` defaults to today (UTC).
//
// audit-YYYY-MM.json (`--input`) is the AuditInput of packages/nra/src/audit-input.ts. Its `stripe` block and
// `taxGroups.noVatCharged` default to the research's rulings (PAYM 4, PROC_ID = STRIPE_PROC_ID, group
// "А"); what is still unconfirmed (AUDIT_OPEN_QUESTIONS) is printed on every run. Writes <out>/audit-<e_shop_n>-<YYYY>-<MM>.xml and
// refuses to overwrite it. Without --xsd the file is checked against the committed copy of the NRA's
// official schema (packages/nra/tests/dex-audit/README.md); pass --xsd if the NRA publishes a newer one.
//
// Exit codes: 0 — written; 1 — refused or could not run (nothing written); 2 — the month has no
// orders, so no file can exist (the reason is printed; nothing written).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AUDIT_OPEN_QUESTIONS, type AuditInput, assembleAuditInput, buildAuditFile, centsToDecimal, parseAuditFeed, parseAuditInput, parseAuditOrders } from "@repo/nra";
import { validateAgainstXsd } from "@repo/nra/xsd";
import { userCwd } from "./lib/esm-only-packages";

/** The committed official dex_audit.xsd (nra.bg, converted to UTF-8; packages/nra/tests/dex-audit/README.md). */
const COMMITTED_XSD = resolve(__dirname, "../../../packages/nra/tests/dex-audit/dex_audit.xsd");

/** The value of `--name=value` in `argv`, or null. */
function arg(argv: readonly string[], name: string): string | null {
	const prefix = `--${name}=`;
	return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? null;
}

/** Runs the command for `argv`; returns the exit code. */
async function main(argv: readonly string[]): Promise<number> {
	const inputPath = arg(argv, "input");
	const ordersPath = arg(argv, "orders");
	const feedPath = arg(argv, "feed");
	const outArg = arg(argv, "out");
	const encodingArg = arg(argv, "encoding") ?? "windows-1251";
	const encoding = encodingArg === "UTF-8" ? "UTF-8" : encodingArg === "windows-1251" ? "windows-1251" : null;
	const joined = Boolean(ordersPath && feedPath && !inputPath);
	if (!outArg || !encoding || !(joined || (inputPath && !ordersPath && !feedPath))) {
		console.error(
			"usage: nra:audit -- --orders=<audit-orders-YYYY-MM.json> --feed=<audit-feed.json> --out=<dir> [--creation-date=YYYY-MM-DD] [--xsd=<dex_audit.xsd>] [--encoding=windows-1251|UTF-8]\n" +
				"   or: nra:audit -- --input=<audit-YYYY-MM.json> --out=<dir> [--xsd=<dex_audit.xsd>] [--encoding=windows-1251|UTF-8]",
		);
		return 1;
	}
	const cwd = userCwd();
	let input: AuditInput;
	let joinedJson: string | null = null;
	if (ordersPath && feedPath) {
		const orders = parseAuditOrders(await readFile(resolve(cwd, ordersPath), "utf8"));
		const feed = parseAuditFeed(await readFile(resolve(cwd, feedPath), "utf8"));
		const creationDate = arg(argv, "creation-date") ?? new Date().toISOString().slice(0, 10);
		const assembled = orders.ok && feed.ok ? assembleAuditInput(orders.value, feed.value, { creationDate }) : null;
		if (!assembled || !assembled.ok) {
			console.error(`refused: ${ordersPath} and ${feedPath} cannot be joined into an audit input:`);
			const problems = [...(orders.ok ? [] : orders.problems), ...(feed.ok ? [] : feed.problems), ...(assembled && !assembled.ok ? assembled.problems : [])];
			for (const problem of problems) console.error(`  ${problem}`);
			return 1;
		}
		for (const w of assembled.warnings) console.warn(`check: ${w}`);
		input = assembled.value;
		joinedJson = `${JSON.stringify(assembled.input, null, 2)}\n`;
	} else {
		const parsed = parseAuditInput(await readFile(resolve(cwd, inputPath ?? ""), "utf8"));
		if (!parsed.ok) {
			console.error(`refused: ${inputPath} is not a valid audit input:`);
			for (const problem of parsed.problems) console.error(`  ${problem}`);
			return 1;
		}
		input = parsed.value;
	}
	const built = buildAuditFile(input, { encoding });
	if (built.status === "refused") {
		console.error("refused: the audit file cannot be built as specified:");
		for (const problem of built.problems) console.error(`  ${problem}`);
		return 1;
	}
	for (const q of AUDIT_OPEN_QUESTIONS) console.warn(`unconfirmed: ${q}`);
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
	if (!xsdArg) console.warn("note: checked against the committed copy of the official dex_audit.xsd (nra.bg, 2022-06-06); pass --xsd=<file> for a newer one");
	const out = resolve(cwd, outArg);
	await mkdir(out, { recursive: true });
	const target = join(out, built.fileName);
	await writeFile(target, built.bytes, { flag: "wx" });
	if (joinedJson !== null) await writeFile(join(out, `audit-${input.month}.input.json`), joinedJson, { flag: "wx" });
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
