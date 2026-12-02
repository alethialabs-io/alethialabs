// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	Body,
	Container,
	Head,
	Html,
	Preview,
	Section,
} from "@react-email/components";
import type { ReactNode } from "react";
import { EmailFooter, type EmailLanguage } from "./footer";
import { EmailHeader } from "./header";
import { colors, fonts } from "./theme";

interface EmailLayoutProps {
	/** Inbox preheader text. */
	preview: string;
	/** Per-email footer legal line. */
	legal: ReactNode;
	children: ReactNode;
	/**
	 * The language the email is written in: the document's `lang`, and the footer's link labels.
	 * Defaults to English; `bg` is for an email addressed to a Bulgarian consumer (#8542).
	 */
	lang?: EmailLanguage;
}

/** Shared shell: light canvas, 600px card, shared header + footer. */
export function EmailLayout({ preview, legal, children, lang = "en" }: EmailLayoutProps) {
	return (
		<Html lang={lang}>
			<Head>
				<meta name="color-scheme" content="light" />
				<meta name="supported-color-schemes" content="light" />
			</Head>
			<Preview>{preview}</Preview>
			<Body
				className="a-canvas"
				style={{
					margin: 0,
					backgroundColor: colors.canvas,
					fontFamily: fonts.sans,
				}}
			>
				<Container
					className="a-surface"
					style={{
						maxWidth: "600px",
						margin: "0 auto",
						backgroundColor: colors.surface,
					}}
				>
					<EmailHeader />
					<Section style={{ padding: "40px 40px 36px" }}>
						{children}
					</Section>
					<EmailFooter legal={legal} lang={lang} />
				</Container>
			</Body>
		</Html>
	);
}
