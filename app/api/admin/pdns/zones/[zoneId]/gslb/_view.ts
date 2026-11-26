/**
 * app/api/admin/pdns/zones/[zoneId]/gslb/_view.ts
 *
 * Read side of GSLB, shared by the GET route and the zone page so both show a
 * managed name the same way.
 */

import "server-only";
import { listAllServersForCluster } from "@/lib/db/repositories/pdns-clusters";
import type { PdnsServer } from "@/lib/db/schema";
import { isSupportedLuaGslbVersion } from "@/lib/lua-gslb/capability";
import type { LuaGslbStoredRecord } from "@/lib/lua-gslb/service";
import type { LuaGslbCapability, LuaGslbRecordView } from "@/lib/lua-gslb/types";

/** The stored row without ids, authorship and the snapshot's comments. */
export function presentGslbRecord(record: LuaGslbStoredRecord): LuaGslbRecordView {
  return {
    name: record.name,
    state: record.state,
    ttl: record.settings.ttl,
    config: record.settings.config,
    ...(record.pendingSettings ? { pending: record.pendingSettings } : {}),
    snapshot: record.snapshot.map(({ type, ttl, records }) => ({ type, ttl, records })),
  };
}

/** Every enabled server that may serve a zone: the whole group, or just the one. */
export async function servingMembers(server: PdnsServer): Promise<PdnsServer[]> {
  if (!server.clusterId) return [server];
  const members = await listAllServersForCluster(server.clusterId);
  return members.filter((member) => member.disabledAt === null);
}

/**
 * Cheap answer for lists, from the last probe of each member. Writes repeat the
 * check live.
 */
export async function cachedGslbCapability(server: PdnsServer): Promise<LuaGslbCapability> {
  const no = (reason: string) => ({ available: false, reason });
  if (server.writeMode === "read_only") return no(`${server.slug} is marked read-only.`);
  for (const member of await servingMembers(server)) {
    const version = member.versionCache?.version;
    if (!version) return no(`${member.slug} has not been probed yet.`);
    if (!isSupportedLuaGslbVersion(version)) {
      return no(`GSLB needs PowerDNS 5.1 or newer; ${member.slug} runs ${version}.`);
    }
    if (member.capabilities?.luaRecordUpdates === false) {
      return no(
        `${member.slug} does not allow LUA record updates; set enable-lua-record-updates=yes.`,
      );
    }
  }
  return { available: true, reason: null };
}
