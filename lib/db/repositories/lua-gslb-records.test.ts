/**
 * lib/db/repositories/lua-gslb-records.test.ts
 *
 * The GSLB table against a real SQLite database built from the shipped
 * migrations: scoping, uniqueness, the CHECKs, and the `restrict` foreign keys
 * that keep a backend delete from taking restore snapshots with it.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { LuaGslbSettings, LuaGslbSnapshotRRset } from "@/lib/lua-gslb/types";

import type * as Repository from "./lua-gslb-records";

// Same guard as users.test.ts: skip when the native addon doesn't match Node.
function sqliteAddonLoads(): boolean {
  try {
    new Database(":memory:").close();
    return true;
  } catch {
    return false;
  }
}
const describeDb = sqliteAddonLoads() ? describe : describe.skip;

const settings: LuaGslbSettings = {
  ttl: 30,
  config: {
    check: { type: "tcp", port: 443 },
    groups: [["10.0.0.1"]],
    selector: "all",
    backupSelector: "all",
  },
};

const snapshot: LuaGslbSnapshotRRset[] = [
  {
    type: "A",
    ttl: 300,
    records: [{ content: "192.0.2.1" }, { content: "192.0.2.2", disabled: true }],
    comments: [{ content: "web", account: "a@example.com", modified_at: 1 }],
  },
];

describeDb("lua gslb records (SQLite)", () => {
  let tempDir: string;
  let handle: Database.Database;
  let repo: typeof Repository;
  let serverId: string;
  let clusterId: string;

  function insert(sql: string, ...args: unknown[]): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    handle.prepare(sql).run(id, ...args, now, now);
    return id;
  }

  const row = (scope: { serverId: string } | { clusterId: string }, name: string) => ({
    ...scope,
    zoneName: "example.com.",
    name,
    settings,
    snapshot,
    state: "enabling" as const,
  });

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "pda-lua-gslb-test-"));
    const dbFile = join(tempDir, "test.db");
    handle = new Database(dbFile);
    handle.pragma("foreign_keys = ON");
    migrate(drizzle(handle), { migrationsFolder: "drizzle-sqlite" });

    serverId = insert(
      `INSERT INTO pdns_servers (id, slug, name, base_url, api_key_encrypted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      "standalone",
      "Standalone",
      "http://pdns:8081",
      "x",
    );
    clusterId = insert(
      `INSERT INTO pdns_clusters (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      "pair",
      "Pair",
    );

    process.env["DATABASE_URL"] = `file:${dbFile}`;
    vi.resetModules();
    repo = await import("./lua-gslb-records");
  });

  afterAll(() => {
    handle.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("round-trips settings and the snapshot", async () => {
    const created = await repo.insertLuaGslbRecord(row({ serverId }, "www.example.com."));
    const found = await repo.findLuaGslbRecord({ serverId }, "example.com.", "www.example.com.");
    expect(found).toEqual(created);
    expect(found?.settings).toEqual(settings);
    expect(found?.snapshot).toEqual(snapshot);
    expect(found?.pendingSettings).toBeNull();
    expect(found?.createdAt).toBeInstanceOf(Date);
  });

  it("keeps server and cluster scopes apart and unique", async () => {
    const name = "app.example.com.";
    await repo.insertLuaGslbRecord(row({ serverId }, name));
    await repo.insertLuaGslbRecord(row({ clusterId }, name));
    await expect(repo.insertLuaGslbRecord(row({ serverId }, name))).rejects.toThrow();
    await expect(repo.insertLuaGslbRecord(row({ clusterId }, name))).rejects.toThrow();

    const onCluster = await repo.listLuaGslbRecordsForZone({ clusterId }, "example.com.");
    expect(onCluster.map((r) => r.name)).toEqual([name]);
    expect((await repo.listLuaGslbRecordsForScope({ serverId })).map((r) => r.name)).toContain(
      name,
    );
  });

  it("requires exactly one scope and a known state", async () => {
    const base = row({ serverId }, "bad.example.com.");
    await expect(repo.insertLuaGslbRecord({ ...base, clusterId })).rejects.toThrow();
    await expect(repo.insertLuaGslbRecord({ ...base, serverId: null })).rejects.toThrow();
    await expect(
      repo.insertLuaGslbRecord({ ...base, state: "broken" as unknown as "active" }),
    ).rejects.toThrow();
  });

  it("updates state and settings but leaves the snapshot", async () => {
    const created = await repo.insertLuaGslbRecord(row({ serverId }, "upd.example.com."));
    const pending = { ...settings, ttl: 60 };
    const updated = await repo.updateLuaGslbRecord(created.id, {
      state: "updating",
      pendingSettings: pending,
    });
    expect(updated?.state).toBe("updating");
    expect(updated?.pendingSettings).toEqual(pending);
    expect(updated?.snapshot).toEqual(snapshot);
    expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());

    await repo.deleteLuaGslbRecord(created.id);
    expect(await repo.updateLuaGslbRecord(created.id, { state: "active" })).toBeNull();
  });

  it("lists the rows a departing server would strand", async () => {
    const member = (slug: string) =>
      insert(
        `INSERT INTO pdns_servers (id, slug, name, base_url, api_key_encrypted, cluster_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        slug,
        slug,
        "http://pdns:8081",
        "x",
        clusterId,
      );
    const first = member("first");
    await repo.insertLuaGslbRecord(row({ serverId }, "alone.example.com."));
    await repo.insertLuaGslbRecord(row({ clusterId }, "group.example.com."));

    const names = async (server: { id: string; clusterId: string | null }) =>
      (await repo.listLuaGslbRecordsStrandedBy(server)).map((r) => r.name);
    expect(await names({ id: serverId, clusterId: null })).toContain("alone.example.com.");
    expect(await names({ id: first, clusterId })).toContain("group.example.com.");
    member("second");
    expect(await names({ id: first, clusterId })).toEqual([]);
  });

  it("refuses to delete a backend that still has managed names", async () => {
    await repo.insertLuaGslbRecord(row({ serverId }, "keep.example.com."));
    await repo.insertLuaGslbRecord(row({ clusterId }, "keep.example.com."));
    expect(() => handle.prepare("DELETE FROM pdns_servers WHERE id = ?").run(serverId)).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => handle.prepare("DELETE FROM pdns_clusters WHERE id = ?").run(clusterId)).toThrow(
      /FOREIGN KEY/,
    );
  });
});
