// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { describe, expect, it } from "vitest";
import { Form, FormField, FormItem, FormMessage, FormMessageTranslatorProvider } from "../src/form";

/** A one-field form whose field carries `message` as its error. */
function FieldWithError({ message }: { message: string }) {
	const form = useForm<{ name: string }>({ defaultValues: { name: "" } });
	useEffect(() => {
		form.setError("name", { type: "manual", message });
	}, [form, message]);
	return (
		<Form {...form}>
			<FormField
				control={form.control}
				name="name"
				render={() => (
					<FormItem>
						<FormMessage />
					</FormItem>
				)}
			/>
		</Form>
	);
}

describe("FormMessage translation", () => {
	it("shows the schema's message as written with no provider", async () => {
		render(<FieldWithError message="Enter a name." />);
		expect(await screen.findByText("Enter a name.")).toBeInTheDocument();
	});

	it("shows the provider's wording of the message", async () => {
		render(
			<FormMessageTranslatorProvider translate={(m) => (m === "Enter a name." ? "Въведете име." : m)}>
				<FieldWithError message="Enter a name." />
			</FormMessageTranslatorProvider>,
		);
		expect(await screen.findByText("Въведете име.")).toBeInTheDocument();
	});
});
