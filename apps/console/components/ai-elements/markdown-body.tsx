// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { streamdownPlugins } from "./streamdown-plugins";

/**
 * Streamdown with the chat's plugins: the one module that brings the markdown stack (streamdown,
 * remark/rehype, KaTeX) into a page. `MessageResponse` and `ReasoningContent` load it through
 * `./lazy-markdown`, so it is not part of any route's first-load JS (#9475).
 */
export function MarkdownBody(props: ComponentProps<typeof Streamdown>) {
	return <Streamdown plugins={streamdownPlugins} {...props} />;
}
