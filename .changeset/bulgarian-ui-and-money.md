---
"@repo/ui": minor
"@repo/format": minor
---

Words for a screen in another language, with English defaults: `title` / `clearLabel` on `FilterEmpty`, `label` on `FilterBarReset` (and `reset.label` on `ListToolbar`), `restoredLabel` / `startOverLabel` on `WizardRestoredNotice`, `labels` on `QuickRangeFilter` and `DateRangeFilter`, and `locale` plus the search words on `CountrySelect`, whose country names then come from `Intl.DisplayNames` (new `countryOptions` / `localizedCountryName` in `countries`). `formatMoney` takes an optional last `locale` (`"en-GB"` by default, or `"bg-BG"`, which renders `18,00 €`). English output is unchanged.
