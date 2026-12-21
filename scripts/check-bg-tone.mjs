#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The console's Bulgarian addresses the reader formally — „Вие“, capitalised, with plural imperatives
// („Изберете“, „Добавете“) — as B2B software in Bulgarian does. The rules, and the product terms that
// stay English, are in apps/console/i18n/glossary.bg.md. This flags the informal forms in the
// Bulgarian catalogues (apps/console/i18n/messages/bg/*.json), the server's Bulgarian sentences
// (apps/console/i18n/sentences/bg.json) and the Bulgarian validation messages
// (apps/console/i18n/validation-messages.ts):
//
//   · the informal pronouns: ти, теб, тебе, твой and its forms;
//   · a lowercase formal pronoun (вие, вас, ваш…): it is capitalised in direct address;
//   · a verb in the second person singular (можеш, искаш, ще видиш, deploy-неш): a word ending in
//     -еш/-иш/-аш/-яш, minus the nouns and adjectives that merely end that way (EXCEPT_SH);
//   · an informal imperative from INFORMAL_IMPERATIVES — the singular commands the catalogues have
//     used. A singular imperative is not recognisable from its ending alone (it ends like a plural
//     noun or a past tense), so this list is the boundary: a NEW informal imperative it does not name
//     passes unnoticed. Add it here when review finds one.
//
// A string that must keep such a word — a third-person verb spelt like an imperative, or words in the
// READER's own voice (a suggested prompt they send to the assistant) — is listed in ALLOWED by its
// catalogue file and key (or `file:prefix.*`), with the reason beside it.
//
//   node scripts/check-bg-tone.mjs              exit 1 on any finding
//   node scripts/check-bg-tone.mjs --self-test  proves each rule fires and the clean form passes

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BG_DIR = path.join(ROOT, "apps", "console", "i18n", "messages", "bg");

const LETTER = "А-Яа-яЁёЀ-ӿA-Za-z";
const word = (body) => new RegExp(`(?<![${LETTER}])(?:${body})(?![${LETTER}])`, "gu");

const INFORMAL_PRONOUN = word("[Тт]и|[Тт]еб|[Тт]ебе|[Тт]в(?:ой|оя|оят|оята|оето|оите|ое)");
const LOWERCASE_FORMAL = word("вие|вас|ваш|вашия|вашият|вашата|вашето|вашите|ваша|ваше|ваши");
const SECOND_SINGULAR = word("[А-Яа-я]*(?:еш|иш|аш|яш)");
/** Words that end in -еш/-иш/-аш/-яш and are not a verb in the second person singular. */
const EXCEPT_SH = new Set(["наш", "ваш", "кеш", "хеш", "бивш", "лош", "кеш-а", "флаш", "душ", "гаш"]);

/** Informal (singular) imperatives the catalogues have used; the formal form ends in -ете/-айте. */
export const INFORMAL_IMPERATIVES = [
	"избери", "опитай", "добави", "отвори", "свържи", "създай", "запази", "провери", "затвори", "копирай",
	"изтрий", "покажи", "пусни", "въведи", "премахни", "редактирай", "отмени", "филтрирай", "питай", "откажи",
	"помоли", "одобри", "изпрати", "изключи", "включи", "направи", "потвърди", "управлявай", "махни", "постави",
	"отхвърли", "задай", "спри", "инсталирай", "върни", "поискай", "остави", "прегледай", "научи",
	"използвай", "дай", "приеми", "изтегли", "настрой", "продължи", "смени", "започни", "издай",
	"подреди", "напиши", "ползвай", "изисквай", "скрий", "изчисти", "презареди", "надгради", "обнови", "натисни",
	"опиши", "намери", "активирай", "преименувай", "маркирай", "регистрирай", "сканирай", "попитай", "изчакай",
	"закачи", "деплойни", "оправи", "прочети", "съпостави", "пиши", "сподели", "разреши", "подай", "прехвърли",
	"напусни", "промотирай", "дублирай", "докладвай", "кликни", "позволи", "изчисли", "разгъни", "освободи",
	"донеси", "рестартирай", "добавяй", "купи", "свали", "отказвай", "унищожи", "приложи", "преоразмери",
	"разгледай", "генерирай", "свий", "пробвай", "отбележи", "проектирай", "кажи", "замени", "разкажи", "зареди",
	"очаквай", "прикачи", "решавай", "намали", "увеличи", "вярвай", "закотви", "стесни", "известявай", "премини",
	"продължавай", "пресканирай", "отметни", "оттегли", "изостави", "спирай", "погледни", "виж", "ела", "влез",
	"излез", "чакай", "избирай", "сравни", "заключи", "отключи", "качи", "въвеждай",
];
// Not after „да“/„ще“/„не“ (with a clitic between), nor after a bare reflexive „се“: there a perfective
// verb is the third person —
// „да се зареди“, „ще се включи“ — which is spelt exactly like the singular imperative.
const NOT_AFTER_PARTICLE = "(?<!(?:(?:[Дд]а|[Щщ]е|[Нн]е)\\s+(?:(?:се|си|го|ги|я|му|ѝ|й|им|ни|Ви|ли)\\s+){0,2}|(?<![А-Яа-я])се\\s+))";
const IMPERATIVE = new RegExp(
	`${NOT_AFTER_PARTICLE}(?<![${LETTER}])(?:${INFORMAL_IMPERATIVES.map((w) => `${w[0].toUpperCase()}${w.slice(1)}|${w}`).join("|")})(?![${LETTER}])`,
	"gu",
);
// „промени“ and „покани“ are left out of the list: each is also a plural noun (changes, invitations).

