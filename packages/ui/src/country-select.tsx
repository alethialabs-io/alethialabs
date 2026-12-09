"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import * as React from "react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import flags from "react-phone-number-input/flags";

import { cn } from "./utils";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command";
import { useCommandSearch } from "./command-search";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { COUNTRY_OPTIONS, type CountryOption, countryOptions, localizedCountryName } from "./countries";

interface CountrySelectProps {
  /** Selected ISO 3166-1 alpha-2 code (e.g. "BG"), or "" when unset. */
  value: string;
  onChange: (code: string) => void;
  id?: string;
  disabled?: boolean;
  placeholder?: string;
  /** Renders the error border/ring when the field is invalid. */
  invalid?: boolean;
  /**
   * The language the country names are shown and sorted in (a BCP 47 tag, e.g. "bg"), read from the
   * runtime's CLDR data (`Intl.DisplayNames`). Omitted, the names are English. The stored value is
   * the ISO-2 code either way.
   */
  locale?: string;
  /** The list's accessible name. Defaults to "Search country". */
  searchLabel?: string;
  /** The search box's placeholder. Defaults to "Search country…". */
  searchPlaceholder?: string;
  /** What the list says when the search matches nothing. Defaults to "No country found.". */
  emptyText?: string;
}

/**
 * Standalone, searchable country combobox (company location) over the full
 * country list, with flags. Styled to match our squared `SelectTrigger`; stores
 * the ISO-2 code and integrates with a react-hook-form Controller via
 * `value`/`onChange`.
 */
export function CountrySelect({
  value,
  onChange,
  id,
  disabled,
  placeholder = "Select a country",
  invalid,
  locale,
  searchLabel = "Search country",
  searchPlaceholder = "Search country…",
  emptyText = "No country found.",
}: CountrySelectProps) {
  const [open, setOpen] = React.useState(false);
  const popupRef = React.useRef<HTMLDivElement>(null);
  const Flag = value ? flags[value as keyof typeof flags] : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            id={id}
            aria-haspopup="listbox"
            aria-expanded={open}
            data-error={invalid || undefined}
            disabled={disabled}
            className={cn(
              "border-input flex h-9 w-full items-center justify-between gap-2 rounded-none border bg-transparent px-3 py-2 text-sm shadow-xs outline-none transition-[color,box-shadow]",
              "focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]",
              "data-[error=true]:border-destructive data-[error=true]:ring-destructive/20",
              "disabled:cursor-not-allowed disabled:opacity-50",
              !value && "text-muted-foreground",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {Flag && (
                <span className="flex h-4 w-6 shrink-0 overflow-hidden rounded-sm [&>svg]:block [&>svg]:size-full!">
                  <Flag title={localizedCountryName(value, locale)} />
                </span>
              )}
              <span className="truncate">
                {value ? localizedCountryName(value, locale) : placeholder}
              </span>
            </span>
            <ChevronDownIcon className="size-4 shrink-0 opacity-50" />
          </button>
        }
      />
      {/* F033: the list stays mounted through its exit animation, sitting over the field below the
          picker. A click there during that window landed in the closing list, and when the close
          completed focus was sent back to this trigger, so what the user then typed went nowhere.
          A closing list now takes no pointer input, and focus returns to the trigger only if it is
          still inside the list (or nowhere) — never pulled off a field the user already moved to. */}
      <PopoverContent
        // Keeps the LAST popup element rather than nulling it on unmount: the focus decision is made
        // as the popup goes away, and it must still be able to ask "was focus inside it?".
        ref={(el: HTMLDivElement | null) => {
          if (el) popupRef.current = el;
        }}
        finalFocus={() => returnFocusToTrigger(popupRef.current)}
        className="w-[var(--anchor-width)] min-w-[260px] p-0 data-[closed]:pointer-events-none"
      >
        <CountryCommand
          value={value}
          options={locale ? countryOptions(locale) : COUNTRY_OPTIONS}
          label={searchLabel}
          placeholder={searchPlaceholder}
          emptyText={emptyText}
          onPick={(code) => {
            onChange(code);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The searchable country list inside the popover. Its own component so the query lives and dies
 * with the open list: reopening the picker starts from an empty search.
 */
function CountryCommand({
  value,
  options,
  label,
  placeholder,
  emptyText,
  onPick,
}: {
  value: string;
  options: CountryOption[];
  label: string;
  placeholder: string;
  emptyText: string;
  onPick: (code: string) => void;
}) {
  const countries = useCommandSearch(options, countrySearchText);
  return (
    <Command
      label={label}
      search={countries.search}
      onSearchChange={countries.onSearchChange}
      filteredItems={countries.results}
    >
      <CommandInput placeholder={placeholder} />
      <CommandList>
        <CommandEmpty>{emptyText}</CommandEmpty>
        <CommandGroup>
          {countries.results.map((c) => {
            const ItemFlag = flags[c.code as keyof typeof flags];
            return (
              <CommandItem
                key={c.code}
                className="gap-2"
                onSelect={() => onPick(c.code)}
              >
                {ItemFlag && (
                  <span className="flex h-4 w-6 shrink-0 overflow-hidden rounded-sm [&>svg]:block [&>svg]:size-full!">
                    <ItemFlag title={c.name} />
                  </span>
                )}
                <span className="flex-1 text-sm">{c.name}</span>
                <CheckIcon
                  className={cn(
                    "ml-auto size-4",
                    c.code === value ? "opacity-100" : "opacity-0",
                  )}
                />
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}

/** A country's search text: its name, matched by the shared ranker in `./command-search`. */
function countrySearchText(c: CountryOption): string {
  return c.name;
}

/**
 * Whether closing the country list should send focus back to its trigger: yes when focus is still
 * inside the list, or has fallen to the page body; no when the user has already moved it to another
 * control — returning it then would swallow what they type next (F033).
 */
export function returnFocusToTrigger(popup: HTMLElement | null): boolean {
  const active = popup?.ownerDocument.activeElement ?? null;
  if (!active || active === popup?.ownerDocument.body) return true;
  return popup?.contains(active) ?? true;
}
