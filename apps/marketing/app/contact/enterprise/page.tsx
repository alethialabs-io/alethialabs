// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { permanentRedirect } from "next/navigation";

/**
 * The old "Enterprise trial" address, kept working for every link already out there. Enterprise
 * requests, trials included, go through the one contact-sales form now (#8257).
 */
export default function ContactEnterpriseRoute(): never {
	permanentRedirect("/contact/sales");
}
