// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What every platform entitlements-ledger route shares: the operator-plane gate and the acting staff
// member, with the gifts routes' authority (../gifts/shared.ts): the call must carry
// `PLATFORM_PROVISION_SECRET`, which only the staff app holds (unset → 503, wrong → 401), an inspector
// is refused, and the acting staff member is the email in the forwarded Cloudflare Access token,
// verified here — never a value in the body. A body that names its own actor is refused.

export { fresh, giftStaffCaller as ledgerStaffCaller } from "../gifts/shared";
