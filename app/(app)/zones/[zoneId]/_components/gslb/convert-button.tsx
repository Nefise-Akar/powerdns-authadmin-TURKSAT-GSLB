/**
 * app/(app)/zones/[zoneId]/_components/gslb/convert-button.tsx
 *
 * "To GSLB" on an A/AAAA row. When the name can't be converted the button stays
 * focusable and says why.
 */

import { useId } from "react";
import { buttonClass } from "@/components/ui/button";

export function ConvertButton({
  name,
  blocked,
  onConvert,
}: {
  name: string;
  /** Why this name can't use GSLB, or null. */
  blocked: string | null;
  onConvert: () => void;
}) {
  const reasonId = useId();
  return (
    <>
      <button
        type="button"
        onClick={blocked ? undefined : onConvert}
        aria-label={`Convert ${name} to GSLB`}
        aria-disabled={blocked ? "true" : undefined}
        aria-describedby={blocked ? reasonId : undefined}
        title={blocked ?? "Convert to GSLB"}
        className={buttonClass({
          variant: "link",
          size: "xs",
          className: `px-1.5 ${blocked ? "cursor-not-allowed opacity-45" : ""}`,
        })}
      >
        To GSLB
      </button>
      {blocked ? (
        <span id={reasonId} className="sr-only">
          {blocked}
        </span>
      ) : null}
    </>
  );
}
