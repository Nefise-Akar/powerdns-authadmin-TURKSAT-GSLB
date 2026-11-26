"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-advanced-fields.tsx
 *
 * Check timing, the SERVFAIL option, and the HTTP user agent and headers.
 */

import { Alert } from "@/components/ui/alert";
import { buttonClass } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, inputClass } from "@/components/ui/field";
import { MAX_GSLB_HEADERS } from "@/lib/lua-gslb/validate";
import type { FieldProps } from "./gslb-check-fields";

export function GslbAdvancedFields({ draft, onChange, onBlur, errorOf }: FieldProps) {
  const number = (
    field: "timeout" | "interval" | "minimumFailures",
    label: string,
    hint: string,
  ) => (
    <Field label={label} hint={hint} error={errorOf(field)}>
      <input
        name={field}
        value={draft[field]}
        inputMode="numeric"
        placeholder="default"
        onChange={(e) => onChange({ [field]: e.target.value })}
        onBlur={() => onBlur(field)}
        className={`${inputClass} w-full`}
      />
    </Field>
  );
  const setHeader = (index: number, patch: Partial<{ name: string; value: string }>) =>
    onChange({
      headers: draft.headers.map((header, i) => (i === index ? { ...header, ...patch } : header)),
    });
  const headerError = errorOf("headers");

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        {number("timeout", "Timeout (seconds)", "1-10")}
        {number("interval", "Interval (seconds)", "1-300")}
        {number("minimumFailures", "Minimum failures", "1-10")}
      </div>
      <div className="space-y-1">
        <Checkbox
          checked={draft.failOnIncompleteCheck}
          onChange={(failOnIncompleteCheck) => onChange({ failOnIncompleteCheck })}
          label="SERVFAIL until the first check"
        />
        <p className="text-muted-foreground text-xs">
          Right after saving, the first query may get SERVFAIL. That is expected.
        </p>
      </div>
      {draft.checkType === "tcp" ? null : (
        <>
          <Field label="User-Agent (optional)" error={errorOf("userAgent")}>
            <input
              name="userAgent"
              value={draft.userAgent}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => onChange({ userAgent: e.target.value })}
              onBlur={() => onBlur("userAgent")}
              className={`${inputClass} w-full`}
            />
          </Field>
          <fieldset className="space-y-2">
            <legend className="text-body-strong mb-1">Request headers</legend>
            <Alert variant="warning">
              Header values are not secret: they show in the LUA record, in zone transfers (AXFR),
              in the audit log and in backups.
            </Alert>
            {draft.headers.map((header, index) => (
              <div key={index} className="flex flex-wrap items-center gap-2">
                {/* The widths sit on wrappers: the input class is itself full width. */}
                <div className="w-full sm:w-44">
                  <input
                    aria-label={`Header ${index + 1} name`}
                    value={header.name}
                    placeholder="X-Probe"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setHeader(index, { name: e.target.value })}
                    onBlur={() => onBlur("headers")}
                    className={`${inputClass} w-full`}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <input
                    aria-label={`Header ${index + 1} value`}
                    value={header.value}
                    placeholder="value"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setHeader(index, { value: e.target.value })}
                    onBlur={() => onBlur("headers")}
                    className={`${inputClass} w-full`}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => onChange({ headers: draft.headers.filter((_, i) => i !== index) })}
                  aria-label={`Remove header ${index + 1}`}
                  className={buttonClass({ variant: "link", size: "xs" })}
                >
                  Remove
                </button>
              </div>
            ))}
            {headerError ? <p className="text-destructive text-xs">{headerError}</p> : null}
            <button
              type="button"
              onClick={() => onChange({ headers: [...draft.headers, { name: "", value: "" }] })}
              disabled={draft.headers.length >= MAX_GSLB_HEADERS}
              className={buttonClass({ size: "sm" })}
            >
              Add header
            </button>
          </fieldset>
        </>
      )}
    </div>
  );
}
