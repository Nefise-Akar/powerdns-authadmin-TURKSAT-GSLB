/**
 * lib/db/schema-sqlite/zone-favorites.ts - SQLite mirror of
 * `../schema/zone-favorites.ts`. See the PG schema for the design notes.
 */

import { sql } from "drizzle-orm";
import { check, index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { pdnsClusters } from "./pdns-clusters";
import { pdnsServers } from "./pdns-servers";
import { users } from "./users";
import { pk, timestamps } from "./_helpers";

export const zoneFavorites = sqliteTable(
  "zone_favorites",
  {
    id: pk(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id").references(() => pdnsServers.id, { onDelete: "cascade" }),
    clusterId: text("cluster_id").references(() => pdnsClusters.id, { onDelete: "cascade" }),
    zoneName: text("zone_name").notNull(),
    ...timestamps(),
  },
  (t) => ({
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
