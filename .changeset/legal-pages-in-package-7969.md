---
"@repo/legal": minor
---

The five sealed legal pages (Terms, Privacy, Cookies, Imprint, Consumer rights) ship in the package as `@alethialabs/legal/pages/<id>`, byte-identical to the sources their `contentHash` seals, so a site renders the sealed text instead of a copy. A rendering app supplies the frame by resolving `@/components/legal/legal-shell` to its own `LegalShell`. Adds peer dependencies on `next` and `react` and a dependency on `@alethialabs/privacy` (#7969).
