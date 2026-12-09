// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The EN / BG switch stores the choice in the cookie the server reads (i18n/request.ts) and
// re-renders the route in place. tests/setup.ts renders it as nothing everywhere else, and runs the
// interface in English, so here "English" is the current language.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.unmock("@/components/i18n/language-switch");

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const setInterfaceLanguage = vi.hoisted(() => vi.fn(async () => ({ ok: true, data: { stored: true } })));
vi.mock("@/app/server/actions/language", () => ({ setInterfaceLanguage }));

import { LanguageSwitch } from "@/components/i18n/language-switch";

beforeEach(() => {
	refresh.mockReset();
	setInterfaceLanguage.mockClear();
	document.cookie = "alethia_locale=; path=/; max-age=0";
});

describe("LanguageSwitch", () => {
	it("offers English and Bulgarian, with English pressed", () => {
		render(<LanguageSwitch />);
		expect(screen.getByRole("group", { name: "Language" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "EN" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("button", { name: "BG" })).toHaveAttribute("aria-pressed", "false");
	});

	it("stores Bulgarian and re-renders the route", async () => {
		render(<LanguageSwitch />);
		await userEvent.click(screen.getByRole("button", { name: "BG" }));
		expect(document.cookie).toContain("alethia_locale=bg");
		await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
		// Signed in, the same choice is stored on the profile, so it follows the user to another browser.
		expect(setInterfaceLanguage).toHaveBeenCalledWith({ locale: "bg" });
	});

	it("still re-renders when the profile write fails", async () => {
		setInterfaceLanguage.mockRejectedValueOnce(new Error("offline"));
		render(<LanguageSwitch />);
		await userEvent.click(screen.getByRole("button", { name: "BG" }));
		await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
	});

	it("does nothing when the current language is picked again", async () => {
		render(<LanguageSwitch />);
		await userEvent.click(screen.getByRole("button", { name: "EN" }));
		expect(document.cookie).not.toContain("alethia_locale=");
		expect(refresh).not.toHaveBeenCalled();
		expect(setInterfaceLanguage).not.toHaveBeenCalled();
	});
});
