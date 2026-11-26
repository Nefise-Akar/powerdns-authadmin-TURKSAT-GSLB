/**
 * app/(app)/zones/[zoneId]/_components/gslb/locked-actions.tsx
 *
 * Edit and Delete for a row GSLB manages. `aria-disabled` rather than
 * `disabled`, so the buttons stay focusable and the reason is announced.
 */

import { useId } from "react";

const LOCKED_CLASS =
  "text-body-sm text-muted-foreground focus-visible:shadow-focus-ring inline-flex h-6 cursor-not-allowed items-center rounded-sm px-1.5 opacity-60 focus-visible:outline-hidden";

export function LockedActions({ reason }: { reason: string }) {
  const reasonId = useId();
  return (
    <span className="inline-flex items-center gap-1" title={reason}>
      {["Edit", "Delete"].map((label) => (
        <button
          key={label}
          type="button"
          aria-disabled="true"
          aria-describedby={reasonId}
          className={LOCKED_CLASS}
        >
          {label}
        </button>
      ))}
      <span id={reasonId} className="sr-only">
        {reason}
      </span>
    </span>
  );
}
