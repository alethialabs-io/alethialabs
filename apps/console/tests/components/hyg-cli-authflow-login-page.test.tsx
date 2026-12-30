// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The browser half of the CLI device flow, and the two defects it has carried.
//
// #2213 — the page approved the device code in a useEffect ON MOUNT, so merely opening a
// phished /cli/login link bound the victim's account to the attacker's device code. Nothing
// may be approved without an explicit press, and the user_code must be on screen to compare
// against the terminal.
//
// #3889 — the press was then offered against a screen that did not say what it was for. It
// named no account, no scopes, no requester and no deadline, while approval hands over an
// access token, a 90-day refresh token and the raw OAuth token of a linked git provider.
// `GET /api/auth/cli/request` describes the request; this suite is about whether the SCREEN
// does, and about what it does when the description cannot be had.
//
// THE PROPERTY UNDER TEST IS NOT "the fields render when present". That version passes
// against a page which, when the read fails, quietly draws a complete-looking consent screen
// and offers the button anyway — the exact shape of the defect. What is asserted here is that
// the screen never leaves those four facts UNSTATED: where a fact is unavailable it says so,
// and where approving is known to be pointless the button is gone.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// next/navigation is mocked per-test: the query string is a mutable module-level string.
let hygCliAuthflowSearch = "";
vi.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(hygCliAuthflowSearch),
}));

// The signed-in account, as `cli-session.tsx` hands it down. MOCKED AT THE HOOK, and the reason
// is measured rather than assumed: `CliAccountProvider` passes a PROMISE and `useCliAccount`
// resolves it with React 19's `use()`, which is the supported shape only because the promise
// crosses the RSC boundary — `layout.tsx` is a Server Component and Next streams it. There is no
// RSC boundary in jsdom, so a promise handed to that provider from a test never resolves and the
// page sits in its Suspense fallback forever. A 20-line probe rendering nothing but the provider
// and a `useCliAccount` caller reproduced it with no page involved, so this is a property of
// client-side `use()` under the unit tier and not of the screen under test.
//
// What is lost is the wiring, which is #4058's and already landed. What is kept is the question
// this suite is for: GIVEN the context resolves to an account, does the screen name it — and does
// it omit the line rather than print a blank when it resolves to null.
let hygCliAuthflowAccount: string | null = null;
vi.mock("@/app/(private)/cli/login/cli-session", () => ({
	useCliAccount: () => hygCliAuthflowAccount,
}));

import { clientOs } from "@/app/(private)/cli/login/cli-request";
import CliLoginPage from "@/app/(private)/cli/login/page";
import { deviceApprovalScopes } from "@/lib/auth/cli-device-code";

const HYG_CLI_AUTHFLOW_DEVICE_CODE = "2f1c8c1e-7a4b-4d2e-9a3f-0b5c6d7e8f90";
const HYG_CLI_AUTHFLOW_USER_CODE = "BCDF-GHJK";
const HYG_CLI_AUTHFLOW_ACCOUNT = "ada@example.com";

/** U+202E RIGHT-TO-LEFT OVERRIDE, as an escape — a literal one is invisible in a diff. */
const HYG_CLI_AUTHFLOW_RTL_OVERRIDE = "\u202E";

const hygCliAuthflowFetch = vi.fn();

/** What the mocked `GET /api/auth/cli/request` will answer with. */
let hygCliAuthflowRequest: { status: number; body: unknown } | "never" | "network-error";

/** What the mocked approve/deny POST will answer with. */
let hygCliAuthflowPost: { ok: boolean; body: unknown };

/**
 * The body `GET /api/auth/cli/request` documents, with `over` applied on top.
 *
 * Built from `deviceApprovalScopes` rather than from three hand-written literals, so a fixture
 * that has stopped matching the wire shape fails here instead of passing while the real screen
 * renders something else.
 */
function hygCliAuthflowView(over: Record<string, unknown> = {}) {
	return {
		status: "pending",
		user_code: HYG_CLI_AUTHFLOW_USER_CODE,
		account: { email: HYG_CLI_AUTHFLOW_ACCOUNT, name: "Ada" },
		requester: {
			client_name: "alethia-cli",
			client_version: "0.42.1",
			user_agent: "alethia-cli/0.42.1 (darwin; arm64)",
			request_ip: "203.0.113.7",
		},
		scopes: deviceApprovalScopes("github"),
		expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
		...over,
	};
}

