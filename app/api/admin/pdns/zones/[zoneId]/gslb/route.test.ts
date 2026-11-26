/**
 * The GSLB routes over a real SQLite database and an in-memory PowerDNS:
 * authorization, request shapes, error codes, capability, audit rows.
 */

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createTestDatabase, describeDb, FakeDaemon, type TestDatabase } from "@/tests/fake-pdns";

import type * as Route from "./route";

const state = vi.hoisted((): { auth: unknown; daemons: Map<string, unknown> } => ({
  auth: null,
  daemons: new Map(),
}));

vi.mock("next/headers", () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock("@/lib/auth/require-user", () => ({
  requireUser: async () => {
    const { UnauthorizedError } = await import("@/lib/errors");
    if (!state.auth) throw new UnauthorizedError("Sign-in required.");
    return state.auth;
  },
}));
vi.mock("@/lib/auth/csrf", () => ({ requireCsrf: () => Promise.resolve() }));
vi.mock("@/lib/realtime/backend-gateway", () => ({
  getBackendGateway: (server: { slug: string }) =>
    (state.daemons.get(server.slug) as FakeDaemon).client,
}));
vi.mock("@/lib/realtime/event-bus", () => ({
  publishZoneEvent: vi.fn(),
  publishAuditEvent: vi.fn(),
}));
vi.mock("@/lib/realtime/zone-poller", () => ({ scheduleImmediatePoll: vi.fn() }));
vi.mock("@/app/api/admin/pdns/auto-ptr/_scan", () => ({ invalidateFleetScan: vi.fn() }));

const ZONE = "example.com.";
const NAME = "www.example.com.";

const config = {
  check: { type: "http", scheme: "http", path: "/health" },
  groups: [["10.0.0.1"]],
  selector: "all",
  backupSelector: "all",
};

describeDb("GSLB routes", () => {
  let database: TestDatabase;
  let route: typeof Route;
  let userId: string;
  let main: FakeDaemon;
  let primary: FakeDaemon;
  let secondary: FakeDaemon;

  const context = { params: Promise.resolve({ zoneId: ZONE }) };

  function signIn(...permissions: string[]) {
    state.auth = {
      user: { id: userId, email: "op@example.com" },
      globalPermissions: new Set(permissions),
      zoneGrants: [],
      zoneScopedPermissions: new Map(),
    };
  }
  const ALL = ["zone.read", "record.read", "record.create", "record.update", "record.delete"];

  function call(method: "POST" | "PATCH", body: unknown) {
    const request = new Request("http://panel/gslb", { method, body: JSON.stringify(body) });
    return route[method](request, context);
  }
  const get = (query = "") => route.GET(new Request(`http://panel/gslb?${query}`), context);
  const remove = (query: string) =>
    route.DELETE(new Request(`http://panel/gslb?${query}`, { method: "DELETE" }), context);

  async function failure(response: Response) {
    const body = (await response.json()) as { error: string; details?: { code?: string } };
    return { status: response.status, code: body.details?.code, error: body.error };
  }

  const audits = () =>
    (
      database.handle.prepare("SELECT action FROM audit_log ORDER BY id").all() as Array<{
        action: string;
      }>
    ).map((row) => row.action);
  const rowCount = () =>
    (database.handle.prepare("SELECT COUNT(*) AS n FROM lua_gslb_records").get() as { n: number })
      .n;

  beforeAll(async () => {
    database = createTestDatabase();
    userId = database.addUser("op@example.com");
    database.addServer("main", { isDefault: true });
    const clusterId = database.addCluster("pair");
    database.addServer("primary", { clusterId });
    database.addServer("secondary", { clusterId });
    vi.resetModules();
    route = await import("./route");
  });

  afterAll(() => database.close());

  beforeEach(() => {
    database.handle.exec("DELETE FROM lua_gslb_records; DELETE FROM audit_log;");
    main = new FakeDaemon();
    primary = new FakeDaemon();
    secondary = new FakeDaemon();
    for (const [slug, daemon] of Object.entries({ main, primary, secondary })) {
      daemon.zones.set(ZONE, {
        kind: slug === "secondary" ? "Slave" : "Master",
        rrsets: [{ name: NAME, type: "A", ttl: 300, records: [{ content: "192.0.2.1" }] }],
      });
      state.daemons.set(slug, daemon);
    }
    signIn(...ALL);
  });

  it("switches on, lists, changes and switches off", async () => {
    const created = await call("POST", { name: "www", config });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      ok: true,
      record: {
        name: NAME,
        state: "active",
        ttl: 30,
        config: { check: { host: "www.example.com" } },
        snapshot: [{ type: "A", ttl: 300, records: [{ content: "192.0.2.1" }] }],
      },
    });
    expect(main.types(ZONE, NAME)).toEqual(["LUA"]);

    const listed = (await (await get()).json()) as { records: Array<{ name: string }> };
    expect(listed.records.map((r) => r.name)).toEqual([NAME]);

    const updated = await call("PATCH", { name: NAME, ttl: 60, config });
    expect(updated.status).toBe(200);
    expect(main.zone(ZONE).rrsets[0]!.ttl).toBe(60);

    const removed = await remove(`name=${NAME}`);
    expect(await removed.json()).toEqual({ ok: true, restored: true });
    expect(main.types(ZONE, NAME)).toEqual(["A"]);
    expect(rowCount()).toBe(0);

    expect(audits()).toEqual(
      expect.arrayContaining([
        "lua-gslb.enable",
        "lua-gslb.update",
        "lua-gslb.disable",
        "record.create",
        "record.delete",
        "record.update",
      ]),
    );
  });

  it("answers 401 before validating, and needs all three record permissions", async () => {
    state.auth = null;
    expect((await call("POST", { nonsense: true })).status).toBe(401);

    signIn("record.create", "record.update");
    const denied = await failure(await call("POST", { name: "www", config }));
    expect(denied).toMatchObject({
      status: 403,
      error: expect.stringContaining("record.delete") as string,
    });

    signIn("record.read");
    expect((await get()).status).toBe(403);
    expect(main.writes).toEqual([]);
  });

  it.each([
    [{ name: "www" }, "invalid_config"],
    [{ name: "www", config: { ...config, selector: "pickclosest" } }, "invalid_config"],
    [{ name: "www", config, ttl: 1 }, "invalid_config"],
    [{ name: "www", config, surprise: 1 }, "invalid_config"],
  ])("rejects %o with 400", async (body, code) => {
    expect(await failure(await call("POST", body))).toMatchObject({ status: 400, code });
    expect(main.writes).toEqual([]);
  });

  it("reports the validation errors", async () => {
    const response = await call("POST", {
      name: "www",
      config: { ...config, groups: [["127.0.0.1"]] },
    });
    expect(await response.json()).toMatchObject({
      details: { errors: [{ path: "groups[0][0]", code: "forbidden_address" }] },
    });
  });

  it.each([
    ["an old version", () => (main.version = "5.0.3")],
    ["Lua disabled", () => (main.config["enable-lua-records"] = "no")],
    ["Lua updates locked", () => (main.config["enable-lua-record-updates"] = "no")],
  ])("refuses %s", async (_label, arrange) => {
    arrange();
    expect(await failure(await call("POST", { name: "www", config }))).toMatchObject({
      status: 409,
      code: "server_unsupported",
    });
    expect(rowCount()).toBe(0);
  });

  it("checks every member of a group, secondaries included", async () => {
    secondary.version = "4.9.0";
    const refused = await failure(
      await call("POST", { serverSlug: "primary", name: "www", config }),
    );
    expect(refused).toMatchObject({ status: 409, code: "server_unsupported" });
    expect(refused.error).toContain("secondary");

    secondary.version = "5.1.5";
    expect((await call("POST", { serverSlug: "primary", name: "www", config })).status).toBe(201);
  });

  it("ignores a group member that does not host the zone", async () => {
    secondary.version = "4.9.0";
    secondary.zones.clear();
    expect((await call("POST", { serverSlug: "primary", name: "www", config })).status).toBe(201);
  });

  it("returns the 502 message itself when PowerDNS does not confirm", async () => {
    const { PdnsUpstreamError } = await import("@/lib/pdns/errors");
    const patch = vi
      .spyOn(main.client, "patchZone")
      .mockRejectedValue(new PdnsUpstreamError("timeout", { status: 0 }));
    const response = await failure(await call("POST", { name: "www", config }));
    expect(response).toMatchObject({ status: 502, code: "pdns_state_unknown" });
    expect(response.error).toContain("did not confirm");
    expect(rowCount()).toBe(1);
    patch.mockRestore();
  });

  it("answers 404 for a name that is not managed", async () => {
    expect(await failure(await call("PATCH", { name: "www", config }))).toMatchObject({
      status: 404,
      code: "not_enabled",
    });
    expect((await remove("name=www")).status).toBe(404);
  });

  it("forgets a record without touching PowerDNS", async () => {
    await call("POST", { name: "www", config });
    main.zones.clear();
    expect(await failure(await remove(`name=${NAME}`))).toMatchObject({
      status: 404,
      code: "zone_not_found",
    });
    main.writes.length = 0;
    expect((await remove(`name=${NAME}&forget=true`)).status).toBe(200);
    expect(main.writes).toEqual([]);
    expect(rowCount()).toBe(0);
    expect(audits()).toContain("lua-gslb.forget");
  });

  it("needs force to overwrite outside changes", async () => {
    await call("POST", { name: "www", config });
    main.zone(ZONE).rrsets.push({
      name: NAME,
      type: "A",
      ttl: 5,
      records: [{ content: "198.51.100.1" }],
    });
    expect(await failure(await remove(`name=${NAME}`))).toMatchObject({
      status: 409,
      code: "changed_outside",
    });
    expect((await remove(`name=${NAME}&force=true`)).status).toBe(200);
    expect(main.zone(ZONE).rrsets[0]!.records).toEqual([{ content: "192.0.2.1" }]);
  });

  it("tells the list view why a backend cannot take GSLB", async () => {
    const capability = async () =>
      ((await (await get()).json()) as { capability: unknown }).capability;
    expect(await capability()).toMatchObject({
      available: false,
      reason: expect.stringContaining("not been probed") as string,
    });
    database.handle
      .prepare("UPDATE pdns_servers SET version_cache = ? WHERE slug = 'main'")
      .run(JSON.stringify({ version: "5.1.5" }));
    expect(await capability()).toEqual({ available: true, reason: null });
    database.handle.exec("UPDATE pdns_servers SET version_cache = NULL");
  });
});
