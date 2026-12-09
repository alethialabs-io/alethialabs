# @repo/format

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
