/**
 * lib/db/schema/lua-gslb-records.ts
 *
 * One row per name whose addresses GSLB manages with a PowerDNS LUA RRset
 * (ADR-0026). The row holds the settings the record was generated from - the
 * LUA text is never read back - and the snapshot of the A/AAAA RRsets that
 * switching GSLB off writes back.
 *
 * Scoped like `zone_horizons`: a standalone server or a cluster, exactly one of
 * the two (CHECK). The foreign keys are `restrict`, not cascade: the snapshot
 * is the only copy of the original records, so deleting a backend must not take
 * it along silently.
 *
 * `zone_name` and `name` are canonical (lowercase, trailing dot).
 */

import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  LuaGslbRecordState,
  LuaGslbSettings,
  LuaGslbSnapshotRRset,
} from "@/lib/lua-gslb/types";
import { pdnsClusters } from "./pdns-clusters";
import { pdnsServers } from "./pdns-servers";
import { users } from "./users";
import { pk, timestamps } from "./_helpers";

export const luaGslbRecords = pgTable(
  "lua_gslb_records",
  {
    id: pk(),
    serverId: uuid("server_id").references(() => pdnsServers.id, { onDelete: "restrict" }),
    clusterId: uuid("cluster_id").references(() => pdnsClusters.id, { onDelete: "restrict" }),
    zoneName: text("zone_name").notNull(),
    name: text("name").notNull(),
    settings: jsonb("settings").$type<LuaGslbSettings>().notNull(),
    /** Settings of an update PowerDNS has not confirmed yet. */
    pendingSettings: jsonb("pending_settings").$type<LuaGslbSettings | null>(),
    /** Written before PowerDNS is touched and never overwritten afterwards. */
    snapshot: jsonb("snapshot").$type<LuaGslbSnapshotRRset[]>().notNull(),
    state: text("state").$type<LuaGslbRecordState>().notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => ({
    // Partial uniques: a composite unique over a nullable column doesn't
    // constrain the rows we care about (see `zone_horizons`).
    serverUniq: uniqueIndex("lua_gslb_records_server_unique_idx")
      .on(t.serverId, t.zoneName, t.name)
      .where(sql`${t.serverId} IS NOT NULL`),
    clusterUniq: uniqueIndex("lua_gslb_records_cluster_unique_idx")
      .on(t.clusterId, t.zoneName, t.name)
      .where(sql`${t.clusterId} IS NOT NULL`),
    scopeCheck: check(
      "lua_gslb_records_scope_check",
      sql`(${t.serverId} IS NULL) <> (${t.clusterId} IS NULL)`,
    ),
    stateCheck: check(
      "lua_gslb_records_state_check",
      sql`${t.state} IN ('enabling', 'active', 'updating', 'disabling')`,
    ),
  }),
);

export type LuaGslbRecordRow = typeof luaGslbRecords.$inferSelect;
export type NewLuaGslbRecordRow = typeof luaGslbRecords.$inferInsert;
