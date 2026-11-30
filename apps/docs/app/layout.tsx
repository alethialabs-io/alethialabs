// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { RootProvider } from 'fumadocs-ui/provider/next';
import './global.css';
import { brandFontVariables } from '@repo/brand/fonts';

// The docs ran on Inter while every other surface ran Geist + Space Grotesk, which
// made /docs read as a different product the moment you clicked through from the
// footer. Same three faces, same variable names as every other app: @repo/brand/fonts.

// Light by default, like the console, the site and the blog (maintainer ruling 2026-11-30).
// fumadocs keeps its theme switch, so a reader can still pick dark or follow the OS.

/** The docs' root layout: brand fonts and the fumadocs provider, light by default. */
export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="en"
      className={brandFontVariables}
      suppressHydrationWarning
    >
      <body className="flex flex-col min-h-screen font-sans antialiased">
        <RootProvider theme={{ defaultTheme: 'light' }}>{children}</RootProvider>
      </body>
    </html>
  );
}