/** Strings that keep a flagged word on purpose: `<file>:<key>` → why. */
const ALLOWED = new Map([
	["sentences/bg.json:purchaseStopped", "„друга покупка … я замени“: third person past tense"],
	["checkout.json:intentError.fallback", "„ако проблемът продължи“ is the third person after „ако“, not a command"],
	["design.json:reviewPlan.none", "„ще се добави, промени и унищожи“: third person, what a plan computes"],
	["jobs.json:approval.superseded", "„промяна в проекта замени тази заявка“: third person past tense"],
	["jobs.json:outcome.warningsIntro", "„Runner-ът продължи без тях“: third person past tense"],
	["shell.json:feedback.messagePlaceholder", "„какво Ви направи впечатление“: third person past tense"],
	["support.json:ask.suggestionBilling", "a sample prompt in the reader's own voice, addressed to the assistant"],
	["access.json:groupMapping.copy.source.scim.help", "„когато ги изпрати“: the IdP is the subject, third person"],
	["agent.json:suggestions.*", "suggested prompts: the reader's own words to the assistant („Покажи потреблението ми“)"],
	["agent.json:landing.tryNowOrg", "a suggested prompt in the reader's own voice"],
	["agent.json:landing.tryNowProject", "a suggested prompt in the reader's own voice"],
	["agent.json:topBar.mode.ask", "the name of a mode: what the assistant does („питай“ = it asks first)"],
	["agent.json:controls.ask", "the name of a mode"],
	["agent.json:controls.askTitle", "the name of a mode"],
	["agent.json:controls.autoTitle", "the name of a mode"],
	["agent.json:deploy.admission.kept", "„запази режима“: third person past tense"],
	["agent.json:deploy.warningsHint", "„deploy-ят продължи“: third person past tense"],
	["agent.json:inApp.superseded", "„промяна в средата замени тази заявка“: third person past tense"],
	["agent.json:gallery.noSharedDescription", "„Когато колега сподели“: third person"],
	["approvals.json:decision.block.agent_access_disabled.body", "after „{via} не може да“: the agent is the subject"],
	["approvals.json:decision.block.agents_not_on_production.body", "after „може да“: third person"],
	["approvals.json:outcomeText.actionDestroy", "fills „{via} може да {action}“: third person"],
	["approvals.json:outcomeText.actionRelease", "fills „{via} може да {action}“: third person"],
	["approvals.json:outcomeText.approvedBody", "„{approver} одобри“: third person past; the reader's own branch is „Вие одобрихте“"],
	["approvals.json:outcomeText.expiredApproved", "„{approver} одобри“: third person past; the reader's own branch is „Вие одобрихте“"],
	["evidence.json:driftTab.emptyDescription", "the subject is the refresh-only plan: third person"],
	["gifts.json:redeem.landing.passTitleFrom", "„{sender} Ви изпрати“: third person past tense"],
	["gifts.json:redeem.done.grantedReplacedLede", "„Подаръкът замени“: third person past tense"],
	["gifts.json:redeem.refusal.withdrawnGiftBody", "„Alethia Labs оттегли“: third person past tense"],
	["gifts.json:redeem.refusal.cancelledPassBody", "„{who} го отмени“: third person past tense"],
]);

/** Whether `file:key` is in ALLOWED, exactly or under an entry ending in `.*`. */
function allowed(file, key) {
	const id = `${file}:${key}`;
	if (ALLOWED.has(id)) return true;
	return [...ALLOWED.keys()].some((k) => k.endsWith(".*") && id.startsWith(k.slice(0, -1)));
}

