/**
 * lib/db/schema/zone-favorites.ts
 *
 * Per-user starred zones: the zones list shows a user's starred zones first.
 * A personal preference, not shared and not an access grant.
 *
 * Keyed like `zone_horizons` - a zone on a standalone server or on a cluster
 * (exactly one of the two, CHECK-enforced), by canonical zone name, because the
 * zones list shows one row per (backend, zone) and a cluster's peers rotate per
 * request. Not a foreign key to the zone: PowerDNS owns zone identity, so a
 * star can outlive a deleted zone and simply matches nothing.
 */

import { sql } from "drizzle-orm";
import { check, index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { pdnsClusters } from "./pdns-clusters";
import { pdnsServers } from "./pdns-servers";
import { users } from "./users";
import { pk, timestamps } from "./_helpers";

export const zoneFavorites = pgTable(
  "zone_favorites",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    serverId: uuid("server_id").references(() => pdnsServers.id, { onDelete: "cascade" }),
    clusterId: uuid("cluster_id").references(() => pdnsClusters.id, { onDelete: "cascade" }),
    /** Canonical zone name (lowercase, trailing dot). */
    zoneName: text("zone_name").notNull(),
    ...timestamps(),
  },
  (t) => ({
    // Partial uniques: a composite unique over a nullable column doesn't
    // constrain the rows we care about (see `zone_horizons`).
    serverUniq: uniqueIndex("zone_favorites_server_unique_idx")
      .on(t.userId, t.serverId, t.zoneName)
      .where(sql`${t.serverId} IS NOT NULL`),
    clusterUniq: uniqueIndex("zone_favorites_cluster_unique_idx")
      .on(t.userId, t.clusterId, t.zoneName)
      .where(sql`${t.clusterId} IS NOT NULL`),
    userIdx: index("zone_favorites_user_idx").on(t.userId),
    scopeCheck: check(
      "zone_favorites_scope_check",
      sql`(${t.serverId} IS NULL) <> (${t.clusterId} IS NULL)`,
    ),
  }),
);

export type ZoneFavoriteRow = typeof zoneFavorites.$inferSelect;
export type NewZoneFavoriteRow = typeof zoneFavorites.$inferInsert;
