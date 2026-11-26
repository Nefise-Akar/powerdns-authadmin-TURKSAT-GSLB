/**
 * app/api/admin/pdns/zones/[zoneId]/gslb/_guard.ts
 *
 * What the other write paths call so they cannot change what GSLB manages
 * (ADR-0026): the rules in `lib/lua-gslb/guard.ts`, applied to the stored rows
 * under the zone lock a switch also takes.
 */

import "server-only";
import {
  listLuaGslbRecordsForScope,
  listLuaGslbRecordsForZone,
  listLuaGslbRecordsStrandedBy,
} from "@/lib/db/repositories/lua-gslb-records";
import { horizonScopeFor } from "@/lib/db/repositories/zone-horizons";
import { ConflictError, LuaGslbSwitchError } from "@/lib/errors";
import {
  backendRemovalBlocker,
  guardedChangeMessage,
  isGuardedType,
  type GuardedChange,
} from "@/lib/lua-gslb/guard";
import { withLuaGslbZoneLock } from "@/lib/lua-gslb/lock";

interface Server {
  id: string;
  clusterId: string | null;
}

function managed(message: string): LuaGslbSwitchError {
  return new LuaGslbSwitchError("managed_by_gslb", 409, message);
}

/**
 * Run an RRset write unless it touches a managed name.
 *
 * @param changes owner names canonical.
 * @throws {LuaGslbSwitchError} `managed_by_gslb`.
 */
export async function withGslbRecordGuard<T>(
  server: Server,
  zoneName: string,
  changes: readonly GuardedChange[],
  write: () => Promise<T>,
): Promise<T> {
  if (!changes.some((change) => isGuardedType(change.type))) return write();
  const scope = horizonScopeFor(server);
  return withLuaGslbZoneLock(scope, zoneName, async () => {
    const names = (await listLuaGslbRecordsForZone(scope, zoneName)).map((row) => row.name);
    const message = guardedChangeMessage(zoneName, changes, names);
    if (message) throw managed(message);
    return write();
  });
}

/**
 * Run a whole-zone operation only while the zone has no managed name.
 *
 * @throws {LuaGslbSwitchError} `managed_by_gslb`.
 */
export function withZoneWithoutGslb<T>(
  server: Server,
  zoneName: string,
  action: string,
  write: () => Promise<T>,
): Promise<T> {
  const scope = horizonScopeFor(server);
  return withLuaGslbZoneLock(scope, zoneName, async () => {
    const rows = await listLuaGslbRecordsForZone(scope, zoneName);
    if (rows.length > 0) {
      const names = rows.map((row) => row.name).join(", ");
      throw managed(`GSLB is on for ${names}. Switch it off before ${action}.`);
    }
    return write();
  });
}

/** Before deleting a server or changing its group. @throws {ConflictError} */
export async function assertServerMayLeave(server: Server): Promise<void> {
  const message = backendRemovalBlocker("server", await listLuaGslbRecordsStrandedBy(server));
  if (message) throw new ConflictError(message, { code: "managed_by_gslb" });
}

/** Before deleting a group. @throws {ConflictError} */
export async function assertGroupHasNoGslb(clusterId: string): Promise<void> {
  const message = backendRemovalBlocker("group", await listLuaGslbRecordsForScope({ clusterId }));
  if (message) throw new ConflictError(message, { code: "managed_by_gslb" });
}
