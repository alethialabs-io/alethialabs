---
"@repo/brand": minor
"@repo/ui": patch
---

The console is set in IBM Plex. `@repo/brand/console-fonts` loads IBM Plex Sans (variable, 100–700) and IBM Plex Mono (400/500/600), IBM's own unmodified files under SIL OFL 1.1 (Reserved Font Name "Plex"), and the console's stylesheet points `--font-sans`, `--font-display`, `--font-grotesk` and `--font-mono` at them. `@repo/brand/fonts` (Geist, Geist Mono, Space Grotesk) is unchanged and still serves the docs.

`tokens.css` gains `--font-wordmark` and `--font-wordmark-tag`, which the lockup now reads so the logo keeps Space Grotesk and Geist Mono in every app, and `--tracking-title` (-0.025em, Tailwind's tracking-tight) for in-UI titles. Its rules that named `--font-geist-sans` or `--font-geist-mono` directly now read `--font-display` and `--font-mono`, which resolve to the same faces outside the console.

`@repo/ui`: `SectionHeading`, `Alert`, `Empty` and `ErrorState` titles use `tracking-title` instead of `tracking-tight` or a literal; the value is the same wherever an app does not retune it.
