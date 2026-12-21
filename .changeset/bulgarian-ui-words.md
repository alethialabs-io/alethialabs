---
"@repo/ui": minor
---

The primitives' own words can now be given in another language. A new `ui-words` entry exports `UiWordsProvider`, `useUiWords` and `ENGLISH_UI_WORDS`: an app mounts the provider once with its words, and `Dialog`/`Sheet` (the hidden "Close"), `BreadcrumbEllipsis`, `RegionError`, `CopyButton`, `CommandDialog`, `FacetFilter`, `FunnelFilter` and `FieldHelp` read their defaults from it. A prop a screen passes still wins, and with no provider every primitive says the English it said before. `ThemeToggle` also takes optional `labels` (`system` / `light` / `dark`) for its buttons' accessible names. `RegionError` is now a client component (it always needed a client `onRetry`).
