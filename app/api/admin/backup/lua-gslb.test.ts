/**
 * The GSLB table in a backup, over a real SQLite database: export, lose the
 * rows, restore them, and survive rows that point at things that are gone.
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createTestDatabase, describeDb, type TestDatabase } from "@/tests/fake-pdns";

const state = vi.hoisted((): { userId: string } => ({ userId: "" }));

vi.mock("next/headers", () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock("@/lib/auth/require-user", () => ({
  requireUser: () =>
    Promise.resolve({
      user: { id: state.userId },
      globalPermissions: new Set(["system.backup"]),
    }),
}));
vi.mock("@/lib/auth/csrf", () => ({ requireCsrf: () => Promise.resolve() }));
vi.mock("@/lib/realtime/event-bus", () => ({ publishAuditEvent: vi.fn() }));

interface Bundle {
  tables: { lua_gslb_records: Array<Record<string, unknown>> } & Record<string, unknown[]>;
}

describeDb("backup of lua_gslb_records", () => {
  let database: TestDatabase;
  let serverId: string;

  const rows = () =>
    database.handle.prepare("SELECT * FROM lua_gslb_records ORDER BY name").all() as Array<
      Record<string, unknown>
    >;

  async function exportBundle(): Promise<Bundle> {
    const { GET } = await import("./export/route");
    return (await (await GET()).json()) as Bundle;
  }

  async function restore(bundle: unknown) {
    const { POST } = await import("./restore/route");
    const response = await POST(
      new Request("http://panel/restore", { method: "POST", body: JSON.stringify(bundle) }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      counts: Record<string, { inserted: number; skipped: number; failed: number }>;
    };
  }

  beforeAll(() => {
    database = createTestDatabase();
    state.userId = database.addUser("admin@example.com");
    serverId = database.addServer("main");
    const insert = database.handle.prepare(
      `INSERT INTO lua_gslb_records
         (id, server_id, zone_name, name, settings, snapshot, state, created_by, created_at, updated_at)
       VALUES (?, ?, 'example.com.', ?, ?, ?, 'active', ?, 1700000000000, 1700000000000)`,
    );
    for (const name of ["a.example.com.", "b.example.com."]) {
      insert.run(
        crypto.randomUUID(),
        serverId,
        name,
        JSON.stringify({ ttl: 30, config: { groups: [["10.0.0.1"]] } }),
        JSON.stringify([{ type: "A", ttl: 300, records: [{ content: "192.0.2.1" }] }]),
        state.userId,
      );
    }
    vi.resetModules();
  });

  afterAll(() => database.close());

  it("round-trips the rows exactly, and skips them when already present", async () => {
    const before = rows();
    const bundle = await exportBundle();
    expect(bundle.tables.lua_gslb_records).toHaveLength(2);
    expect((await restore(bundle)).counts["lua_gslb_records"]).toMatchObject({ skipped: 2 });

    database.handle.exec("DELETE FROM lua_gslb_records");
    expect((await restore(bundle)).counts["lua_gslb_records"]).toMatchObject({ inserted: 2 });
    expect(rows()).toEqual(before);
  });

  it("keeps a row whose author is unknown and fails only the one without a backend", async () => {
    const bundle = await exportBundle();
    database.handle.exec("DELETE FROM lua_gslb_records");
    const [first, second] = bundle.tables.lua_gslb_records;
    first!["createdBy"] = "00000000-0000-4000-8000-00000000dead";
    second!["serverId"] = "00000000-0000-4000-8000-00000000beef";

    const result = await restore(bundle);
    expect(result.counts["lua_gslb_records"]).toMatchObject({ inserted: 1, failed: 1 });
    expect(rows()).toMatchObject([{ created_by: null, server_id: serverId }]);
  });

  it("accepts a bundle from before the table existed", async () => {
    const bundle = await exportBundle();
    delete (bundle.tables as Record<string, unknown>)["lua_gslb_records"];
    expect((await restore(bundle)).counts["lua_gslb_records"]).toBeUndefined();
  });
});
