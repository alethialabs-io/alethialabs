// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Link, Section } from "@react-email/components";
import { emailAssetOrigin } from "./asset-origin";
import { EmailLockup } from "./lockup";
import { colors } from "./theme";

/** Shared email header — the website's `[ Alethia · LABS ]` lockup, centred, linking to the site. */
export function EmailHeader() {
	return (
		<Section
			className="a-border"
			style={{
				padding: "30px 40px 26px",
				borderBottom: `1px solid ${colors.border}`,
				textAlign: "center",
			}}
		>
			<Link
				href="https://alethialabs.io"
				className="a-text"
				style={{ textDecoration: "none", color: colors.textPrimary }}
			>
				<EmailLockup origin={emailAssetOrigin()} />
			</Link>
		</Section>
	);
}
