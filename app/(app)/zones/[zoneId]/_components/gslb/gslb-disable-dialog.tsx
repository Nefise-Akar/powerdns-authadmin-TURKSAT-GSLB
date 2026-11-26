"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-disable-dialog.tsx
 *
 * Switch GSLB off for a name (ADR-0026): shows what will be written back, asks
 * before overwriting records changed outside GSLB (`force`), and offers to drop
 * only the panel's entry (`forget`).
 */

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { buttonClass } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, useDialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import { failureTitle, gslbRequest, gslbUrl, type GslbFailure } from "./gslb-api";

export interface LiveAddressRecord {
  type: string;
  content: string;
  disabled?: boolean;
}

interface Props {
  record: LuaGslbRecordView;
  /** Owner name as the table shows it (`www`, `@`). */
  displayName: string;
  /** A/AAAA records the zone holds at the name right now. */
  liveRecords: LiveAddressRecord[];
  zoneIdEncoded: string;
  serverSlug: string;
  onClose: () => void;
}

export function GslbDisableDialog({
  record,
  displayName,
  liveRecords,
  zoneIdEncoded,
  serverSlug,
  onClose,
}: Props) {
  const router = useRouter();
  const { toast } = useDialog();
  const [force, setForce] = useState(false);
  const [forget, setForget] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<GslbFailure | null>(null);
  // Stays on once seen: a retry may fail differently and must keep the choice.
  const [changedOutside, setChangedOutside] = useState(false);

  async function submit() {
    setBusy(true);
    const query = {
      serverSlug,
      name: record.name,
      ...(force && !forget ? { force: "true" } : {}),
      ...(forget ? { forget: "true" } : {}),
    };
    const result = await gslbRequest<{ restored?: boolean }>(gslbUrl(zoneIdEncoded, query), {
      method: "DELETE",
    });
    setBusy(false);
    if (result.ok) {
      toast({
        kind: "success",
        description: forget
          ? "GSLB entry deleted. PowerDNS was not changed."
          : result.data.restored === false
            ? "GSLB switched off. The records were already in place."
            : "GSLB switched off and the original records are back.",
      });
      onClose();
      router.refresh();
      return;
    }
    // The zone may differ from what is on screen now.
    router.refresh();
    if (result.failure.code === "not_enabled") {
      toast({ kind: "info", description: "GSLB was already off for this name." });
      onClose();
      return;
    }
    if (result.failure.code === "changed_outside") setChangedOutside(true);
    setFailure(result.failure);
  }

  const needsForce = changedOutside && !force && !forget;

  return (
    <Dialog open onClose={onClose} title={`Switch off GSLB for ${displayName}`}>
      <div className="text-body mt-3 space-y-3">
        {record.snapshot.length > 0 ? (
          <div className="space-y-1">
            <p>These records will be written back, with their comments:</p>
            <ul className="space-y-1 font-mono text-xs">
              {[...record.snapshot]
                .sort((a, b) => a.type.localeCompare(b.type))
                .map((rrset) => (
                  <li key={rrset.type} className="break-all">
                    {rrset.type} · TTL {rrset.ttl} ·{" "}
                    {rrset.records
                      .map((r) => (r.disabled ? `${r.content} (disabled)` : r.content))
                      .join(", ")}
                  </li>
                ))}
            </ul>
          </div>
        ) : (
          <p>There were no A/AAAA records; only the GSLB record is removed.</p>
        )}

        {failure && failure.code !== "changed_outside" ? (
          <Alert variant="destructive" title={failureTitle(failure)} live>
            {failure.message}
            {failure.code === "zone_not_found"
              ? " Under Advanced you can delete only the panel's entry."
              : null}
          </Alert>
        ) : null}

        {changedOutside ? (
          <div className="space-y-2">
            <Alert variant="warning" title="Changed outside GSLB" live>
              The address records of this name no longer match what GSLB saved.
              {liveRecords.length > 0 ? " The zone holds now:" : null}
              {liveRecords.length > 0 ? (
                <span className="block font-mono text-xs break-all">
                  {liveRecords.map((r) => `${r.type} ${r.content}`).join(", ")}
                </span>
              ) : null}
            </Alert>
            <Checkbox
              checked={force}
              onChange={setForce}
              label="Overwrite them with the saved records"
            />
          </div>
        ) : null}

        <Disclosure
          label="Advanced"
          bodyClassName="mt-2"
          // Re-mounted open when the zone is gone, where `forget` is the way out.
          key={failure?.code === "zone_not_found" ? "open" : "closed"}
          defaultOpen={failure?.code === "zone_not_found" || forget}
        >
          <Checkbox
            checked={forget}
            onChange={setForget}
            label="Only delete the panel's entry; leave PowerDNS as it is"
          />
        </Disclosure>
      </div>

      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} data-dialog-focus="true" className={buttonClass()}>
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || needsForce}
          aria-busy={busy}
          className={buttonClass({ variant: "destructive" })}
        >
          {forget ? "Delete entry only" : "Switch off GSLB"}
        </button>
      </div>
    </Dialog>
  );
}