/** Every string leaf of a catalogue, with its dotted key. */
function* leaves(node, prefix = "") {
	for (const [k, v] of Object.entries(node)) {
		const key = prefix ? `${prefix}.${k}` : k;
		if (typeof v === "string") yield [key, v];
		else if (v && typeof v === "object") yield* leaves(v, key);
	}
}

/** The informal forms in one Bulgarian string, as `rule: word` lines. */
export function findings(text) {
	// ICU syntax and argument names are not prose: `{count, plural, one {…}}` keeps its branch text.
	const prose = text.replace(/\{\s*\w+\s*,\s*(?:plural|select|selectordinal)\s*,/g, " ").replace(/\{\w+\}/g, " ");
	const out = [];
	for (const m of prose.matchAll(INFORMAL_PRONOUN)) out.push(`informal pronoun: ${m[0]}`);
	for (const m of prose.matchAll(LOWERCASE_FORMAL)) out.push(`lowercase formal pronoun (capitalise it): ${m[0]}`);
	for (const m of prose.matchAll(SECOND_SINGULAR)) {
		if (!EXCEPT_SH.has(m[0].toLowerCase())) out.push(`second person singular: ${m[0]}`);
	}
	// A hyphenated product verb takes the ending after the hyphen: deploy-неш, push-неш.
	for (const m of prose.matchAll(/-(?:неш|ваш|иш|еш)(?![А-Яа-я])/gu)) out.push(`second person singular: ${m[0]}`);
	for (const m of prose.matchAll(IMPERATIVE)) out.push(`informal imperative: ${m[0]}`);
	return out;
}

/** The server's Bulgarian sentences (`i18n/sentences/bg.json`) — refusals the console shows as they arrive. */
const SENTENCES = path.join(ROOT, "apps", "console", "i18n", "sentences", "bg.json");
/** The shared schemas' validation messages in Bulgarian: the values of `VALIDATION_MESSAGES_BG`. */
const VALIDATION = path.join(ROOT, "apps", "console", "i18n", "validation-messages.ts");

/** Runs the check over every Bulgarian catalogue, the server sentences and the validation messages. */
function check() {
	const report = [];
	const sources = readdirSync(BG_DIR)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((file) => [file, [...leaves(JSON.parse(readFileSync(path.join(BG_DIR, file), "utf8")))]]);
	sources.push(["sentences/bg.json", [...leaves(JSON.parse(readFileSync(SENTENCES, "utf8")))]]);
	// `"English": "Bulgarian"` pairs; the key is the English message, the value is what is shown.
	const pairs = [...readFileSync(VALIDATION, "utf8").matchAll(/"((?:[^"\\]|\\.)+)":\s*"((?:[^"\\]|\\.)+)"/g)];
	sources.push(["validation-messages.ts", pairs.map((m) => [m[1], m[2]])]);
	for (const [file, entries] of sources) {
		for (const [key, text] of entries) {
			if (allowed(file, key)) continue;
			for (const f of findings(text)) report.push(`${file}:${key}  ${f}  — «${text.slice(0, 90)}»`);
		}
	}
	return report;
}

/** Each rule fires on its informal form and stays silent on the formal one. */
function selfTest() {
	const cases = [
		["Избери облачен акаунт.", true],
		["Изберете облачен акаунт.", false],
		["Можеш да го смениш по-късно.", true],
		["Можете да го смените по-късно.", false],
		["в акаунта ти", true],
		["във Вашия акаунт", false],
		["във вашия акаунт", true],
		["пуснете deploy-я отново", false],
		["за да го deploy-неш", true],
		["{count, plural, one {# кеш} other {# кеша}}", false],
		["Нашият хеш е бивш.", false],
		["Страницата не можа да се зареди.", false],
		["Планът ще се включи след малко.", false],
		["Включи го.", true],
		["Runner ще го поеме, щом се освободи.", false],
		["Пази се криптиран.", false],
	];
	let failed = 0;
	for (const [text, informal] of cases) {
		const got = findings(text).length > 0;
		if (got !== informal) {
			failed++;
			console.error(`✗ self-test: «${text}» expected ${informal ? "a finding" : "none"}, got ${JSON.stringify(findings(text))}`);
		}
	}
	if (failed) process.exit(1);
	console.log(`✓ check-bg-tone self-test: ${cases.length} cases`);
}

if (process.argv.includes("--self-test")) selfTest();
else {
	const report = check();
	if (report.length) {
		for (const line of report) console.error(`✗ ${line}`);
		console.error(`\ncheck-bg-tone: ${report.length} informal form(s). The console addresses the reader as „Вие“ — apps/console/i18n/glossary.bg.md.`);
		process.exit(1);
	}
	console.log("✓ check-bg-tone: the Bulgarian catalogues, server sentences and validation messages address the reader formally");
}
