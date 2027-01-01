// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "./locales";

/*
 * The Bulgarian wording of the validation messages the schemas in `lib/validations/` write.
 *
 * Those schemas are shared: the same `z.object` checks a console form, an API body and a CLI request,
 * and the API and the CLI must keep answering in English. So the schemas keep their English
 * messages, and the console translates them FOR THE SCREEN ONLY, where a field shows its error
 * (`FormMessage`, through `FormMessageTranslatorProvider` in `app/providers.tsx`).
 *
 * Keyed by the English text, gettext-style, because the English text IS the message the schema
 * emits. `tests/i18n/validation-messages.test.ts` fails when a key here no longer appears in
 * `lib/validations/` (a renamed message would silently fall back to English) and when a literal
 * message there has no entry and is not one of the API-only messages it lists.
 *
 * The generic messages (a too-short string, a malformed e-mail, a missing field) come from Zod's own
 * Bulgarian locale, which `ZodLocale` sets in the browser; this file covers only the ones the
 * schemas spell out.
 */
export const VALIDATION_MESSAGES_BG: Readonly<Record<string, string>> = {
	"A chart source is required": "Изберете източник на chart",
	"A claim name is at most 128 characters": "Името на claim е най-много 128 символа",
	"A credential can live at most a year": "Идентификационните данни могат да важат най-много година",
	"A credential must live at least a day": "Идентификационните данни трябва да важат поне ден",
	"A cron job needs a schedule": "Задачата по разписание има нужда от разписание",
	"A group value is at most 512 characters": "Стойността на групата е най-много 512 символа",
	"A hostname applies only to a public service. Make the service public, or clear the hostname.":
		"Hostname се задава само на публична услуга. Направете услугата публична или изчистете hostname.",
	"A project name is required": "Въведете име на проекта",
	"A public service needs a domain for this environment. Set a domain on the DNS node, or make the service private.":
		"Публичната услуга има нужда от домейн за тази среда. Задайте домейн във възела DNS или направете услугата частна.",
	"A schedule applies only to a cron job": "Разписание се задава само на задача по разписание",
	"A secret reference is a store path, not a value": "Препратката към secret е път в хранилището, а не стойност",
	"A secret reference is required": "Въведете препратка към secret",
	"A tag starts with a letter and uses letters, digits and _ . : - / only.":
		"Тагът започва с буква и съдържа само букви, цифри и _ . : - /.",
	"A webhook, Splunk or Datadog destination needs its secret; an S3 destination takes none.":
		"Webhook, Splunk или Datadog дестинацията има нужда от своя secret; S3 дестинацията не приема такъв.",
	"Add at least one Latin, Cyrillic or Greek letter or a digit so the project gets an address.": "Добавете поне една латинска, кирилска или гръцка буква или цифра, за да получи проектът адрес.",
	"Another environment in this organization already serves this address. Choose another hostname, or make that environment's service private first.":
		"Друга среда в тази организация вече обслужва този адрес. Изберете друг hostname или първо направете услугата в онази среда частна.",
	"Another public service in this environment answers on this hostname. Give one of them its own hostname, or make one private.":
		"Друга публична услуга в тази среда отговаря на този hostname. Дайте на една от тях собствен hostname или направете едната частна.",
	"An HTTP check needs a path starting with /": "HTTP проверката има нужда от път, който започва с /",
	"An S3 destination takes no secret.": "S3 дестинацията не приема secret.",
	"An organization name is required.": "Въведете име на организацията.",
	"Binding target is required": "Изберете цел за свързването",
	"Bucket name is required": "Въведете име на bucket-а",
	"Change at least one setting.": "Променете поне една настройка.",
	"Choose at least one scope": "Изберете поне един scope",
	"Client ID is required": "Въведете Client ID",
	"Client secret is required": "Въведете Client secret",
	"Cloud account is required": "Изберете облачен акаунт",
	"Desired nodes must be at least min nodes": "Желаният брой nodes трябва да е поне колкото минималния",
	"Desired nodes must be at most max nodes": "Желаният брой nodes трябва да е най-много колкото максималния",
	"Duplicate variable name.": "Променлива с това име вече има.",
	"Each scope once": "Всеки scope само веднъж",
	"Enter a full repository URL (https://…)": "Въведете пълния URL на хранилището (https://…)",
	"Enter a name.": "Въведете име.",
	"Enter a number.": "Въведете число.",
	"Enter a valid git repository URL (https:// or git@…).": "Въведете валиден URL на git хранилище (https:// или git@…).",
	"Enter an AWS region, such as eu-central-1.": "Въведете AWS регион, например eu-central-1.",
	"Enter an IAM role ARN.": "Въведете ARN на IAM роля.",
	"Enter an S3 bucket name.": "Въведете име на S3 bucket.",
	"Enter the chart path within the repository.": "Въведете пътя до chart-а в хранилището.",
	"Enter the code.": "Въведете кода.",
	"Enter the group's value as your identity provider sends it": "Въведете стойността на групата точно както я изпраща Вашият доставчик на идентичност",
	"Enter your IdP's entity ID. Copy it from your IdP; it is not one of the values above.":
		"Въведете entity ID на своя IdP. Копирайте го от IdP-то; това не е някоя от стойностите по-горе.",
	"Env var name is required": "Въведете име на променливата на средата",
	"Give the connection a name, such as Okta": "Дайте име на връзката, например Okta",
	"Give the group a name": "Дайте име на групата",
	"Give the provider an id": "Дайте id на доставчика",
	"Grant at least one permission.": "Дайте поне едно право.",
	"Hash key is required": "Въведете hash key",
	"Image is required": "Въведете image",
	"Invalid event pattern.": "Невалиден шаблон за събитие.",
	"Lowercase letters, numbers and dashes only": "Само малки букви, цифри и тирета",
	"Lowercase letters, numbers and hyphens.": "Малки букви, цифри и тирета.",
	"Max nodes must be at least min nodes": "Максималният брой nodes трябва да е поне колкото минималния",
	"Maximum pods must be at least minimum pods": "Максималният брой pod-ове трябва да е поне колкото минималния",
	"Must be a domain, e.g. acme.com": "Трябва да е домейн, например acme.com",
	"Must be an https:// address.": "Трябва да е https:// адрес.",
	"Must be an https:// issuer URL": "Трябва да е https:// issuer URL",
	"Name the claim or attribute that carries the groups": "Посочете claim-а или атрибута, който носи групите",
	"Name your role": "Дайте име на ролята",
	"Notices never appear in-app. Choose where to send them.":
		"Съобщенията никога не се показват в приложението. Изберете къде да се изпращат.",
	"Port 80 can only be the first port: the service already answers on port 80 for its first port.":
		"Порт 80 може да е само първият порт: услугата вече отговаря на порт 80 за първия си порт.",
	"Pick a cloud, or say which one you need": "Изберете облак или напишете кой Ви трябва",
	"Pick a slug.": "Изберете slug.",
	"Pick at least one event.": "Изберете поне едно събитие.",
	"Project name is required": "Въведете име на проекта",
	"Region is required": "Изберете регион",
	"Remove the invisible or control characters from the name.": "Премахнете невидимите или управляващите знаци от името.",
	"Remove the spaces at the start or end of the value": "Премахнете интервалите в началото или в края на стойността",
	"Repo URL is required": "Въведете URL на хранилището",
	"Retries apply only to a job or a cron job": "Повторни опити се задават само на задача или задача по разписание",
	"Select a VPC when using an existing network": "Изберете VPC, когато използвате съществуваща мрежа",
	"Select a connected DNS provider": "Изберете свързан DNS доставчик",
	"Select a connected chart repository provider": "Изберете свързан доставчик на chart хранилище",
	"Select a connected container registry": "Изберете свързан container registry",
	"Select a connected secret store": "Изберете свързан secret store",
	"Tell us a little more": "Разкажете ни малко повече",
	"That code is too long.": "Кодът е твърде дълъг.",
	"That name is reserved for the user's own details": "Това име е запазено за данните на самия потребител",
	"The email domain your IdP asserts for": "Имейл домейнът, за който Вашият IdP удостоверява",
	"This DNS provider isn't available yet": "Този DNS доставчик още не е наличен",
	"This applies only to a service that keeps running, not to a job": "Това се отнася само за услуга, която работи постоянно, а не за задача",
	"This port is listed twice. List each port and protocol once.": "Този порт е посочен два пъти. Посочете всеки порт и протокол веднъж.",
	"This chart repository provider isn't available yet": "Този доставчик на chart хранилище още не е наличен",
	"This registry isn't available yet": "Този registry още не е наличен",
	"This secret store isn't available yet": "Този secret store още не е наличен",
	"Two ports have this name. Give each port its own name.": "Два порта имат това име. Дайте на всеки порт собствено име.",
	"Use a path that ends in “/”, with no leading “/” and no “..”.": "Използвайте път, който завършва на „/“, без „/“ в началото и без „..“.",
	"Use a valid tfvar name (letters, digits, underscore).": "Използвайте валидно име на tfvar (букви, цифри, долна черта).",
	"Use at least 16 characters.": "Използвайте поне 16 символа.",
	"Use five cron fields (e.g. */5 * * * *) or @hourly, @daily, @weekly, @monthly": "Използвайте пет cron полета (напр. */5 * * * *) или @hourly, @daily, @weekly, @monthly",
	"Use letters, digits and _ . : - / only.": "Използвайте само букви, цифри и _ . : - /.",
	"Use letters, digits and underscores, not starting with a digit": "Използвайте букви, цифри и долни черти, без да започвате с цифра",
	"Use one DNS label: lowercase letters, digits and hyphens, at most 63, not starting or ending with a hyphen": "Използвайте един DNS етикет: малки букви, цифри и тирета, най-много 63, без тире в началото или края",
	"Use true or false.": "Използвайте true или false.",
	"Variable name is required.": "Въведете име на променливата.",
	"Your IdP's signing certificate is required.": "Нужен е сертификатът за подписване на Вашия IdP.",
	"a token needs a name": "токенът има нужда от име",
	"must be a DNS-1123 label: lowercase alphanumerics and '-', starting and ending alphanumeric":
		"трябва да е DNS-1123 етикет: малки букви, цифри и „-“, като започва и завършва с буква или цифра",
};

/**
 * The words a field shows for a validation message, in `locale`. English, and any message this
 * file does not know, are shown as the schema wrote them.
 */
export function translateValidationMessage(locale: Locale, message: string): string {
	if (locale === "en") return message;
	return VALIDATION_MESSAGES_BG[message] ?? message;
}
