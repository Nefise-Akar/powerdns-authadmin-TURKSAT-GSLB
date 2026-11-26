/**
 * lib/lua-gslb/lock.ts
 *
 * The per-zone lock a GSLB switch and the record paths it guards share, so that
 * "is this name managed?" and the write that follows cannot be split by a
 * switch (ADR-0026).
 *
 * The key is deliberately not a backend id: the PowerDNS HTTP layer already
 * takes `withBackendLock` under that id for every write, so reusing it would
 * deadlock.
 */

import "server-only";
import type { HorizonScope } from "@/lib/db/repositories/zone-horizons";
import { withSharedLock } from "@/lib/shared-lock";

export function luaGslbLockKey(scope: HorizonScope, zoneName: string): string {
  const owner = "serverId" in scope ? `server:${scope.serverId}` : `cluster:${scope.clusterId}`;
  return `lua-gslb:${owner}:${zoneName}`;
}

/** Run `fn` while no other GSLB switch or guarded write runs on this zone. */
export function withLuaGslbZoneLock<T>(
  scope: HorizonScope,
  zoneName: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withSharedLock(luaGslbLockKey(scope, zoneName), fn);
}
