"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-address-groups.tsx
 *
 * The priority groups of the GSLB dialog: one textarea each, one address per
 * line, IPv4 and IPv6 mixed.
 */

import { Plus } from "lucide-react";
import { buttonClass } from "@/components/ui/button";
import { Field, textareaClass } from "@/components/ui/field";
import { MAX_GSLB_GROUPS, MAX_GSLB_MEMBERS } from "@/lib/lua-gslb/validate";
import type { FieldProps } from "./gslb-check-fields";
import { addressesOf } from "./gslb-form";

export function GslbAddressGroups({ draft, onChange, onBlur, errorOf }: FieldProps) {
  const setGroup = (index: number, value: string) =>
    onChange({ groups: draft.groups.map((group, i) => (i === index ? value : group)) });
  const listError = errorOf("groups");

  return (
    <fieldset className="space-y-2">
      <legend className="text-body-strong mb-1">Addresses</legend>
      <p className="text-muted-foreground text-xs">
        One address per line, IPv4 and IPv6 mixed. A backup group answers only when every group
        before it is down.
      </p>
      {draft.groups.map((group, index) => {
        const label = index === 0 ? "Primary group" : `Backup group ${index}`;
        return (
          <div key={index} className="space-y-1">
            <Field label={label} error={errorOf(`group-${index}`)}>
              <textarea
                name={`group-${index}`}
                value={group}
                rows={3}
                spellCheck={false}
                onChange={(e) => setGroup(index, e.target.value)}
                onBlur={() => onBlur(`group-${index}`)}
                className={`${textareaClass} w-full font-mono`}
              />
            </Field>
            {index > 0 ? (
              <button
                type="button"
                onClick={() => onChange({ groups: draft.groups.filter((_, i) => i !== index) })}
                aria-label={`Remove backup group ${index}`}
                className={buttonClass({ variant: "link", size: "xs", className: "px-0" })}
              >
                Remove
              </button>
            ) : null}
          </div>
        );
      })}
      {listError ? <p className="text-destructive text-xs">{listError}</p> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => onChange({ groups: [...draft.groups, ""] })}
          disabled={draft.groups.length >= MAX_GSLB_GROUPS}
          className={buttonClass({ size: "sm" })}
        >
          <Plus aria-hidden className="h-3.5 w-3.5" />
          Add backup group
        </button>
        <span className="text-muted-foreground text-xs">
          {addressesOf(draft).length} / {MAX_GSLB_MEMBERS} addresses
        </span>
      </div>
    </fieldset>
  );
}
