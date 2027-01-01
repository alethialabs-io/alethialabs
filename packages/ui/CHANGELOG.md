# @repo/ui

## 0.13.5

### Patch Changes

- 84e88fb: `Button` `variant="destructive"` also drops the red when it is `aria-disabled="true"` and not pending, the same way a natively disabled one does, so a focusable-disabled destructive trigger does not look armed.

## 0.13.4

### Patch Changes

- b05f1cc: `Button` `variant="destructive"`, and the destructive `DropdownMenuItem` and `ContextMenuItem`, are red: the label and the border use the failed-status red (`--status-failed-fg`, falling back to `--destructive` where that token is not loaded) at rest, on hover and on keyboard focus. A disabled destructive button that is not pending drops the red and reads as a disabled outline button; a disabled destructive menu item drops it too. `--destructive` and `--signal-critical` are unchanged.

## 0.13.3

### Patch Changes

- 6e780d1: `Button` `variant="destructive"`: the label and the border are the critical signal (`--destructive`) at rest, with a transparent fill and the critical surface on hover, so an armed destructive action no longer computes to the same ink, fill and border as the outline Cancel beside it. Destructive `DropdownMenuItem` and `ContextMenuItem` highlight with the same critical surface instead of a `--destructive` alpha.

## 0.13.2

### Patch Changes

- 7b123b6: Notice: the support reference line wraps evenly, so a narrow notice no longer leaves one word alone on its last line.

## 0.13.1

### Patch Changes

- 4398be2: `DateRangeFilter`: the trigger's pre-mount width reserves the year when the range's label writes it (the first days of January), so the trigger no longer grows at hydration and moves the controls beside it; adds `rangeLabelCarriesYear`.

## 0.13.0

### Minor Changes

- 1c57163: `GroupedFilterSheet` is now `GroupedFilterDialog` (`@repo/ui/grouped-filter-dialog`): a framed 680px dialog with every group's options visible at once, whose selection is a draft until its primary button applies it. The primary button's words come from `applyLabel`, and Cancel, Clear and the select-all names from `words`. `QuickRangeFilter` takes `custom`, a last "Custom range…" entry that turns its popover into the precise picker the caller passes as `custom.panel`; the picker's panel is exported on its own as `DateRangePanel`.

  The precise picker writes days as "24 Dec 2026" and times on a 24-hour clock in text fields (typed days and times are read; text that does not read holds Apply back), where it used the browser's native date and time inputs, and it puts the calendar beside the fields from `sm` up, so the panel is about 330px tall. `DateRangeLabels` gains `day` and `time`, the fields' names. `ListToolbar`'s search takes `fluid`, which lets it narrow to 144px before the row wraps; `ListToolbarSkeleton` takes the same `fluid`.

## 0.12.4

### Patch Changes

