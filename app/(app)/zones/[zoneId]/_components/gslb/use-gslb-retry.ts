"use client";

/**
 * app/(app)/zones/[zoneId]/_components/gslb/use-gslb-retry.ts
 *
 * Repeat an unconfirmed switch-on or update with the settings the panel stored.
 * A switch-off is repeated through its dialog, which may need `force`.
 */

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useDialog } from "@/components/ui/dialog";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import { failureTitle, gslbRequest, gslbUrl } from "./gslb-api";
import { retryRequest } from "./gslb-form";

export function useGslbRetry(zoneIdEncoded: string, serverSlug: string) {
  const router = useRouter();
  const { confirm, toast } = useDialog();
  const [retrying, setRetrying] = useState<string | null>(null);

  async function retry(record: LuaGslbRecordView): Promise<void> {
    const request = retryRequest(record);
    if (!request) return;
    const send = (extra: { allowFamilyDrop?: boolean }) =>
      gslbRequest(gslbUrl(zoneIdEncoded), {
        method: request.method,
        body: { serverSlug, ...request.body, ...extra },
      });

    setRetrying(record.name);
    try {
      let result = await send({});
      if (!result.ok && result.failure.code === "family_drop") {
        // Asked again rather than assumed from the first attempt.
        const confirmed = await confirm({
          title: "Stop answering an address family?",
          description: `The name had ${result.failure.families.join(" and ")} records, but these settings have no such address. It will stop answering them.`,
          confirmLabel: "Retry anyway",
          variant: "danger",
        });
        if (!confirmed) return;
        result = await send({ allowFamilyDrop: true });
      }
      if (result.ok) toast({ kind: "success", description: "GSLB change confirmed." });
      else {
        toast({
          kind: "error",
          title: failureTitle(result.failure),
          description: result.failure.message,
        });
      }
      router.refresh();
    } finally {
      setRetrying(null);
    }
  }

  return { retry, retrying };
}
