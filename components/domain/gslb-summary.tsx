/**
 * components/domain/gslb-summary.tsx
 *
 * The record tables' GSLB cells: the tag, and the settings summary that stands
 * in for the LUA record's text. No up/down state: the panel doesn't know it.
 */

import { TriangleAlert } from "lucide-react";
import { Tag } from "@/components/ui/badge";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import { describeCheck, describeGroups, GSLB_METHOD_LABEL, stateLabel } from "./gslb-rows";

export function GslbTag() {
  return <Tag title="Balanced with a PowerDNS LUA record">GSLB</Tag>;
}

export function GslbSummary({ record }: { record: LuaGslbRecordView }) {
  const unconfirmed = stateLabel(record.state);
  return (
    <div className="space-y-0.5 text-xs">
      <p>
        {describeCheck(record.config)} · {GSLB_METHOD_LABEL[record.config.selector]}
      </p>
      {describeGroups(record.config).map((group) => (
        <p key={group.label} className="text-muted-foreground break-all">
          {group.label}: <span className="font-mono">{group.addresses}</span>
        </p>
      ))}
      {unconfirmed ? (
        <p className="text-foreground flex items-center gap-1 font-medium">
          <TriangleAlert aria-hidden className="text-warning h-3.5 w-3.5 shrink-0" />
          {unconfirmed}
        </p>
      ) : null}
    </div>
  );
}
