# @repo/brand

## 0.8.8

### Patch Changes

- Updated dependencies [84e88fb]
  - @repo/ui@0.13.5

## 0.8.7

### Patch Changes

- Updated dependencies [b05f1cc]
  - @repo/ui@0.13.4

## 0.8.6

### Patch Changes

- Updated dependencies [6e780d1]
  - @repo/ui@0.13.3

## 0.8.5

### Patch Changes

- Updated dependencies [7b123b6]
  - @repo/ui@0.13.2

## 0.8.4

### Patch Changes

- Updated dependencies [4398be2]
  - @repo/ui@0.13.1

## 0.8.3

### Patch Changes

- Updated dependencies [1c57163]
  - @repo/ui@0.13.0
  - @repo/legal@0.14.2

## 0.8.2

### Patch Changes

- 0497832: The social card and the web app manifest carry the public one-liner: "Let your coding agent build your cloud. You approve every apply."

## 0.8.1

### Patch Changes

- @repo/legal@0.14.1

## 0.8.0

### Minor Changes

- 8bc382e: The console is set in IBM Plex. `@repo/brand/console-fonts` loads IBM Plex Sans (variable, 100–700) and IBM Plex Mono (400/500/600), IBM's own unmodified files under SIL OFL 1.1 (Reserved Font Name "Plex"), and the console's stylesheet points `--font-sans`, `--font-display`, `--font-grotesk` and `--font-mono` at them. `@repo/brand/fonts` (Geist, Geist Mono, Space Grotesk) is unchanged and still serves the docs.

  `tokens.css` gains `--font-wordmark` and `--font-wordmark-tag`, which the lockup now reads so the logo keeps Space Grotesk and Geist Mono in every app, and `--tracking-title` (-0.025em, Tailwind's tracking-tight) for in-UI titles. Its rules that named `--font-geist-sans` or `--font-geist-mono` directly now read `--font-display` and `--font-mono`, which resolve to the same faces outside the console.

  `@repo/ui`: `SectionHeading`, `Alert`, `Empty` and `ErrorState` titles use `tracking-title` instead of `tracking-tight` or a literal; the value is the same wherever an app does not retune it.

- 633b891: `.vx-label`, a sentence-case label in the UI face (600, the 12px rung, secondary ink), in `@layer components` so a site's own utilities win. The console uses it where it used to spell out a mono uppercase eyebrow in utilities, and restyles `.vx-eyebrow` and `.vx-status` the same way in its own stylesheet; the docs keep both as they were.

  `@repo/ui`: `StatusBadge` marks a label that is the raw status string with `data-status-label="raw"`, so an app can set it in sentence case without changing the text. The filter bar's reset, the date and quick-range field labels, and the filter-chip and funnel group headers use `vx-label`.

### Patch Changes

- Updated dependencies [8bc382e]
- Updated dependencies [633b891]
- Updated dependencies [26adcdc]
- Updated dependencies [f0f6096]
- Updated dependencies [8bc382e]
  - @repo/ui@0.12.4
  - @repo/legal@0.14.0
  - @repo/privacy@0.1.5

## 0.7.10

### Patch Changes

- 8dcc7a6: `@repo/ui/tabs`: in the `line` variant the active trigger no longer draws a border box in the light theme. It shows only the underline, as it already did in the dark theme. `@repo/brand` hides the corner marks on a line tab when it is active or hovered. Keyboard focus still shows them.
  A segmented tab list with `data-marks="none"` also leaves the marks off.
- Updated dependencies [8dcc7a6]
- Updated dependencies [8dcc7a6]
  - @repo/ui@0.12.3

## 0.7.9

### Patch Changes

- 948e08b: A fifth display rung, `--text-display-2xs` (21px, 20 and 19 on narrower screens), for a statement set in display voice inside a console pane: the Evidence truth sentence of the approved mockup.

## 0.7.8

### Patch Changes

- Updated dependencies [a9f72f2]
  - @repo/ui@0.12.2
  - @repo/legal@0.13.6

## 0.7.7

### Patch Changes

- 6cd79ff: `brandFontVariables` is documented for the `<html>` element. On `<body>` the tokens resolve without the font variables, and the page falls back to the system font.

## 0.7.6

### Patch Changes

- @repo/legal@0.13.5

## 0.7.5

### Patch Changes

- Updated dependencies [aa6331a]
  - @repo/ui@0.12.1

## 0.7.4

### Patch Changes

- @repo/legal@0.13.4

## 0.7.3

### Patch Changes

- Updated dependencies [4195886]
  - @repo/ui@0.12.0

## 0.7.2

### Patch Changes

- Updated dependencies [2ef411e]
- Updated dependencies [687f18c]
  - @repo/ui@0.11.0

## 0.7.1

### Patch Changes

- Updated dependencies [7856c0a]
- Updated dependencies [854a223]
  - @repo/ui@0.10.0
  - @repo/legal@0.13.3

## 0.7.0

### Minor Changes

- 292e34a: Vendor marks are always drawn as their owners supply them: trademark terms (AWS §9 among them) forbid recolouring. `ProviderIcon` drops its `mono` prop and applies no filter, desaturation or opacity: cloud marks keep their colours, GitLab is no longer flattened to a silhouette, and Google's "G" is always Google's gradient file. `@repo/brand`'s `Prov` and the provider row on the public site no longer grey or fade the marks.

### Patch Changes

- Updated dependencies [292e34a]
  - @repo/ui@0.9.0

## 0.6.0

### Minor Changes

- 6c03415: Vendor marks are their owners' current ones (2026-12-21). AWS is the logo introduced at re:Invent 2026 (`static/aws/aws-logo.svg` for light surfaces, `aws-logo-dark.svg` for dark), replacing the `static/aws/favicon_*.png` tiles. DigitalOcean is its black/white mark (`static/digitalocean/digitalocean-mark{,-dark}.svg`, replacing `favicon_*.png`); Google Cloud's favicons are the gradient cloud (no 256 px file any more); Docker (`icons/dockerhub/docker-mark-{ether,zero}.svg`), Bitbucket (`icons/bitbucket/bitbucket-tile-{light,dark}.svg`) and Vault (`icons/vault/Vault-LogoMark_on{Light,Dark}.svg`) replace their PNGs; `icons/google/g-logo.png`, `icons/googlechat/chat_2026_192px.svg` and GitHub's Invertocat SVGs are new. Each file's source is in `brand-marks.json`, which is not published. `ProviderIcon` renders AWS, DigitalOcean and Bitbucket as a light/dark pair (`VECTOR_MARKS`), Google's colour "G" as Google's gradient file (`GOOGLE_G_FILE`), and GitHub from GitHub's own path (`GITHUB_MARK`), which `@repo/brand`'s footer now shares. `@repo/brand` drops `IntegrationLogo` and `IntegrationId` from `site-primitives`: nothing rendered them, and they requested files `@repo/assets` stopped shipping on 2026-09-30.

### Patch Changes

- Updated dependencies [6c03415]
  - @repo/ui@0.8.0

## 0.5.13

### Patch Changes

- Updated dependencies [1f0079e]
  - @repo/ui@0.7.0

## 0.5.12

### Patch Changes

- c2bc474: Dependency update from Dependabot (#9599).
- Updated dependencies [c2bc474]
  - @repo/legal@0.13.2

## 0.5.11

### Patch Changes

- Updated dependencies [f012672]
  - @repo/privacy@0.1.4
  - @repo/ui@0.6.3
  - @repo/legal@0.13.1

## 0.5.10

### Patch Changes

- Updated dependencies [331d47a]
  - @repo/legal@0.13.0

## 0.5.9

### Patch Changes

- 79cc80d: Dependency update from Dependabot (#9344).
- Updated dependencies [79cc80d]
  - @repo/legal@0.12.4
  - @repo/ui@0.6.2

## 0.5.8

### Patch Changes

- 0c1ee3c: Dependency update from Dependabot (#9312).
- Updated dependencies [0c1ee3c]
  - @repo/legal@0.12.3

## 0.5.7

### Patch Changes

- @repo/legal@0.12.2

## 0.5.6

### Patch Changes

- Updated dependencies [966267a]
  - @repo/privacy@0.1.3
  - @repo/ui@0.6.1
  - @repo/legal@0.12.1

## 0.5.5

### Patch Changes

- 4fd02fe: The site header's Company menu links `/brand`, which no navigation reached before.

## 0.5.4

### Patch Changes

- Updated dependencies [9a33a51]
- Updated dependencies [f73d55a]
  - @repo/legal@0.12.0
  - @repo/ui@0.6.0

## 0.5.3

### Patch Changes

- Updated dependencies [2fe8418]
  - @repo/legal@0.11.2

## 0.5.2

### Patch Changes

- Updated dependencies [3a445b5]
  - @repo/ui@0.5.0
  - @repo/legal@0.11.1

## 0.5.1

### Patch Changes

- 2222e69: Bulgarian translations of the Privacy Policy, the Cookie Notice and the Acceptable Use Policy (`pages/privacy.bg`, `pages/cookies.bg`, `pages/acceptable-use.bg`, indexed by English title in `pages/bulgarian-translations`), each rendered as the page's `#bg` section beside the unchanged sealed English; the Privacy Policy and Cookie Notice records now list `bg-BG`. The Bulgarian site chrome keeps the English tagline and names the console link „Конзола“.
- Updated dependencies [2222e69]
  - @repo/legal@0.11.0

## 0.5.0

### Minor Changes

- caf4546: Bulgarian interface text for the purchase path: `localizePlan` / `localizeAiPlan` and a `locale` argument on the price-label and availability copy (plan-catalog), `openMarketSummary(cells, "bg")` (legal), and a `locale` and `languageSwitch` on `SiteShell` with the chrome's words in `site-text` (brand). English output is unchanged.

### Patch Changes

- Updated dependencies [caf4546]
  - @repo/legal@0.10.0

## 0.4.8

### Patch Changes

- Updated dependencies [878ff1e]
  - @repo/legal@0.9.4

## 0.4.7

### Patch Changes

- Updated dependencies [b777650]
  - @repo/legal@0.9.3

## 0.4.6

### Patch Changes

- 2dc5fc7: Dependency update from Dependabot (#8928).
- Updated dependencies [2dc5fc7]
  - @repo/legal@0.9.2
  - @repo/ui@0.4.6

## 0.4.5

### Patch Changes

- 01c2e22: StatusBadge gains a `caution` tier — a ring with a dot in it — for something still working and about to stop, such as an expiring SCIM credential.
- Updated dependencies [01c2e22]
  - @repo/ui@0.4.5

## 0.4.4

### Patch Changes

- @repo/legal@0.9.1

## 0.4.3

### Patch Changes

- b0cbb67: Drops the Services link from the site header's Company menu and from the site footer's Company column. The /services page is being removed from the public site.

## 0.4.2

### Patch Changes

- Updated dependencies [3eb76fd]
- Updated dependencies [0165062]
- Updated dependencies [8f9930d]
  - @repo/legal@0.9.0
  - @repo/ui@0.4.4

## 0.4.1

### Patch Changes

- Updated dependencies [238961f]
  - @repo/legal@0.8.0

## 0.4.0

### Minor Changes

- 6a133bc: The site footer shows GitHub, LinkedIn, X and YouTube as icon links above the copyright line. The "News & updates" column becomes "Updates", with Releases (`/releases`), News and the Changelog (`/news/changelog`), all on the site; the changelog no longer links to GitHub's release list.

### Patch Changes

- d8d910a: A source comment now points at the status page's new home in alethialabs-io/web; no code change (#7969).
- @repo/legal@0.7.3

## 0.3.11

### Patch Changes

- @repo/legal@0.7.2

## 0.3.10

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.
- Updated dependencies [a079021]
  - @repo/legal@0.7.1
  - @repo/privacy@0.1.2
  - @repo/ui@0.4.3

## 0.3.9

### Patch Changes

- Updated dependencies [74ed2a2]
  - @repo/legal@0.7.0

## 0.3.8

### Patch Changes

- Updated dependencies [68144ff]
  - @repo/legal@0.6.0

## 0.3.7

### Patch Changes

- Updated dependencies [62f0a0c]
  - @repo/legal@0.5.2

## 0.3.6

### Patch Changes

- Updated dependencies [7fa8783]
  - @repo/legal@0.5.1

## 0.3.5

### Patch Changes

- Updated dependencies [29ce36f]
- Updated dependencies [3a0dea2]
- Updated dependencies [e92255c]
  - @repo/ui@0.4.2
  - @repo/legal@0.5.0

## 0.3.4

### Patch Changes

- Updated dependencies [8487ae5]
  - @repo/legal@0.4.0

## 0.3.3

### Patch Changes

- Updated dependencies [fa9692b]
  - @repo/legal@0.3.0

## 0.3.2

### Patch Changes

- Updated dependencies [d0d492d]
  - @repo/legal@0.2.0

## 0.3.1

### Patch Changes

- Updated dependencies [d66abe1]
  - @repo/ui@0.4.1

## 0.3.0

### Minor Changes

- 2518979: Add `./thinking-indicator` (#7870): `ThinkingIndicator`, the inline `[·]` mark beside a rotating progressive verb for an agent that is thinking. It starts on a random verb from `THINKING_VERBS` (283 of them), changes every 2.5s and never repeats any of the last 20; under reduced motion the verb is fixed and the mark static. Screen readers hear "Thinking" once through `role="status"`, not every rotation. Also exports `THINKING_VERBS`, `BANNED_VERB_STEMS`, `startVerbRotation`, `pickNextVerb` and `useReducedMotion`.

### Patch Changes

- Updated dependencies [9ff6629]
- Updated dependencies [d1ba621]
  - @repo/ui@0.4.0

## 0.2.2

### Patch Changes

- 08d1b28: `ProviderId` (the `Prov` logo's id) now accepts every provider `ProviderIcon` draws, including Hetzner, instead of only AWS, GCP and Azure.

## 0.2.1

### Patch Changes

- Updated dependencies [c714998]
  - @repo/ui@0.3.0

## 0.2.0

### Minor Changes

- 1d4cd23: Add the once-per-session intro splash: `IntroSplash` from `@repo/brand/site-intro-splash` (`[ Alethia · LABS ]` over "Truth, brought into focus.", CSS-only motion in `tokens.css` under `.ah-intro*` with a reduced-motion rule), and its inline `<head>` gate `INTRO_GATE_SCRIPT` from `@repo/brand/site-intro-gate`.
- ee3d8cb: Add the `[·]` mark loader: `MarkLoader` from `@repo/brand/loader` (inline, region and page sizes, CSS-only motion in `tokens.css` with a reduced-motion rule), a `pending` prop on `Button`, and `Spinner` now draws the mark.

### Patch Changes

- Updated dependencies [0c2b83c]
- Updated dependencies [c903fb6]
- Updated dependencies [ee3d8cb]
- Updated dependencies [379329f]
  - @repo/legal@0.1.2
  - @repo/ui@0.2.0

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".
- Updated dependencies [08f55f5]
  - @repo/legal@0.1.1
  - @repo/privacy@0.1.1
  - @repo/ui@0.1.1

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.

### Patch Changes

- Updated dependencies [eaeb9a3]
  - @repo/legal@0.1.0
  - @repo/privacy@0.1.0
  - @repo/ui@0.1.0
