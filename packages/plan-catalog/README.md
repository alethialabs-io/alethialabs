<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# @alethialabs/plan-catalog

Alethia's plans and their display data: names, prices by currency and feature groups. The console's billing pages and the pricing page both read it, so the two cannot disagree.

```ts
import { type PlanId, SUPPORTED_CURRENCIES } from "@alethialabs/plan-catalog";
```

This package describes the plans. Which plan grants which capability is decided elsewhere.
