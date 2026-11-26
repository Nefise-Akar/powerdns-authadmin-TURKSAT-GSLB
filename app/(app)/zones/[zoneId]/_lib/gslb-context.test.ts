/**
 * The zone page's GSLB loader over a real SQLite database.
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { rrsetHash } from "@/lib/pdns/rrset-hash";
import { createTestDatabase, describeDb, type TestDatabase } from "@/tests/fake-pdns";

import type * as Loader from "./gslb-context";

const zone = {
  name: "example.com.",
  kind: "Master",
  rrsets: [
    { name: "www.example.com.", type: "A", ttl: 300, records: [{ content: "192.0.2.1" }] },
    { name: "www.example.com.", type: "TXT", ttl: 60, records: [{ content: '"x"' }] },
  ],
};

describeDb("loadGslbContext", () => {
  let database: TestDatabase;
  let loader: typeof Loader;
  let serverId: string;

  const server = () => ({
    id: serverId,
    slug: "main",
    clusterId: null,
    writeMode: "auto" as const,
    versionCache: { version: "5.1.5" },
    capabilities: null,
  });
  const load = (canManage: boolean) =>
    loader.loadGslbContext({
      server: server() as unknown as Parameters<typeof Loader.loadGslbContext>[0]["server"],
      zone,
      canManage,
    });

  beforeAll(async () => {
    database = createTestDatabase();
    serverId = database.addServer("main");
    database.handle
      .prepare(
        `INSERT INTO lua_gslb_records
           (id, server_id, zone_name, name, settings, snapshot, state, created_at, updated_at)
         VALUES ('r1', ?, 'example.com.', 'api.example.com.', ?, ?, 'active', 0, 0)`,
      )
      .run(
        serverId,
        JSON.stringify({ ttl: 30, config: { groups: [["10.0.0.1"]] } }),
        JSON.stringify([
          { type: "A", ttl: 5, records: [{ content: "192.0.2.9" }], comments: [{}] },
        ]),
      );
    vi.resetModules();
    loader = await import("./gslb-context");
  });

  afterAll(() => database.close());

  it("gives a manager the rows, capability and address hashes", async () => {
    const context = await load(true);
    expect(context.records).toEqual([
      {
        name: "api.example.com.",
        state: "active",
        ttl: 30,
        config: { groups: [["10.0.0.1"]] },
        snapshot: [{ type: "A", ttl: 5, records: [{ content: "192.0.2.9" }] }],
      },
    ]);
    expect(context.capability).toEqual({ available: true, reason: null });
    expect(context.addressHashes).toEqual({
      "www.example.com.": [{ type: "A", hash: rrsetHash(zone.rrsets[0]!) }],
    });
  });

  it("gives a reader the rows only", async () => {
    const context = await load(false);
    expect(context.records).toHaveLength(1);
    expect(context.capability).toBeNull();
    expect(context.addressHashes).toEqual({});
  });
});
