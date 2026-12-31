// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The hosted service's security.txt (RFC 9116), byte for byte the registered file
 * `packages/legal/static/.well-known/security.txt`. It is held as text so the standalone build needs
 * no file at run time; tests/lib/ai/agent-discovery/security-txt.test.ts fails when the two differ.
 * To renew `Expires`, change both.
 */
export const SECURITY_TXT = `# Alethia Labs security contact (RFC 9116).
# Report a vulnerability in Alethia, alethialabs.io or the hosted console to the address below.
# We acknowledge a report within five business days.

Contact: mailto:security@alethialabs.io
Expires: 2027-06-01T00:00:00.000Z
Preferred-Languages: en, bg
Policy: https://alethialabs.io/security
Canonical: https://alethialabs.io/.well-known/security.txt
`;