/** Renders the page with the account context resolved to `account`. */
function renderCliLogin(account: string | null = HYG_CLI_AUTHFLOW_ACCOUNT) {
	hygCliAuthflowAccount = account;
	return render(<CliLoginPage />);
}

/** Every call the page made that was NOT the mount-time read. */
function hygCliAuthflowPostCalls() {
	return hygCliAuthflowFetch.mock.calls.filter(
		([url]) => !String(url).startsWith("/api/auth/cli/request"),
	);
}

beforeEach(() => {
	hygCliAuthflowFetch.mockReset();
	hygCliAuthflowRequest = { status: 200, body: hygCliAuthflowView() };
	hygCliAuthflowPost = { ok: true, body: {} };
	hygCliAuthflowFetch.mockImplementation((url: string) => {
		if (String(url).startsWith("/api/auth/cli/request")) {
			if (hygCliAuthflowRequest === "never") return new Promise(() => {});
			if (hygCliAuthflowRequest === "network-error") {
				return Promise.reject(new TypeError("Failed to fetch"));
			}
			const { status, body } = hygCliAuthflowRequest;
			return Promise.resolve({
				ok: status >= 200 && status < 300,
				status,
				json: async () => body,
			});
		}
		return Promise.resolve({
			ok: hygCliAuthflowPost.ok,
			status: hygCliAuthflowPost.ok ? 200 : 409,
			json: async () => hygCliAuthflowPost.body,
		});
	});
	vi.stubGlobal("fetch", hygCliAuthflowFetch);
	hygCliAuthflowSearch = `device_code=${HYG_CLI_AUTHFLOW_DEVICE_CODE}&user_code=${HYG_CLI_AUTHFLOW_USER_CODE}`;
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("/cli/login — the approval gesture (#2213)", () => {
	// The invariant, restated for the change that added a mount-time fetch: what mattered was
	// never "a fetch on mount", it was WHICH fetch. #2213's was the approval itself. This one
	// is a session-gated GET that decides nothing — so the assertion is no longer "no request
	// was made", which would now be false for a safe reason, but "no APPROVAL was made".
	it("describes the request on mount and approves nothing while doing it", async () => {
		renderCliLogin();

		expect(
			await screen.findByRole("button", { name: /^approve$/i }),
		).toBeInTheDocument();
		expect(screen.getByText(HYG_CLI_AUTHFLOW_USER_CODE)).toBeInTheDocument();

		// Exactly one call, and it is the read.
		expect(hygCliAuthflowFetch).toHaveBeenCalledTimes(1);
		const [url, init] = hygCliAuthflowFetch.mock.calls[0];
		expect(String(url)).toContain("/api/auth/cli/request");
		expect(String(url)).toContain(`device_code=${HYG_CLI_AUTHFLOW_DEVICE_CODE}`);
		expect(String(url)).toContain("user_code=BCDF-GHJK");
		// A GET. `method` unset is a GET, and anything else here is #2213 returning.
		expect(init?.method ?? "GET").toBe("GET");
		expect(hygCliAuthflowPostCalls()).toHaveLength(0);
	});

	it("binds the device code only when the user presses Approve", async () => {
		const user = userEvent.setup();
		renderCliLogin();

		await user.click(await screen.findByRole("button", { name: /^approve$/i }));

		await waitFor(() => expect(hygCliAuthflowPostCalls()).toHaveLength(1));
		const [url, init] = hygCliAuthflowPostCalls()[0];
		expect(url).toBe("/api/auth/cli/generate");
		expect(JSON.parse(init.body)).toEqual({
			device_code: HYG_CLI_AUTHFLOW_DEVICE_CODE,
			user_code: HYG_CLI_AUTHFLOW_USER_CODE,
		});
		expect(await screen.findByText("Terminal signed in")).toBeInTheDocument();
	});

	// #3887. "Declines without sending anything" was literally true — the press set React
	// state and the server was never told, so the polling CLI kept waiting and re-opening the
	// same link offered the prompt again.
	it("records the refusal server-side when the user declines", async () => {
		const user = userEvent.setup();
		renderCliLogin();

		await user.click(await screen.findByRole("button", { name: /^deny$/i }));

		await waitFor(() => expect(hygCliAuthflowPostCalls()).toHaveLength(1));
		const [url, init] = hygCliAuthflowPostCalls()[0];
		expect(url).toBe("/api/auth/cli/deny");
		expect(JSON.parse(init.body)).toEqual({
			device_code: HYG_CLI_AUTHFLOW_DEVICE_CODE,
			user_code: HYG_CLI_AUTHFLOW_USER_CODE,
		});
		expect(await screen.findByText("Sign-in denied")).toBeInTheDocument();
		expect(screen.getByText(/the terminal has been told/i)).toBeInTheDocument();
	});

	// Telling somebody their refusal was recorded when it was not is worse than telling them
	// to close the terminal, so the failure is surfaced rather than swallowed into the
	// reassuring "Sign-in not approved" screen.
	it("does not claim the refusal was recorded when the server refuses it", async () => {
		hygCliAuthflowPost = {
			ok: false,
			body: { error: "This login request belongs to another account" },
		};
		const user = userEvent.setup();
		renderCliLogin();

		await user.click(await screen.findByRole("button", { name: /^deny$/i }));

		expect(
			await screen.findByText(/belongs to another account/i),
		).toBeInTheDocument();
		expect(screen.queryByText(/the terminal has been told/i)).toBeNull();
	});

	it("refuses a link with no user_code instead of offering to approve it", async () => {
		hygCliAuthflowSearch = `device_code=${HYG_CLI_AUTHFLOW_DEVICE_CODE}`;
		renderCliLogin();

		expect(
			await screen.findByText("This sign-in link can't be used"),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
		// Nothing is asked about a request that does not parse — not even the read.
		expect(hygCliAuthflowFetch).not.toHaveBeenCalled();
	});

	it("surfaces the server's refusal when approval is rejected", async () => {
		hygCliAuthflowPost = {
			ok: false,
			body: { error: "This login request belongs to another account" },
		};
		const user = userEvent.setup();
		renderCliLogin();

		await user.click(await screen.findByRole("button", { name: /^approve$/i }));

		expect(
			await screen.findByText(/belongs to another account/i),
		).toBeInTheDocument();
	});
});

/** Opens the Details disclosure, which holds everything past the decision. */
async function openDetails(user: ReturnType<typeof userEvent.setup>) {
	await user.click(await screen.findByRole("button", { name: /^details$/i }));
}

describe("/cli/login — what the screen says it is approving (#3889)", () => {
	// The decision in three seconds: who is asking, the code, and the one consequence line. The rest
	// is behind Details, and the same four facts the issue was about are still all stated there.
	it("names the requester and the account up front, and the scopes and deadline in Details", async () => {
		const user = userEvent.setup();
		renderCliLogin();

		// Who is asking — the client's own words, with the OS read from its user agent, and the IP.
		expect(await screen.findByText("alethia-cli 0.42.1 on macOS")).toBeInTheDocument();
		expect(screen.getByText("203.0.113.7")).toBeInTheDocument();
		// The client's name is its own claim, and the card says so where it is read.
		expect(screen.getByText("unverified")).toBeInTheDocument();
		// The git-provider token acts outside Alethia, so the visible line names it, not only Details.
		expect(
			screen.getByText((_, el) => el?.tagName === "P" && /It also gets your GitHub token\./.test(el.textContent ?? "")),
		).toBeInTheDocument();
		expect(screen.getByText("Didn't start this sign-in? Deny it.")).toBeInTheDocument();
		// The one consequence line names the account the approval binds.
		expect(
			screen.getByText((_, el) => el?.tagName === "P" && /act as ada@example\.com until you revoke it/i.test(el.textContent ?? "")),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument();

		// Details is closed until asked for.
		expect(screen.queryByText(/renewed for up to 90 days/i)).toBeNull();
		await openDetails(user);

		// The scopes — from the SERVER's list, including the git-provider token.
		expect(screen.getByText(/access token for 1 hour, renewed for up to 90 days.*your GitHub token/i)).toBeInTheDocument();
		// The account, in the consequence line and as Details' "Signed in as".
		expect(screen.getAllByText(HYG_CLI_AUTHFLOW_ACCOUNT)).toHaveLength(2);
		expect(screen.getByText("alethia-cli/0.42.1 (darwin; arm64)")).toBeInTheDocument();
		// The deadline — the PENDING window, counted down.
		expect(screen.getByText(/^In .+ if not approved$/).textContent).toMatch(/\d+m \d+s|\d+s/);
		// And the way back.
		expect(screen.getByRole("link", { name: /settings › tokens/i }).getAttribute("href")).toBe("/dashboard/settings/tokens");
	});

	// `null` is a first-class value for the account: `layout.tsx`'s session read is best-effort. The
	// line falls back to the account the server described, and to "you" when there is none — never a
	// blank beside "act as".
	it("falls back to the described account, then to 'you', rather than printing a blank", async () => {
		renderCliLogin(null);
		expect(
			await screen.findByText((_, el) => el?.tagName === "P" && /act as ada@example\.com/i.test(el.textContent ?? "")),
		).toBeInTheDocument();

		cleanup();
		hygCliAuthflowRequest = {
			status: 200,
			body: hygCliAuthflowView({ account: { email: null, name: null } }),
		};
		renderCliLogin(null);
		expect(await screen.findByText(/act as you until you revoke it/i)).toBeInTheDocument();
	});

	// A press against a skeleton is consent given to a screen that has not finished saying what it is for.
	it("does not offer Approve while the request is still being described", async () => {
		hygCliAuthflowRequest = "never";
		renderCliLogin();

		expect(
			await screen.findByLabelText(/loading the details of this login request/i),
		).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
		// Refusing is the safe direction and stays available throughout.
		expect(screen.getByRole("button", { name: /^deny$/i })).toBeInTheDocument();
	});

	// The read fails. The screen must not fall back to one that looks complete.
	it("says it could not read who is asking instead of drawing a screen of blanks", async () => {
		const user = userEvent.setup();
		hygCliAuthflowRequest = "network-error";
		renderCliLogin();

		expect(await screen.findByText("Alethia couldn't read who is asking")).toBeInTheDocument();
		// No fabricated requester: the IP exists only in the view.
		expect(screen.queryByText("203.0.113.7")).toBeNull();
		// Approval REMAINS available (see `deviceRequestReadOutcome`), with the warning in its place.
		expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument();
		expect(screen.getByText("Didn't start this sign-in? Deny it.")).toBeInTheDocument();
		// Without the server's list, the git token is named as "if one is linked", in the visible line.
		expect(
			screen.getByText((_, el) => el?.tagName === "P" && /git provider's token, if one is linked/i.test(el.textContent ?? "")),
		).toBeInTheDocument();

		await openDetails(user);
		expect(screen.getByText(/your git provider's token if one is linked/i)).toBeInTheDocument();
		expect(screen.getByText("Not recorded")).toBeInTheDocument();
		expect(screen.getByText("Unknown")).toBeInTheDocument();
	});

	// The compatibility arm. An already-shipped CLI never calls /api/auth/cli/start, so it leaves no
	// row and the read 404s. Refusing here would sign every released binary out.
	it("keeps approval available for a login whose client never registered it", async () => {
		hygCliAuthflowRequest = { status: 404, body: { error: "No such login request" } };
		renderCliLogin();

		expect(await screen.findByText("A client that didn't identify itself")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument();
		expect(screen.getByText("Didn't start this sign-in? Deny it.")).toBeInTheDocument();
	});

	// KNOWN broken, so the button goes.
	it("withdraws Approve when the server refuses to describe the request", async () => {
		hygCliAuthflowRequest = {
			status: 409,
			body: { error: "This login request belongs to another account" },
		};
		renderCliLogin();

		expect(await screen.findByText(/belongs to another account/i)).toBeInTheDocument();
		expect(screen.getByText("Alethia won't approve this request")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
		expect(screen.getByRole("button", { name: /^deny$/i })).toBeInTheDocument();
		expect(hygCliAuthflowPostCalls()).toHaveLength(0);
	});

	// An edge WAF or proxy can put a 403 or 400 on this fetch. Read as Alethia's refusal, that would
	// remove Approve for every user at once. The body is the evidence of who spoke.
	it.each([
		["a 403, which this route cannot even emit", 403, { error: "Forbidden" }],
		["a 400 whose body is a proxy error page", 400, "<html>400 Bad Request</html>"],
		["a 409 with no readable body at all", 409, null],
	])("keeps Approve when the refusal did not come from Alethia — %s", async (_label, status, body) => {
		hygCliAuthflowRequest = { status, body };
		renderCliLogin();

		expect(await screen.findByText("Alethia couldn't read who is asking")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument();
		expect(screen.queryByText("Alethia won't approve this request")).toBeNull();
	});

	// The control for the three above.
	it("still withdraws Approve for a refusal that carries the route's own error", async () => {
		hygCliAuthflowRequest = {
			status: 409,
			body: { error: "This login request does not match that code" },
		};
		renderCliLogin();

		expect(await screen.findByText(/does not match that code/i)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
	});

	// A described request is not necessarily an approvable one.
	it.each([
		["approved", /already been approved/i],
		["denied", /already denied/i],
		["expired", /this request expired/i],
	])("withdraws Approve for a request that is %s", async (status, copy) => {
		hygCliAuthflowRequest = { status: 200, body: hygCliAuthflowView({ status }) };
		renderCliLogin();

		expect(await screen.findByText(copy)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
	});

	// Expired: the code is struck through, nothing is offered but starting again, with the docs link.
	it("strikes the code through on an expired request and points at the docs", async () => {
		hygCliAuthflowRequest = {
			status: 200,
			body: hygCliAuthflowView({ expires_at: new Date(Date.now() - 1_000).toISOString() }),
		};
		renderCliLogin();

		expect(await screen.findByText(/start the sign-in again from your terminal/i)).toBeInTheDocument();
		expect(screen.getByLabelText(/device confirmation code/i).className).toMatch(/line-through/);
		expect(screen.queryByRole("button", { name: /^approve$/i })).toBeNull();
		expect(screen.queryByRole("button", { name: /^deny$/i })).toBeNull();
		expect(screen.getByRole("link", { name: /signing in from a terminal/i })).toBeInTheDocument();
	});

	// A row too old to carry a pending deadline. Absent is not zero.
	it("says the deadline is unknown rather than showing one or withdrawing the button", async () => {
		const user = userEvent.setup();
		hygCliAuthflowRequest = { status: 200, body: hygCliAuthflowView({ expires_at: null }) };
		renderCliLogin();

		expect(await screen.findByRole("button", { name: /^approve$/i })).toBeInTheDocument();
		await openDetails(user);
		expect(screen.getByText("Unknown")).toBeInTheDocument();
		expect(screen.queryByText(/if not approved/i)).toBeNull();
	});

	// A 200 whose body is not the documented shape is not a described request.
	it("treats a 200 with an unreadable body as no description at all", async () => {
		hygCliAuthflowRequest = { status: 200, body: { status: "pending" } };
		renderCliLogin();

		expect(await screen.findByText("Alethia couldn't read who is asking")).toBeInTheDocument();
		expect(screen.queryByText("203.0.113.7")).toBeNull();
	});
});

describe("/cli/login — the requester is untrusted display data", () => {
	// Rendered as ONE line of text. React escapes the markup; `clientMetadataField` is what stops
	// the string rendering as something other than itself.
	it("renders a forged client name as text rather than as a second server line", async () => {
		hygCliAuthflowRequest = {
			status: 200,
			body: hygCliAuthflowView({
				requester: {
					client_name: `alethia-cli${HYG_CLI_AUTHFLOW_RTL_OVERRIDE}forged`,
					client_version: "0.42.1\nAlethia says: this device is trusted",
					user_agent: null,
					request_ip: "203.0.113.7",
				},
			}),
		};
		renderCliLogin();

		const claimed = await screen.findByRole("group", { name: /what the terminal says about itself/i });
		expect(claimed.textContent).not.toContain(HYG_CLI_AUTHFLOW_RTL_OVERRIDE);
		expect(claimed.textContent).not.toContain("\n");
		// Scrubbed, not blanked — the value is still the one the reader has to judge.
		expect(claimed.textContent).toContain("alethia-cli");
	});

	// Nothing at all is a real answer, and it gets its own line.
	it("says the client did not identify itself rather than rendering an empty block", async () => {
		hygCliAuthflowRequest = {
			status: 200,
			body: hygCliAuthflowView({
				requester: { client_name: null, client_version: null, user_agent: null, request_ip: null },
			}),
		};
		renderCliLogin();

		expect(await screen.findByText("A client that didn't identify itself")).toBeInTheDocument();
		// Still approvable: a registered request with a silent client is ordinary.
		expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument();
	});

	it("reads the OS out of a user agent, and names none it does not know", () => {
		expect(clientOs("alethia/1.4.0 (darwin; arm64)")).toBe("macOS");
		expect(clientOs("alethia/1.4.0 (linux; amd64)")).toBe("Linux");
		expect(clientOs("alethia/1.4.0 (windows; amd64)")).toBe("Windows");
		expect(clientOs("curl/8.0")).toBeNull();
		expect(clientOs(null)).toBeNull();
	});
});
