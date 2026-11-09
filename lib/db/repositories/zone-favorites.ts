/**
 * lib/db/repositories/zone-favorites.ts
 *
 * Read + write path for `zone_favorites` - a user's starred zones. Scopes and
 * lookup keys are the ones `zone_horizons` uses, so the zones list can index
 * both the same way.
 */

import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { zoneFavorites } from "@/lib/db/schema";
import { horizonKey, type HorizonScope } from "./zone-horizons";

/** Every zone this user starred, as {@link horizonKey} strings. */
export async function loadZoneFavoriteKeys(userId: string): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({
      serverId: zoneFavorites.serverId,
      clusterId: zoneFavorites.clusterId,
      zoneName: zoneFavorites.zoneName,
    })
    .from(zoneFavorites)
    .where(eq(zoneFavorites.userId, userId));
  const keys = new Set<string>();
  for (const r of rows) {
    if (r.serverId) keys.add(horizonKey({ serverId: r.serverId }, r.zoneName));
    else if (r.clusterId) keys.add(horizonKey({ clusterId: r.clusterId }, r.zoneName));
  }
  return keys;
}

function scopeCondition(scope: HorizonScope) {
  return "serverId" in scope
    ? and(eq(zoneFavorites.serverId, scope.serverId), isNull(zoneFavorites.clusterId))
    : and(eq(zoneFavorites.clusterId, scope.clusterId), isNull(zoneFavorites.serverId));
}

/**
 * Star or unstar a zone for one user. Returns whether anything changed, so the
 * caller only audits real changes.
 */
export async function setZoneFavorite(input: {
  userId: string;
  scope: HorizonScope;
  zoneName: string;
  favorite: boolean;
}): Promise<boolean> {
  const where = and(
    eq(zoneFavorites.userId, input.userId),
    scopeCondition(input.scope),
    eq(zoneFavorites.zoneName, input.zoneName),
  );
  const existing = await db
    .select({ id: zoneFavorites.id })
    .from(zoneFavorites)
    .where(where)
    .limit(1);
  if (input.favorite === existing.length > 0) return false;
  if (!input.favorite) {
    await db.delete(zoneFavorites).where(where);
    return true;
  }
  // A concurrent star of the same zone hits the partial unique index; the
  // outcome is the same row, so ignore the conflict.
  await db
    .insert(zoneFavorites)
    .values({
      userId: input.userId,
      serverId: "serverId" in input.scope ? input.scope.serverId : null,
      clusterId: "clusterId" in input.scope ? input.scope.clusterId : null,
      zoneName: input.zoneName,
    })
    .onConflictDoNothing();
  return true;
}
