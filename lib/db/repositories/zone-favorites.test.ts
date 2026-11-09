/**
 * lib/db/repositories/zone-favorites.test.ts
 *
 * Starring and unstarring zones against a real SQLite database built from the
 * shipped migrations: stars are per user and per backend scope, repeats are
 * no-ops, and deleting the user takes their stars with them.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

import type * as FavoritesRepository from "./zone-favorites";
import type * as HorizonsRepository from "./zone-horizons";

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

describeDb("zone favorites (SQLite)", () => {
  let tempDir: string;
  let handle: Database.Database;
  let repo: typeof FavoritesRepository;
  let horizons: typeof HorizonsRepository;
  let alice: string;
  let bob: string;
  let serverId: string;
  let clusterId: string;

  function insert(sql: string, ...args: unknown[]): string {
    const id = crypto.randomUUID();
    const now = Date.now();
    handle.prepare(sql).run(id, ...args, now, now);
    return id;
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "pda-favorites-test-"));
    const dbFile = join(tempDir, "test.db");
    handle = new Database(dbFile);
    handle.pragma("foreign_keys = ON");
    migrate(drizzle(handle), { migrationsFolder: "drizzle-sqlite" });

    const userSql = `INSERT INTO users (id, email, failed_login_count, password_hash_updated_at, created_at, updated_at)
                     VALUES (?, ?, 0, ?, ?, ?)`;
    alice = insert(userSql, "alice@example.com", Date.now());
    bob = insert(userSql, "bob@example.com", Date.now());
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
    repo = await import("./zone-favorites");
    horizons = await import("./zone-horizons");
  });

  afterAll(() => {
    handle.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("stars per user and per backend scope", async () => {
    const zone = "example.com.";
    expect(
      await repo.setZoneFavorite({
        userId: alice,
        scope: { serverId },
        zoneName: zone,
        favorite: true,
      }),
    ).toBe(true);
    expect(
      await repo.setZoneFavorite({
        userId: alice,
        scope: { clusterId },
        zoneName: zone,
        favorite: true,
      }),
    ).toBe(true);

    const keys = await repo.loadZoneFavoriteKeys(alice);
    expect(keys).toEqual(
      new Set([horizons.horizonKey({ serverId }, zone), horizons.horizonKey({ clusterId }, zone)]),
    );
    expect(await repo.loadZoneFavoriteKeys(bob)).toEqual(new Set());
  });

  it("treats repeats as no-ops and unstars", async () => {
    const zone = "repeat.example.";
    const star = (favorite: boolean) =>
      repo.setZoneFavorite({ userId: bob, scope: { serverId }, zoneName: zone, favorite });
    expect(await star(true)).toBe(true);
    expect(await star(true)).toBe(false);
    expect((await repo.loadZoneFavoriteKeys(bob)).size).toBe(1);
    expect(await star(false)).toBe(true);
    expect(await star(false)).toBe(false);
    expect((await repo.loadZoneFavoriteKeys(bob)).size).toBe(0);
  });

  it("drops a user's stars with the user", () => {
    handle.prepare("DELETE FROM users WHERE id = ?").run(alice);
    const left = handle
      .prepare("SELECT COUNT(*) AS n FROM zone_favorites WHERE user_id = ?")
      .get(alice) as { n: number };
    expect(left.n).toBe(0);
  });
});
