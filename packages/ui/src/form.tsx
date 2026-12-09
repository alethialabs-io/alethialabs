"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as React from "react";
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import {
  Controller,
  FormProvider,
  useFormContext,
  useFormState,
  type ControllerProps,
  type FieldPath,
  type FieldValues,
} from "react-hook-form";

import { cn } from "./utils";
import { Label } from "./label";

const Form = FormProvider;

type FormFieldContextValue<
  TFieldValues extends FieldValues = FieldValues,
  TName extends FieldPath<TFieldValues> = FieldPath<TFieldValues>,
> = {
  name: TName;
};

const FormFieldContext = React.createContext<FormFieldContextValue>(
  {} as FormFieldContextValue,
);

const FormField = <
  TFieldValues extends FieldValues = FieldValues,
  TName extends FieldPath<TFieldValues> = FieldPath<TFieldValues>,
>({
  ...props
}: ControllerProps<TFieldValues, TName>) => {
  return (
    <FormFieldContext.Provider value={{ name: props.name }}>
      <Controller {...props} />
    </FormFieldContext.Provider>
  );
};

const useFormField = () => {
  const fieldContext = React.useContext(FormFieldContext);
  const itemContext = React.useContext(FormItemContext);
  const { getFieldState } = useFormContext();
  const formState = useFormState({ name: fieldContext.name });
  const fieldState = getFieldState(fieldContext.name, formState);

  if (!fieldContext) {
    throw new Error("useFormField should be used within <FormField>");
  }

  const { id } = itemContext;

  return {
    id,
    name: fieldContext.name,
    formItemId: `${id}-form-item`,
    formDescriptionId: `${id}-form-item-description`,
    formMessageId: `${id}-form-item-message`,
    ...fieldState,
  };
};

type FormItemContextValue = {
  id: string;
};

const FormItemContext = React.createContext<FormItemContextValue>(
  {} as FormItemContextValue,
);

function FormItem({ className, ...props }: React.ComponentProps<"div">) {
  const id = React.useId();

  return (
    <FormItemContext.Provider value={{ id }}>
      <div
        data-slot="form-item"
        className={cn("grid gap-2", className)}
        {...props}
      />
    </FormItemContext.Provider>
  );
}

function FormLabel({
  className,
  ...props
}: React.ComponentProps<typeof Label>) {
  const { error, formItemId } = useFormField();

  return (
    <Label
      data-slot="form-label"
      data-error={!!error}
      className={cn("data-[error=true]:text-destructive", className)}
      htmlFor={formItemId}
      {...props}
    />
  );
}

/** Wires the react-hook-form field state (id + `aria-describedby` / `aria-invalid`) onto the field
 * control it wraps. Migrated off Radix `Slot` to the base-ui `useRender` hook: the single wrapped
 * child (e.g. `<Input />`) is forwarded as the `render` element so the id/aria attributes land on the
 * actual control — the same "merge onto my child, no wrapper element" behavior Slot provided. */
function FormControl({
  children,
  ...props
}: React.ComponentProps<"div"> & {
  children?: React.ReactElement<Record<string, unknown>>;
}) {
  const { error, formItemId, formDescriptionId, formMessageId } =
    useFormField();

  // Typed via an intersection so the `data-slot` data-attribute is a known property (a bare object
  // literal of div props rejects `data-*` under React's excess-property check).
  const controlProps: React.ComponentProps<"div"> & { "data-slot": string } = {
    "data-slot": "form-control",
    id: formItemId,
    "aria-describedby": !error
      ? `${formDescriptionId}`
      : `${formDescriptionId} ${formMessageId}`,
    "aria-invalid": !!error,
  };

  return useRender({
    defaultTagName: "div",
    render: children,
    props: mergeProps<"div">(controlProps, props),
  });
}

function FormDescription({ className, ...props }: React.ComponentProps<"p">) {
  const { formDescriptionId } = useFormField();

  return (
    <p
      data-slot="form-description"
      id={formDescriptionId}
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  );
}

/** Turns a validation message into the language the page is in. */
type FormMessageTranslator = (message: string) => string;

/** The identity: with no provider, a validation message is shown as the schema wrote it. */
const untranslated: FormMessageTranslator = (message) => message;

const FormMessageTranslatorContext = React.createContext<FormMessageTranslator>(untranslated);

/**
 * Sets how every `FormMessage` below it words a validation error. A schema's messages are written
 * once, in English, and are shared with the API and the CLI, which must keep answering in English;
 * an app in another language passes a `translate` that maps them for the screen only.
 */
function FormMessageTranslatorProvider({
  translate,
  children,
}: {
  translate: FormMessageTranslator;
  children: React.ReactNode;
}) {
  return (
    <FormMessageTranslatorContext.Provider value={translate}>
      {children}
    </FormMessageTranslatorContext.Provider>
  );
}

/** The nearest provider's translator, for a field that renders its error without `FormMessage`. */
function useFormMessageTranslator(): FormMessageTranslator {
  return React.useContext(FormMessageTranslatorContext);
}

function FormMessage({ className, ...props }: React.ComponentProps<"p">) {
  const { error, formMessageId } = useFormField();
  const translate = useFormMessageTranslator();
  const body = error ? translate(String(error?.message ?? "")) : props.children;

  if (!body) {
    return null;
  }

  return (
    <p
      data-slot="form-message"
      id={formMessageId}
      className={cn("text-destructive text-sm", className)}
      {...props}
    >
      {body}
    </p>
  );
}

export {
  useFormField,
  Form,
  FormItem,
  FormLabel,
  FormControl,
  FormDescription,
  FormMessage,
  FormMessageTranslatorProvider,
  useFormMessageTranslator,
  FormField,
};
export type { FormMessageTranslator };
