# dex_audit.xsd: a third-party copy, not the NRA's file

`dex_audit.xsd` is the XML schema of the Наредба Н-18 **Приложение № 38** standardised audit file
(the monthly file of an e-shop under чл. 3, ал. 17; чл. 52т, ал. 2–3). `src/audit.ts` builds that file,
and `tests/audit.test.ts` validates every built file against this schema.

## Where this copy came from

- **Not from nra.bg.** The NRA publishes the schema under Програмни продукти → Спецификация за
  подаване на данни → Електронни магазини ("XSD схема и примерен XML файл"). On 2026-12-01 nra.bg
  refused automated download (WAF "Request Rejected"), so the official file was **not** read.
- **Fetched from** the public GitHub repository `GeorgiStavrev/growthspace.bg`, branch `main`, path
  `public_html/wp-content/plugins/bulgarisation-for-woocommerce/app/Export/Nra/dex_audit.xsd` (blob
  `00ebb8477dfdedfaab98bf81070be46f79692332`), on 2026-12-01, with `gh api`. That repository vendors
  the GPL-3.0 WordPress plugin "Bulgarisation for WooCommerce", which ships the schema as the NRA
  publishes it. Only the schema was taken; no plugin code is in this repository.
- **Unchanged.** The file is byte-for-byte as fetched (UTF-8, CR LF line ends). SHA-256:
  `f516e6353a2b4e6b1db0f07a44821af6aa881a7c79c6046f5fb4a866e1ec8ff4`.

## Before go-live: check it against the official copy BY HAND

A person must download the official `dex_audit.xsd` from nra.bg in a browser and compare it with this
file (`shasum -a 256`, or a diff). If they differ, replace this file with the official one in a PR,
note the date and the page it came from here, and fix whatever the tests then report. Until that is
done, a green XSD test proves the file matches **this copy**, not the NRA's schema.

What this copy is known to say, and what the builder does about it:

- Element names are lower-case; Приложение № 38's table writes them upper-case. The builder writes
  lower-case, as the schema requires.
- `doc_n` is required (no `minOccurs="0"`), although Приложение № 38 marks it optional. The builder
  always writes it.
- `<order>` must hold at least one `<orderenum>`. A month with no orders cannot produce a valid file:
  the builder returns `status: "no_file"` with the reason, never an invalid XML.
- The annotations still say "в лв.". The numeric types carry no currency, and since 01.01.2026 the
  amounts are in euro by law.
- `paym` enumerates 1–6 while its annotation describes 1–5.
