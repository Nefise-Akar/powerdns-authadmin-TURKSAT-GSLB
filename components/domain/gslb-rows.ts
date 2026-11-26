/**
 * components/domain/gslb-rows.ts
 *
 * What the record tables show for GSLB (ADR-0026). Pure; the data is loaded by
 * the zone page and passed in.
 */

import type { LuaGslbCapability, LuaGslbRecordView } from "@/lib/lua-gslb/types";

export interface GslbContext {
  records: LuaGslbRecordView[];
  /** Null for someone who cannot manage GSLB. */
  capability: LuaGslbCapability | null;
  canManage: boolean;
  zoneKind: string;
  /** A/AAAA RRset hashes by lowercase owner name, as the page read them. */
  addressHashes: Record<string, Array<{ type: "A" | "AAAA"; hash: string }>>;
}
