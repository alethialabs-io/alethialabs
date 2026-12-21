# Bulgarian in the console: tone and terms

How the console's Bulgarian catalogues (`apps/console/i18n/messages/bg/*.json`) are written.
`scripts/check-bg-tone.mjs` (`pnpm check:bg-tone`) enforces the tone rules it can recognise. The
term list is for people and reviewers; no check reads it.

Bulgarian is served only where the 2026-12-09 ruling allows it: when the reader saved Bulgarian in
account settings, and on the purchase path for a Bulgarian browser (`ACCEPT_LANGUAGE_ROUTES` in
`apps/console/i18n/locales.ts`). Nothing here widens that.

## Tone: the formal „Вие“

The console is B2B software, and B2B software in Bulgarian addresses the reader formally.

| Write | Not | Rule |
|---|---|---|
| Вие, Вас, Ви | ти, теб, ти (clitic) | Formal plural. Capitalised in direct address. |
| Вашия акаунт, във Вашия акаунт | акаунта ти, в акаунта ти | Possessive goes in front, with no definite article. „в“ becomes „във“ before „В“. |
| Създайте първия си проект | Създай първия си проект | The reflexive „си“ stays. |
| Можете, имате, ще видите | можеш, имаш, ще видиш | Second person plural. |
| deploy-нете | deploy-неш | The same on a hyphenated product verb. |
| Влезли сте, Сигурни ли сте? | Влязъл си, Сигурен ли си? | Participles and adjectives agree in the plural. |
| Изберете, Добавете, Опитайте отново | Избери, Добави, Опитай пак | Commands, including short button labels, are formal plural imperatives. |
| Отказ, Изход, Премахване | — | A label that is a noun or verbal noun stays a noun. |

Third person stays third person: „Alethia ще го включи“, or „трябва някой да потвърди“ after „да“.
The check leaves a perfective verb alone after „да“, „ще“ or „не“, because in those positions it is
spelt like the informal imperative.

## Product terms that stay English

These terms keep their English spelling, and Bulgarian grammar attaches with a hyphen: the definite
article (deploy-ят, deploy-я, repo-то, runner-а, cluster-а, namespace-ът) or a verb ending
(deploy-нете, deploy-ва).

- **Infrastructure-as-code verbs and objects:** plan, apply, deploy, destroy, drift, state, module,
  provider, OpenTofu, Terraform.
- **Kubernetes and GitOps:** Kubernetes, cluster, namespace, node pool, pod, chart, Helm, ArgoCD,
  ApplicationSet, vCluster, add-on, GitOps, apps repo.
- **Alethia's own names:** Alethia, Elench, Fabric, runner, Architecture (page name), the plan names
  Hobby, Pro and Enterprise.
- **Identity and integrations:** SSO, SCIM, OIDC, IdP, MFA, GitHub App, webhook, token, API, CLI.
- **Clouds and their services:** AWS, Azure, GCP, Hetzner, Alibaba Cloud, plus each cloud's own
  service names (EKS, AKS, GKE, S3…).

Everything else is translated: проект (project), среда (environment), организация (organization),
екип (team), роля (role), разрешение (permission), одобрение (approval), сигнал (alert),
доказателство (evidence), задача (job, in running text; „job“ in tables and IDs), облачен акаунт
(cloud account), хранилище or repo (repository: „repo“ in GitOps contexts, „хранилище“ in prose).

## Adding to the check

`INFORMAL_IMPERATIVES` in `scripts/check-bg-tone.mjs` lists the singular imperatives the catalogues
have used. A singular imperative cannot be recognised from its ending, so a new one passes the check
until it is added to that list. Add a form there as soon as review finds one. A string that must keep a
flagged word, such as a third-person verb that the check cannot tell apart, goes in `ALLOWED` by its
`file:key`, with the reason.
