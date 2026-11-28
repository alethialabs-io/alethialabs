---
"@repo/platform": minor
---

Adds `@repo/platform/contract` with `enterpriseContractRow()`. It builds an enterprise contract record, and both the admin app's Enterprise flows and the console's contract activation use it, so the two write the same shape (#8081).
