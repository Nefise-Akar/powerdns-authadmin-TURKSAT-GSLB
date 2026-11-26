/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-notice.tsx
 *
 * Why GSLB cannot be used here, shown to people who could otherwise use it: a
 * warning when the zone already has GSLB records, one quiet line when it
 * doesn't (most backends are older than GSLB needs).
 */

import { Alert } from "@/components/ui/alert";
import { gslbUnavailableReason, type GslbContext } from "@/components/domain/gslb-rows";

export function GslbNotice({ context }: { context: GslbContext }) {
  const reason = context.canManage ? gslbUnavailableReason(context) : null;
  if (!reason) return null;
  if (context.records.length === 0) {
    return <p className="text-muted-foreground text-xs">GSLB unavailable: {reason}</p>;
  }
  return (
    <Alert variant="warning" title="GSLB is unavailable">
      {reason} You can still switch GSLB off.
    </Alert>
  );
}
