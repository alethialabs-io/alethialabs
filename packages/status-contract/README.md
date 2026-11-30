<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# @alethialabs/status-contract

The contract between Alethia's `/api/health` route and the status page that polls it, as pure TypeScript:

- **What is measured:** `ENDPOINTS` (the hosts, fetched once per cycle) and `COMPONENTS` (the rows, each judged against one endpoint's answer).
- **How an answer is judged:** `assertConsole`, `assertDatabase`, `assertAuthorization`, `assertInstaller` and `statusOnly` turn an `EndpointResult` into a `Verdict`; `readConsoleHealth` parses the health body; `rollUp` turns the rows into the banner's `OverallState`.
- **What is served:** the `Summary` payload of `/api/summary.json`, its `SUMMARY_VERSION`, and `FORCED_REFRESH_MS`, the longest the snapshot goes without being rewritten.

```ts
import { assertDatabase, FORCED_REFRESH_MS, type Summary } from "@alethialabs/status-contract";
```

The console's tests run the real `/api/health` route through these assertions, so the route and the page cannot drift apart. Nothing here does I/O or uses Cloudflare or Node APIs.

Published from this repository's release workflow by npm trusted publishing (OIDC), with provenance.
