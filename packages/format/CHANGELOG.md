# @repo/format

## 0.5.1

### Patch Changes

- 64a52f0: `formatDate`'s time-zone note no longer says client components are safe without a zone: they are server-rendered too, so pass a stable zone until hydration.

## 0.5.0

### Minor Changes

- 5954864: `formatDate` gains the `clock` style, `15:04`: a same-day time in a list, where a second is noise. Go's `packages/core/format` gets the same style, and the conformance table holds both to it.

## 0.4.0

### Minor Changes

- 00dabd9: `formatMinutes`, `formatQuota`, `formatDuration` and `formatRelative` take an optional `locale` (`DateLocale`, default `en-GB`). In `bg-BG` the units are Bulgarian (`2 ч 15 мин`, `3 мин 20 сек`, `5 д 3 ч`, `<1 мин / 200 мин`) and a relative time reads `преди 3 минути`. With no locale the output is byte-identical to before.

## 0.3.0

### Minor Changes

- 3a445b5: Words for a screen in another language, with English defaults: `title` / `clearLabel` on `FilterEmpty`, `label` on `FilterBarReset` (and `reset.label` on `ListToolbar`), `restoredLabel` / `startOverLabel` on `WizardRestoredNotice`, `labels` on `QuickRangeFilter` and `DateRangeFilter`, and `locale` plus the search words on `CountrySelect`, whose country names then come from `Intl.DisplayNames` (new `countryOptions` / `localizedCountryName` in `countries`). `formatMoney` takes an optional last `locale` (`"en-GB"` by default, or `"bg-BG"`, which renders `18,00 €`). English output is unchanged.

## 0.2.0

### Minor Changes

- 507edab: `formatDate` takes an optional `locale` (`en-GB`, the default, or `bg-BG`), and the email layout and footer take a `lang` (`en` or `bg`) for a Bulgarian email.

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
