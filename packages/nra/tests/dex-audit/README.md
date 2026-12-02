# dex_audit.xsd: the NRA's official schema (converted to UTF-8)

`dex_audit.xsd` is the XML schema of the Наредба Н-18 **Приложение № 38** standardised audit file
(the monthly file of an e-shop under чл. 3, ал. 17; чл. 52т, ал. 2–3). `src/audit.ts` builds that file,
and `tests/audit.test.ts` validates every built file against this schema.

## Where it came from

- **Official, from nra.bg**, downloaded by hand in a browser on 2026-12-01: Услуги → "Подаване на
  стандартизиран одиторски файл" → "XSD схема и примерен XML файл", link "XSD схема за услугата
  „Подаване на стандартизиран одиторски файл от лицето по чл. 3, ал. 17 от Наредба №Н-18/13.12.2006 г.“
  и примерен XML" (dated 06.06.2022 on the page), file `XSD_XML.zip`
  (SHA-256 `3a71af949a1f6407ee45d2447fad15799ce3f278743c9bee40988b23b7342dda`).
- The zip holds `XSD_XML/dec_audit.xsd` (Windows-1251; SHA-256
  `bf3298cf489f63ad6067ff84b702a244d50439df2c80c2bb97e6ee4e2005a295`) and a sample `vik_simple.xml`.
- **This file is that schema converted to UTF-8** (`iconv -f WINDOWS-1251 -t UTF-8`, and the XML
  declaration's `encoding` changed to match). Nothing else was changed. The NRA's sample validates
  against it, and so does `tests/golden/audit/2027-01.xml` (checked with `xmllint --schema`).

## What changed from the earlier third-party copy

The repository first carried a copy from `GeorgiStavrev/growthspace.bg` (SHA-256 `f516e635…`), used
before nra.bg could be read. Compared structurally (documentation text removed), the official schema
differs in exactly two places: `r_ord` and `r_total` are **optional** (`minOccurs="0"`) in the official
file and were required in the copy. The builder always writes both, so its output is valid under
either. Several `xs:documentation` texts also differ in wording; they carry no constraint.

What the schema says, and what the builder does about it:

- Element names are lower-case; Приложение № 38's table writes them upper-case. The builder writes
  lower-case, as the schema requires.
- `doc_n` is required (no `minOccurs="0"`), although Приложение № 38 marks it optional. The builder
  always writes it.
- `<order>` must hold at least one `<orderenum>`. A month with no orders cannot produce a valid file:
  the builder returns `status: "no_file"` with the reason, never an invalid XML.
- The annotations still say "в лв.". The numeric types carry no currency, and since 01.01.2026 the
  amounts are in euro by law.
- `paym` enumerates 1–6 while its annotation describes 1–5.
