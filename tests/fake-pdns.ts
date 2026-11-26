/**
 * tests/fake-pdns.ts
 *
 * Shared fixtures for the GSLB route tests: an in-memory PowerDNS behind the
 * `PdnsClient` methods those routes use, and a real SQLite database built from
 * the shipped migrations.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe } from "vitest";
import type { ZoneRRset } from "@/lib/lua-gslb/rrsets";
import type { ZoneRRsetPatchBody } from "@/lib/pdns/rrsets";

export interface FakeZone {
  kind: string;
  rrsets: ZoneRRset[];
}

/** One daemon. Records every mutating call in `writes`. */
export class FakeDaemon {
  zones = new Map<string, FakeZone>();
  version = "5.1.5";
  config: Record<string, string> = {
    "enable-lua-records": "yes",
    "enable-lua-record-updates": "yes",
  };
  writes: Array<{ method: string; zone: string; body?: unknown }> = [];

  zone(name: string): FakeZone {
    const zone = this.zones.get(name);
    if (!zone) throw new Error(`fake daemon has no zone ${name}`);
    return zone;
  }

  types(zoneName: string, name: string): string[] {
    return this.zone(zoneName)
      .rrsets.filter((rr) => rr.name === name)
      .map((rr) => rr.type)
      .sort();
  }

  readonly client = {
    supports: () => false,
    serverInfo: () => Promise.resolve({ version: this.version }),
    getConfig: () =>
      Promise.resolve(Object.entries(this.config).map(([name, value]) => ({ name, value }))),
    listZoneMetadata: () => Promise.resolve([]),
    listZones: () =>
      Promise.resolve([...this.zones].map(([name, zone]) => ({ id: name, name, kind: zone.kind }))),
    getZone: async (name: string) => {
      const { PdnsNotFoundError } = await import("@/lib/pdns/errors");
      const zone = this.zones.get(name);
      if (!zone) throw new PdnsNotFoundError("Not Found", { status: 404 });
      return structuredClone({ id: name, name, ...zone });
    },
    patchZone: (name: string, body: ZoneRRsetPatchBody) => {
      this.writes.push({ method: "patchZone", zone: name, body: structuredClone(body) });
      const zone = this.zone(name);
      for (const patch of body.rrsets) {
        zone.rrsets = zone.rrsets.filter(
          (rr) => !(rr.name === patch.name && rr.type === patch.type),
        );
        if (patch.changetype === "REPLACE") {
          zone.rrsets.push({
            name: patch.name,
            type: patch.type,
            ttl: patch.ttl!,
            records: structuredClone(patch.records!),
            comments: structuredClone(patch.comments ?? []),
          });
        }
      }
      return Promise.resolve();
    },
    deleteZone: (name: string) => {
      this.writes.push({ method: "deleteZone", zone: name });
      this.zones.delete(name);
      return Promise.resolve();
    },
    createZone: (input: { name: string; kind: string; rrsets?: ZoneRRsetPatchBody["rrsets"] }) => {
      this.writes.push({ method: "createZone", zone: input.name, body: structuredClone(input) });
      const zone = { kind: input.kind, rrsets: [] as ZoneRRset[] };
      this.zones.set(input.name, zone);
      return Promise.resolve({ id: input.name, name: input.name, ...zone });
    },
    updateZoneSettings: (name: string, patch: { kind?: string }) => {
      this.writes.push({ method: "updateZoneSettings", zone: name, body: patch });
      if (patch.kind) this.zone(name).kind = patch.kind;
      return Promise.resolve();
    },
    notifyZone: () => Promise.resolve(),
  };
}

// Same guard as the repository tests: skip when the native addon doesn't match Node.
function sqliteAddonLoads(): boolean {
  try {
    new Database(":memory:").close();
    return true;
  } catch {
    return false;
  }
}
export const describeDb = sqliteAddonLoads() ? describe : describe.skip;

export interface TestDatabase {
  handle: Database.Database;
  addServer(slug: string, options?: { clusterId?: string; isDefault?: boolean }): string;
  addCluster(slug: string): string;
  addUser(email: string): string;
  close(): void;
}

/** Create the database and point `DATABASE_URL` at it. Import app code afterwards. */
export function createTestDatabase(): TestDatabase {
  const directory = mkdtempSync(join(tmpdir(), "pda-lua-gslb-route-"));
  const file = join(directory, "test.db");
  const handle = new Database(file);
  handle.pragma("foreign_keys = ON");
  migrate(drizzle(handle), { migrationsFolder: "drizzle-sqlite" });
  process.env["DATABASE_URL"] = `file:${file}`;

  const insert = (sql: string, ...args: unknown[]): string => {
    const id = crypto.randomUUID();
    handle.prepare(sql).run(id, ...args, Date.now(), Date.now());
    return id;
  };

  return {
    handle,
    addServer: (slug, options = {}) =>
      insert(
        `INSERT INTO pdns_servers
           (id, slug, name, base_url, api_key_encrypted, cluster_id, is_default, created_at, updated_at)
         VALUES (?, ?, ?, 'http://pdns:8081', 'x', ?, ?, ?, ?)`,
        slug,
        slug,
        options.clusterId ?? null,
        options.isDefault ? 1 : 0,
      ),
    addCluster: (slug) =>
      insert(
        `INSERT INTO pdns_clusters (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        slug,
        slug,
      ),
    addUser: (email) =>
      insert(
        `INSERT INTO users (id, email, failed_login_count, password_hash_updated_at, created_at, updated_at)
         VALUES (?, ?, 0, 0, ?, ?)`,
        email,
      ),
    close: () => {
      handle.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
