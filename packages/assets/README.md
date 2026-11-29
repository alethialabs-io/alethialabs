<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# @alethialabs/assets

Static assets shared by Alethia's apps: cloud provider icons and brand marks, under `static/`.

An app copies the directory into its own `public/` at build time:

```js
import { createRequire } from "node:module";
const dir = createRequire(import.meta.url).resolve("@alethialabs/assets/static");
```

The package has no code. Its files are served as-is.
