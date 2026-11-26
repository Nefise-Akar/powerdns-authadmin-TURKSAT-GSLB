/**
 * lib/db/repositories/lua-gslb-records.ts
 *
 * Read + write path for `lua_gslb_records` - the names GSLB manages (ADR-0026).
 * Scopes are the ones `zone_horizons` uses: a cluster's peers share one row.
 * Zone and record names arrive canonical; readers trust the columns.
 *
 * Mutations accept a {@link DbExecutor} so a caller can commit them together
 * with their audit rows.
 */

import "server-only";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { db, type DbExecutor } from "@/lib/db";
import {
  luaGslbRecords,
  pdnsServers,
  type LuaGslbRecordRow,
  type NewLuaGslbRecordRow,
} from "@/lib/db/schema";
import type { HorizonScope } from "./zone-horizons";

function scopeCondition(scope: HorizonScope) {
  return "serverId" in scope
    ? and(eq(luaGslbRecords.serverId, scope.serverId), isNull(luaGslbRecords.clusterId))
    : and(eq(luaGslbRecords.clusterId, scope.clusterId), isNull(luaGslbRecords.serverId));
}

export async function findLuaGslbRecord(
  scope: HorizonScope,
  zoneName: string,
  name: string,
): Promise<LuaGslbRecordRow | null> {
  const [row] = await db
    .select()
    .from(luaGslbRecords)
    .where(
      and(
        scopeCondition(scope),
        eq(luaGslbRecords.zoneName, zoneName),
        eq(luaGslbRecords.name, name),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listLuaGslbRecordsForZone(
  scope: HorizonScope,
  zoneName: string,
): Promise<LuaGslbRecordRow[]> {
  return db
    .select()
    .from(luaGslbRecords)
    .where(and(scopeCondition(scope), eq(luaGslbRecords.zoneName, zoneName)))
    .orderBy(asc(luaGslbRecords.name));
}

/** Every managed name on a server or cluster, for the backend delete guards. */
export async function listLuaGslbRecordsForScope(scope: HorizonScope): Promise<LuaGslbRecordRow[]> {
  return db
    .select()
    .from(luaGslbRecords)
    .where(scopeCondition(scope))
    .orderBy(asc(luaGslbRecords.zoneName), asc(luaGslbRecords.name));
}

/**
 * Rows that would lose their backend if `server` were deleted or moved to
 * another group: a standalone server's own rows, or the group's rows when it is
 * the group's last member.
 */
export async function listLuaGslbRecordsStrandedBy(server: {
  id: string;
  clusterId: string | null;
}): Promise<LuaGslbRecordRow[]> {
  if (server.clusterId === null) return listLuaGslbRecordsForScope({ serverId: server.id });
  const others = await db
    .select({ id: pdnsServers.id })
    .from(pdnsServers)
    .where(and(eq(pdnsServers.clusterId, server.clusterId), ne(pdnsServers.id, server.id)))
    .limit(1);
  return others.length > 0 ? [] : listLuaGslbRecordsForScope({ clusterId: server.clusterId });
}

/** @throws on a second row for the same (scope, zone, name). */
export async function insertLuaGslbRecord(
  values: NewLuaGslbRecordRow,
  executor: DbExecutor = db,
): Promise<LuaGslbRecordRow> {
  const [row] = await executor.insert(luaGslbRecords).values(values).returning();
  if (!row) throw new Error("lua_gslb_records insert returned no row.");
  return row;
}

/**
 * Change a row's state or settings. The snapshot is deliberately not updatable:
 * overwriting it would lose the only copy of the original records.
 *
 * @returns null when the row no longer exists.
 */
export async function updateLuaGslbRecord(
  id: string,
  patch: Partial<Pick<NewLuaGslbRecordRow, "settings" | "pendingSettings" | "state" | "updatedBy">>,
  executor: DbExecutor = db,
): Promise<LuaGslbRecordRow | null> {
  const [row] = await executor
    .update(luaGslbRecords)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(luaGslbRecords.id, id))
    .returning();
  return row ?? null;
}

export async function deleteLuaGslbRecord(id: string, executor: DbExecutor = db): Promise<void> {
  await executor.delete(luaGslbRecords).where(eq(luaGslbRecords.id, id));
}
