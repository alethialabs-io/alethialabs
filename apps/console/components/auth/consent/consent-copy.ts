// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The consent screen's words, verbatim from the signed-off design (docs/design/agt-l2/SPEC.md §5b and
// the prototype's consent surface). The text lives in the `auth.consent` catalogue (English is the
// source, Bulgarian its translation); this hook hands it to the screen in the shape the screen reads,
// so a copy change is one catalogue diff. What each permission is called is the catalogue's
// `auth.consent.scopes`, in the same English words as the connected-agents board's `SCOPE_WORDS`,
// so the screen that grants a permission and the sheet that shows it agree.

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import type { AgentScope } from "@/lib/approvals/scopes";

/** What one permission is called on the screen, and what it lets an app do. */
interface ScopeWords {
	label: string;
	detail: string;
}

/**
 * Every sentence the consent screen says, in the reader's language: the eyebrows, `COPY` (keyed by
 * where each sentence appears), `MESSAGES` (the pages with nothing to decide, SPEC §5b cases 13, 14,
 * 17–21), what each permission is called (`SCOPE_WORDS`) and the verb it stands for in "Your role …
 * can't {verb}" (`SCOPE_VERB_WORD`, case 8).
 */
export function useConsentCopy() {
	const t = useTranslations("auth.consent");
	return useMemo(() => {
		const scopeWords: Record<AgentScope, ScopeWords> = {
			read: { label: t("scopes.read.label"), detail: t("scopes.read.detail") },
			design: { label: t("scopes.design.label"), detail: t("scopes.design.detail") },
			plan: { label: t("scopes.plan.label"), detail: t("scopes.plan.detail") },
			apply: { label: t("scopes.apply.label"), detail: t("scopes.apply.detail") },
			destroy: { label: t("scopes.destroy.label"), detail: t("scopes.destroy.detail") },
		};
		const scopeVerbs: Record<AgentScope, string> = {
			read: t("verbs.read"),
			design: t("verbs.design"),
			plan: t("verbs.plan"),
			apply: t("verbs.apply"),
			destroy: t("verbs.destroy"),
		};
		return {
			EYEBROW: t("eyebrow"),
			EYEBROW_CONNECTED: t("eyebrowConnected"),
			SCOPE_WORDS: scopeWords,
			SCOPE_VERB_WORD: scopeVerbs,
			COPY: {
				title: (app: string) => t("title", { app }),
				lede: t("lede"),
				switchAccount: t("switchAccount"),

				verifiedBy: t("verifiedBy"),
				verifiedBySuffix: t("verifiedBySuffix"),
				nameGivenByApp: t("nameGivenByApp"),
				unverified: t("unverified"),
				unverifiedRedirect: t("unverifiedRedirect"),
				unverifiedAlertTitle: t("unverifiedAlertTitle"),
				unverifiedAlertBody: t("unverifiedAlertBody"),

				orgLegend: t("orgLegend"),
				orgSearchLabel: t("orgSearchLabel"),
				orgSearchPlaceholder: (count: number) => t("orgSearchPlaceholder", { count }),
				orgNoMatch: t("orgNoMatch"),
				orgHint: (app: string) => t("orgHint", { app }),
				yourRole: (role: string) => t("yourRole", { role }),
				notAllowed: t("notAllowed"),
				personalLabel: t("personalLabel"),
				personalTitle: t("personalTitle"),
				personalBody: (app: string) => t("personalBody", { app }),

				offTitle: (org: string) => t("offTitle", { org }),
				offBody: (org: string) => t("offBody", { org }),
				notAllowedTitle: (org: string, app: string) => t("notAllowedTitle", { org, app }),
				notAllowedBody: (org: string, app: string) => t("notAllowedBody", { org, app }),
				noProdTitle: (org: string) => t("noProdTitle", { org }),
				noProdBody: (app: string) => t("noProdBody", { app }),
				reconsentTitle: (app: string, org: string, date: string) => t("reconsentTitle", { app, org, date }),
				reconsentBody: t("reconsentBody"),

				scopesLegend: (app: string) => t("scopesLegend", { app }),
				roleCant: (org: string, role: string, verb: string) => t("roleCant", { org, role, verb }),
				noneTicked: t("noneTicked"),
				untickHint: t("untickHint"),
				markNew: t("markNew"),
				markRemoving: t("markRemoving"),

				unknownTitle: t("unknownTitle"),
				unknownBody: (app: string) => t("unknownBody", { app }),
				unknownSuffix: (many: boolean) => (many ? t("unknownSuffixMany") : t("unknownSuffixOne")),

				projectsLegend: t("projectsLegend"),
				allProjects: t("allProjects"),
				allProjectsWhy: t("allProjectsWhy"),
				someProjects: t("someProjects"),
				projectSearchLabel: t("projectSearchLabel"),
				projectSearchPlaceholder: (count: number) => t("projectSearchPlaceholder", { count }),
				projectsChosen: (count: number, names: string) => t("projectsChosen", { count, names }),
				noneChosenYet: t("noneChosenYet"),
				noProjects: (org: string, app: string) => t("noProjects", { org, app }),
				noProjectsPersonal: t("noProjectsPersonal"),
				noProject: t("noProject"),
				currently: (projects: string) => t("currently", { projects }),
				noChange: t("noChange"),
				allProjectsPhrase: t("allProjectsPhrase"),
				and: t("and"),

				changesLabel: t("changesLabel"),
				adds: t("adds"),
				removes: t("removes"),
				projectsStay: (projects: string) => t("projectsStay", { projects }),
				projectsChange: (projects: string) => t("projectsChange", { projects }),

				nameAndEmail: (app: string) => t("nameAndEmail", { app }),
				nameAndEmailWhere: t("nameAndEmailWhere"),

				networkTitle: t("networkTitle"),
				networkBody: t("networkBody"),

				allow: {
					allowing: t("allow.allowing"),
					unverified: t("allow.unverified"),
					update: t("allow.update"),
					allow: t("allow.allow"),
				},
				deny: t("deny"),
				close: t("close"),
				// Browsers ignore `window.close()` in a tab no script opened, so there the button is replaced by
				// this sentence (maintainer ruling on #7866, item 8).
				closeTab: t("closeTab"),
				back: t("back"),
				setupGuide: t("setupGuide"),
			},
			MESSAGES: {
				none: { title: t("messages.none.title"), body: t("messages.none.body") },
				expired: { title: t("messages.expired.title"), body: t("messages.expired.body") },
				answered: { title: t("messages.answered.title"), body: t("messages.answered.body") },
				// G17's shared wording, for a request whose signature or shape did not check out — the spec
				// names the heading; the body is the expired state's instruction, which is what the person must do.
				invalid: { title: t("messages.invalid.title"), body: t("messages.invalid.body") },
				noScopes: (app: string) => ({
					title: t("messages.noScopes.title", { app }),
					body: t("messages.noScopes.body"),
				}),
				switchAccount: (app: string) => ({
					title: t("messages.switchAccount.title"),
					body: t("messages.switchAccount.body", { app }),
					action: t("messages.switchAccount.action"),
				}),
				denied: (app: string) => ({
					title: t("messages.denied.title", { app }),
					body: t("messages.denied.body", { app }),
				}),
				allowed: (app: string, org: string) => ({
					title: t("messages.allowed.title", { app }),
					body: t("messages.allowed.body", { app, org }),
					ret: t("messages.allowed.return", { app }),
					manage: t("messages.allowed.manage"),
				}),
			},
		};
	}, [t]);
}
