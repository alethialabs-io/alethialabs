---
"@repo/ui": minor
---

Date controls and form errors in the page's language. `@repo/ui/date-locale` adds `DateLocaleProvider` (`"en-GB" | "bg-BG"`): `Calendar` and `DateRangeFilter` render month and weekday names, the first day of the week and the range label in that language ("27 май, 23:00 – 26 юни, 09:30"); with no provider, or `en-GB`, they render as before. `formatRangeLabel` and `formatInZone` take an optional date-fns `locale`. `@repo/ui/form` adds `FormMessageTranslatorProvider` and `useFormMessageTranslator`, so an app can word a schema's validation message for the screen while the schema keeps its English.
