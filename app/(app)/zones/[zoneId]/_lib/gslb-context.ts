/**
 * app/(app)/zones/[zoneId]/_lib/gslb-context.ts
 *
 * Everything the records tab needs to show and drive GSLB (ADR-0026), loaded
 * once on the server: the managed names, whether the backend can take more, and
 * the ADR-0010 hashes the switch-on request sends back. No PowerDNS call: the
 * page already holds the zone and the capability comes from the last probe.
 */

import "server-only";
import {
  cachedGslbCapability,
  presentGslbRecord,
} from "@/app/api/admin/pdns/zones/[zoneId]/gslb/_view";
import type { GslbContext } from "@/components/domain/gslb-rows";
import { listLuaGslbRecordsForZone } from "@/lib/db/repositories/lua-gslb-records";
import { horizonScopeFor } from "@/lib/db/repositories/zone-horizons";
import type { PdnsServer } from "@/lib/db/schema";
import { canonicalZoneName } from "@/lib/dns/zone-name";
import { rrsetHash } from "@/lib/pdns/rrset-hash";

export async function loadGslbContext(input: {
  server: PdnsServer;
  zone: {
    name: string;
    kind: string;
    rrsets?: Array<{
      name: string;
      type: string;
      ttl: number;
      records: Array<{ content: string; disabled?: boolean }>;
    }>;
  };
  /** All three record permissions, on a zone whose records can be edited. */
  canManage: boolean;
}): Promise<GslbContext> {
  const { server, zone, canManage } = input;
  const [rows, capability] = await Promise.all([
    listLuaGslbRecordsForZone(horizonScopeFor(server), canonicalZoneName(zone.name)),
    // Only someone who can act on it is told why GSLB is unavailable.
    canManage ? cachedGslbCapability(server) : Promise.resolve(null),
  ]);

  const addressHashes: GslbContext["addressHashes"] = {};
  if (canManage) {
    for (const rr of zone.rrsets ?? []) {
      if ((rr.type !== "A" && rr.type !== "AAAA") || rr.records.length === 0) continue;
      (addressHashes[rr.name.toLowerCase()] ??= []).push({ type: rr.type, hash: rrsetHash(rr) });
    }
  }

  return {
    records: rows.map(presentGslbRecord),
    capability,
    canManage,
    zoneKind: zone.kind,
    addressHashes,
  };
}
