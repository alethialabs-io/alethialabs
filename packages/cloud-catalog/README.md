<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# @alethialabs/cloud-catalog

The clouds Alethia offers, as typed data: each cloud's slug and availability, and helpers such as `isCloudSlug` and `cloudListLabel`.

```ts
import { isCloudSlug, cloudListLabel } from "@alethialabs/cloud-catalog";
```

The data is generated from the product's cloud registry, so the console, the CLI docs and the pricing page name the same clouds.
