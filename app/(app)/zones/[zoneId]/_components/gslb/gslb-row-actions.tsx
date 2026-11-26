"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-row-actions.tsx
 *
 * The actions of a managed name's row. Which ones depends on whether the last
 * switch was confirmed. Ordinary Edit/Delete are shown locked next to them.
 */

import { buttonClass } from "@/components/ui/button";
import { managedByGslbMessage } from "@/lib/lua-gslb/guard";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import { LockedActions } from "./locked-actions";

const LINK = buttonClass({ variant: "link", size: "xs", className: "px-1.5" });

interface Props {
  record: LuaGslbRecordView;
  /** All three record permissions. */
  canManage: boolean;
  /** Why writing is impossible on this backend or zone, or null. */
  unavailable: string | null;
  retrying: boolean;
  onEdit: () => void;
  onRetry: () => void;
  onSwitchOff: () => void;
}

export function GslbRowActions({
  record,
  canManage,
  unavailable,
  retrying,
  onEdit,
  onRetry,
  onSwitchOff,
}: Props) {
  const { name, state } = record;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1 text-xs">
      {canManage && (state === "enabling" || state === "updating") ? (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying || unavailable !== null}
          title={unavailable ?? "Send the stored settings again"}
          aria-label={`Retry GSLB for ${name}`}
          className={LINK}
        >
          Retry
        </button>
      ) : null}
      {canManage && state !== "disabling" ? (
        <button
          type="button"
          onClick={onEdit}
          disabled={unavailable !== null}
          title={unavailable ?? undefined}
          aria-label={`Edit GSLB settings for ${name}`}
          className={LINK}
        >
          Edit GSLB settings
        </button>
      ) : null}
      {canManage ? (
        <button
          type="button"
          onClick={onSwitchOff}
          aria-label={
            state === "disabling"
              ? `Retry switching off GSLB for ${name}`
              : `Switch off GSLB for ${name}`
          }
          className={LINK}
        >
          {state === "disabling" ? "Retry switch-off" : "Switch off GSLB"}
        </button>
      ) : null}
      <LockedActions reason={managedByGslbMessage(name)} />
    </span>
  );
}
