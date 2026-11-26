"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-check-fields.tsx
 *
 * The health check part of the GSLB dialog: type, and the fields that type
 * uses. User agent and headers live with the other advanced settings.
 */

import { Field, inputClass } from "@/components/ui/field";
import { defaultHttpHost } from "@/lib/lua-gslb/settings";
import { Choices } from "./gslb-choices";
import type { CheckType, GslbDraft, GslbField } from "./gslb-form";

export interface FieldProps {
  draft: GslbDraft;
  onChange: (patch: Partial<GslbDraft>) => void;
  onBlur: (field: GslbField) => void;
  errorOf: (field: GslbField) => string | undefined;
}

export function GslbCheckFields({
  draft,
  onChange,
  onBlur,
  errorOf,
  ownerName,
}: FieldProps & { ownerName: string }) {
  const text = (
    field: "port" | "path" | "stringMatch" | "host",
    label: string,
    extra: { placeholder?: string; hint?: string; numeric?: boolean } = {},
  ) => (
    <Field label={label} hint={extra.hint} error={errorOf(field)}>
      <input
        name={field}
        value={draft[field]}
        inputMode={extra.numeric ? "numeric" : undefined}
        placeholder={extra.placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange({ [field]: e.target.value })}
        onBlur={() => onBlur(field)}
        className={`${inputClass} w-full`}
      />
    </Field>
  );

  return (
    <div className="space-y-3">
      <Choices<CheckType>
        legend="Health check"
        inline
        value={draft.checkType}
        error={errorOf("checkType")}
        options={[
          { value: "tcp", label: "TCP" },
          { value: "http", label: "HTTP" },
          { value: "https", label: "HTTPS" },
        ]}
        onChange={(checkType) => {
          // TCP needs a port; for HTTP(S) an empty one means the scheme's own.
          const untouched = draft.port === (draft.checkType === "tcp" ? "443" : "");
          onChange({
            checkType,
            ...(untouched ? { port: checkType === "tcp" ? "443" : "" } : {}),
          });
        }}
      />
      {draft.checkType === "tcp" ? (
        <div className="sm:w-40">{text("port", "Port", { numeric: true })}</div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {text("port", "Port (optional)", {
            numeric: true,
            placeholder: draft.checkType === "https" ? "443" : "80",
          })}
          {text("path", "Path")}
          {text("stringMatch", "Look for text (optional)", {
            hint: "Up only if the response contains it.",
          })}
          {text("host", "Host (optional)", {
            placeholder: defaultHttpHost(ownerName),
            hint: `Empty: ${defaultHttpHost(ownerName)}`,
          })}
        </div>
      )}
    </div>
  );
}