- 8bc382e: The console is set in IBM Plex. `@repo/brand/console-fonts` loads IBM Plex Sans (variable, 100–700) and IBM Plex Mono (400/500/600), IBM's own unmodified files under SIL OFL 1.1 (Reserved Font Name "Plex"), and the console's stylesheet points `--font-sans`, `--font-display`, `--font-grotesk` and `--font-mono` at them. `@repo/brand/fonts` (Geist, Geist Mono, Space Grotesk) is unchanged and still serves the docs.

  `tokens.css` gains `--font-wordmark` and `--font-wordmark-tag`, which the lockup now reads so the logo keeps Space Grotesk and Geist Mono in every app, and `--tracking-title` (-0.025em, Tailwind's tracking-tight) for in-UI titles. Its rules that named `--font-geist-sans` or `--font-geist-mono` directly now read `--font-display` and `--font-mono`, which resolve to the same faces outside the console.

  `@repo/ui`: `SectionHeading`, `Alert`, `Empty` and `ErrorState` titles use `tracking-title` instead of `tracking-tight` or a literal; the value is the same wherever an app does not retune it.

- 633b891: `.vx-label`, a sentence-case label in the UI face (600, the 12px rung, secondary ink), in `@layer components` so a site's own utilities win. The console uses it where it used to spell out a mono uppercase eyebrow in utilities, and restyles `.vx-eyebrow` and `.vx-status` the same way in its own stylesheet; the docs keep both as they were.

  `@repo/ui`: `StatusBadge` marks a label that is the raw status string with `data-status-label="raw"`, so an app can set it in sentence case without changing the text. The filter bar's reset, the date and quick-range field labels, and the filter-chip and funnel group headers use `vx-label`.

- 26adcdc: `CopyButton` and `CommandLine` take an optional label and confirmation time, so a command can be copied with "Copy command".

## 0.12.3

### Patch Changes

- 8dcc7a6: `@repo/ui/tabs`: in the `line` variant the active trigger no longer draws a border box in the light theme. It shows only the underline, as it already did in the dark theme. `@repo/brand` hides the corner marks on a line tab when it is active or hovered. Keyboard focus still shows them.
  A segmented tab list with `data-marks="none"` also leaves the marks off.
- 8dcc7a6: `QuickRangeFilter`'s trigger is drawn as a facet trigger: 13px, secondary ink, and no leading clock. It used to be about 20px wider and darker than the facets beside it, which pushed a list toolbar's last action onto a second row at 1280.

## 0.12.2

### Patch Changes

- a9f72f2: `@repo/ui/table` uses the approved mockups' type and gutter: 13px body, 12px header, 12px cell padding. `formatRelative` uses the mockups' short ladder (`just now`, `8 min ago`, `3 h ago`, `yesterday`, then the date) for past times in place of date-fns' long forms (future times are unchanged). The new `formatRecentDate` prints `21 Dec` or `21 Dec, 13:58`, with the year only when it is not the current year.

  `Button size="sm"` is 13px, the mockups' `.btn.sm` (the default stays 14px). `MultiCombobox`'s field matches the outline `sm` facet triggers it sits beside. A table row's hover marks no longer reach past the row on x, which drew a horizontal scrollbar under one-row tables.

## 0.12.1

### Patch Changes

- aa6331a: The copy button and the shared UI words follow the failure rules: "Couldn't copy. Select the text and copy it yourself." in place of an em-dash fragment.

## 0.12.0

### Minor Changes

- 4195886: notify.problem takes an optional view, so a job you started that failed off-page can offer View job (used when there is no Retry or Check).

## 0.11.0

### Minor Changes

- 2ef411e: Dialog: framed `lg` (680 px) and `xl` (880 px) sizes, whose header and footer draw as bars around a new `DialogBody` that scrolls on its own.
- 687f18c: notify, the one way to tell a person an action's result (done, undoable, problem), the toast stack bottom-left with de-duplication and pause-on-hover, and the InlineStatus, Notice and SystemBanner primitives.

## 0.10.0

### Minor Changes

- 7856c0a: Add `CommandLine`: one shell command with a `$` prompt and a copy button. The prompt is never copied. The line truncates, or wraps with `wrap`.

### Patch Changes

- 854a223: OVHcloud is listed as a hidden cloud: its catalog entry, provider label and mark.

## 0.9.0

### Minor Changes

- 292e34a: Vendor marks are always drawn as their owners supply them: trademark terms (AWS §9 among them) forbid recolouring. `ProviderIcon` drops its `mono` prop and applies no filter, desaturation or opacity: cloud marks keep their colours, GitLab is no longer flattened to a silhouette, and Google's "G" is always Google's gradient file. `@repo/brand`'s `Prov` and the provider row on the public site no longer grey or fade the marks.

## 0.8.0

### Minor Changes

- 6c03415: Vendor marks are their owners' current ones (2026-12-21). AWS is the logo introduced at re:Invent 2026 (`static/aws/aws-logo.svg` for light surfaces, `aws-logo-dark.svg` for dark), replacing the `static/aws/favicon_*.png` tiles. DigitalOcean is its black/white mark (`static/digitalocean/digitalocean-mark{,-dark}.svg`, replacing `favicon_*.png`); Google Cloud's favicons are the gradient cloud (no 256 px file any more); Docker (`icons/dockerhub/docker-mark-{ether,zero}.svg`), Bitbucket (`icons/bitbucket/bitbucket-tile-{light,dark}.svg`) and Vault (`icons/vault/Vault-LogoMark_on{Light,Dark}.svg`) replace their PNGs; `icons/google/g-logo.png`, `icons/googlechat/chat_2026_192px.svg` and GitHub's Invertocat SVGs are new. Each file's source is in `brand-marks.json`, which is not published. `ProviderIcon` renders AWS, DigitalOcean and Bitbucket as a light/dark pair (`VECTOR_MARKS`), Google's colour "G" as Google's gradient file (`GOOGLE_G_FILE`), and GitHub from GitHub's own path (`GITHUB_MARK`), which `@repo/brand`'s footer now shares. `@repo/brand` drops `IntegrationLogo` and `IntegrationId` from `site-primitives`: nothing rendered them, and they requested files `@repo/assets` stopped shipping on 2026-09-30.

## 0.7.0

### Minor Changes

- 1f0079e: The primitives' own words can now be given in another language. A new `ui-words` entry exports `UiWordsProvider`, `useUiWords` and `ENGLISH_UI_WORDS`: an app mounts the provider once with its words, and `Dialog`/`Sheet` (the hidden "Close"), `BreadcrumbEllipsis`, `RegionError`, `CopyButton`, `CommandDialog`, `FacetFilter`, `FunnelFilter` and `FieldHelp` read their defaults from it. A prop a screen passes still wins, and with no provider every primitive says the English it said before. `ThemeToggle` also takes optional `labels` (`system` / `light` / `dark`) for its buttons' accessible names. `RegionError` is now a client component (it always needed a client `onRetry`).

## 0.6.3

### Patch Changes

- f012672: Smaller first-load JavaScript for pages that use these packages, with no change in behaviour. The consent schemas are built with `zod/mini`. `SUPPORT_STATUS_LABELS` is now also exported from `@repo/support/status`, which loads without drizzle; `@repo/support/validations` still re-exports it. `CountrySelect` loads its flag images the first time it mounts, and each flag's box keeps its size until they arrive.

## 0.6.2

### Patch Changes

- 79cc80d: Dependency update from Dependabot (#9344).

## 0.6.1

### Patch Changes

- 966267a: Dependency update from Dependabot (#9194).

## 0.6.0

### Minor Changes

- f73d55a: Date controls and form errors in the page's language. `@repo/ui/date-locale` adds `DateLocaleProvider` (`"en-GB" | "bg-BG"`): `Calendar` and `DateRangeFilter` render month and weekday names, the first day of the week and the range label in that language ("27 май, 23:00 – 26 юни, 09:30"); with no provider, or `en-GB`, they render as before. `formatRangeLabel` and `formatInZone` take an optional date-fns `locale`. `@repo/ui/form` adds `FormMessageTranslatorProvider` and `useFormMessageTranslator`, so an app can word a schema's validation message for the screen while the schema keeps its English.

## 0.5.0

### Minor Changes

- 3a445b5: Words for a screen in another language, with English defaults: `title` / `clearLabel` on `FilterEmpty`, `label` on `FilterBarReset` (and `reset.label` on `ListToolbar`), `restoredLabel` / `startOverLabel` on `WizardRestoredNotice`, `labels` on `QuickRangeFilter` and `DateRangeFilter`, and `locale` plus the search words on `CountrySelect`, whose country names then come from `Intl.DisplayNames` (new `countryOptions` / `localizedCountryName` in `countries`). `formatMoney` takes an optional last `locale` (`"en-GB"` by default, or `"bg-BG"`, which renders `18,00 €`). English output is unchanged.

## 0.4.6

### Patch Changes

- 2dc5fc7: Dependency update from Dependabot (#8928).

## 0.4.5

### Patch Changes

- 01c2e22: StatusBadge gains a `caution` tier — a ring with a dot in it — for something still working and about to stop, such as an expiring SCIM credential.

## 0.4.4

### Patch Changes

- 8f9930d: The status vocabulary maps `released` to the idle tier: an environment Alethia stopped managing, whose resources still run in your cloud.

## 0.4.3

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.

## 0.4.2

### Patch Changes

- 29ce36f: Dependency patch bumps: `@aws-sdk/client-sesv2` 3.1179.0 and `nodemailer` 10.6.1 in `@repo/email`, `jose` 6.2.18 in `@repo/platform`, and `tailwind-merge` 3.7.1 in `@repo/ui`. No API change.

## 0.4.1

### Patch Changes

- d66abe1: The toast `loading` icon and the multi-combobox fetching row draw the inline `[·]` mark (`MarkGlyph` from `./spinner`) instead of a spinning lucide `Loader2` (#7871). The toast mark is decorative beside the toast's own text; the combobox row is one `role="status"` reading "Loading options…".

## 0.4.0

### Minor Changes

- 9ff6629: `ErrorState` takes `codeVariant="bracketed"`, which sets `code` between the `[·]` mark's two brackets — `[ 404 ]` — in Space Grotesk 600 at a display rung (`text-display-sm` full page, `text-display-xs` in a panel). The code stays its own text node; the brackets are hidden from assistive technology. The default, `"mono"`, is the existing small mono line.
- d1ba621: `ListToolbarSkeleton` draws the row's `extra` controls: `extra` takes one named size per control (`"control"` for a `size="sm"` button, `"icon"` for `FunnelFilter`'s 40px square trigger), or a single size. `dateRange` now also takes a count, so a row with a quick range and a date range draws two placeholders. Existing props and defaults are unchanged.

## 0.3.0

### Minor Changes

- c714998: Filter usability pass (#7737). `FacetFilter`'s trigger names its selection (`Status: Failed, Running`, or `Status · 3` past two) with a raised box and a sibling × that clears that facet only; its popover is 240px with 32px rows and grows a search box past eight options (`searchable` overrides, `formatValue` labels a value). `FilterSearch` clears on Esc, exposes its input through `inputRef`, and draws a key hint plus `aria-keyshortcuts` when given a `shortcut`; `ListToolbar` passes both through `search` (the `/` key itself is answered by the console's shortcut registry, not by this package). `FilterBarReset` is tracked at 0.14em. New `FilterEmpty` (`@repo/ui/filter-bar`): "No <noun> match these filters." with Clear filters, built on `EmptyState`.

## 0.2.0

### Minor Changes

- c903fb6: Remove list counts: `PageToolbar`, `PageToolbarSkeleton` and `SectionHeading` no longer take a `count` prop, and `CountPill` is removed from `count-pill` (use `CountFigure` for a figure that is content).
- ee3d8cb: Add the `[·]` mark loader: `MarkLoader` from `@repo/brand/loader` (inline, region and page sizes, CSS-only motion in `tokens.css` with a reduced-motion rule), a `pending` prop on `Button`, and `Spinner` now draws the mark.
- 379329f: Add `ListToolbar` and `ListToolbarSkeleton` (`@repo/ui/list-toolbar`), and promote `ErrorState` (`@repo/ui/error-state`, now with a `mark` slot) and `RegionError` (`@repo/ui/region-error`) from the console.

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
