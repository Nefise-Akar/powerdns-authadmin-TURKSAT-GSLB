"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-choices.tsx
 *
 * A labelled radio group with one line of explanation per option.
 */

import { useId, type ReactNode } from "react";

interface Option<Value extends string> {
  value: Value;
  label: string;
  description?: string;
}

export function Choices<Value extends string>({
  legend,
  value,
  options,
  onChange,
  inline = false,
  error,
  children,
}: {
  legend: string;
  value: Value;
  options: ReadonlyArray<Option<Value>>;
  onChange: (value: Value) => void;
  /** Short options side by side. */
  inline?: boolean;
  error?: string | undefined;
  /** A note under the options, such as a warning for the chosen one. */
  children?: ReactNode;
}) {
  const name = useId();
  const errorId = useId();
  return (
    <fieldset aria-describedby={error ? errorId : undefined} className="space-y-1">
      <legend className="text-body-strong mb-1">{legend}</legend>
      <div className={inline ? "flex flex-wrap gap-4" : "space-y-1"}>
        {options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="accent-primary mt-1 shrink-0"
            />
            <span className="text-body">
              {option.label}
              {option.description ? (
                <span className="text-muted-foreground"> – {option.description}</span>
              ) : null}
            </span>
          </label>
        ))}
      </div>
      {error ? (
        <p id={errorId} className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
      {children}
    </fieldset>
  );
}
