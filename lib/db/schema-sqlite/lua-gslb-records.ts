/**
 * lib/db/schema-sqlite/lua-gslb-records.ts - SQLite mirror of
 * `../schema/lua-gslb-records.ts`. See the PG schema for the design notes.
 */

import { sql } from "drizzle-orm";
import { check, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
  LuaGslbRecordState,
  LuaGslbSettings,
  LuaGslbSnapshotRRset,
} from "@/lib/lua-gslb/types";
import { pdnsClusters } from "./pdns-clusters";
import { pdnsServers } from "./pdns-servers";
import { users } from "./users";
import { pk, timestamps } from "./_helpers";

export const luaGslbRecords = sqliteTable(
  "lua_gslb_records",
  {
    id: pk(),
    serverId: text("server_id").references(() => pdnsServers.id, { onDelete: "restrict" }),
    clusterId: text("cluster_id").references(() => pdnsClusters.id, { onDelete: "restrict" }),
    zoneName: text("zone_name").notNull(),
    name: text("name").notNull(),
    settings: text("settings", { mode: "json" }).$type<LuaGslbSettings>().notNull(),
    pendingSettings: text("pending_settings", { mode: "json" }).$type<LuaGslbSettings | null>(),
    snapshot: text("snapshot", { mode: "json" }).$type<LuaGslbSnapshotRRset[]>().notNull(),
    state: text("state").$type<LuaGslbRecordState>().notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => ({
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
