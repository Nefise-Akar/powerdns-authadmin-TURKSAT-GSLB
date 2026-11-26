/**
 * Every other write path against a managed name (ADR-0026): RRset PATCH,
 * DynDNS, clone, zone delete and settings, server and group removal.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, describeDb, FakeDaemon, type TestDatabase } from "@/tests/fake-pdns";

const state = vi.hoisted((): { auth: unknown; daemons: Map<string, unknown>; userId: string } => ({
  auth: null,
  daemons: new Map(),
  userId: "",
}));

vi.mock("next/headers", () => ({ headers: () => Promise.resolve(new Headers()) }));
vi.mock("@/lib/auth/require-user", () => ({ requireUser: () => Promise.resolve(state.auth) }));
vi.mock("@/lib/auth/csrf", () => ({ requireCsrf: () => Promise.resolve() }));
vi.mock("@/lib/realtime/backend-gateway", () => ({
  getBackendGateway: (server: { slug: string }) =>
    (state.daemons.get(server.slug) as FakeDaemon).client,
}));
vi.mock("@/lib/realtime/event-bus", () => ({
  publishZoneEvent: vi.fn(),
  publishAuditEvent: vi.fn(),
}));
vi.mock("@/lib/realtime/zone-poller", () => ({
  scheduleImmediatePoll: vi.fn(),
  invalidateBackendObservation: vi.fn(),
}));
vi.mock("@/app/api/admin/pdns/auto-ptr/_scan", () => ({ invalidateFleetScan: vi.fn() }));
// DynDNS authenticates with a token; everything about the token is stubbed.
vi.mock("@/lib/db/repositories/users", () => ({
  findUserByEmail: () => Promise.resolve({ id: state.userId, disabledAt: null }),
}));
vi.mock("@/lib/db/repositories/api-tokens", () => ({
  findApiTokenByPublicPrefix: () =>
    Promise.resolve({ id: "t", userId: state.userId, scopes: [], tokenHash: "" }),
  touchApiTokenLastUsed: () => Promise.resolve(),
}));
vi.mock("@/lib/auth/tokens", () => ({
  parsePresentedToken: () => ({ prefix: "p" }),
  verifyTokenAgainstHash: () => Promise.resolve(true),
}));
vi.mock("@/lib/db/repositories/roles", () => ({
  loadUserAssignmentsForAbility: () => Promise.resolve([]),
}));
vi.mock("@/lib/db/repositories/zone-grants", () => ({
  listGrantsForUser: () => Promise.resolve([]),
  mapServersToClusterPeers: () => Promise.resolve(new Map()),
}));
vi.mock("@/lib/rbac/zone-permissions", () => ({
  canActOnZone: () => true,
  expandGrantsAcrossClusters: () => [],
  zoneScopedPermissionsOf: () => new Map(),
}));

const ZONE = "example.com.";
const NAME = "www.sub.example.com.";

describeDb("GSLB guards on other write paths", () => {
  let database: TestDatabase;
  let main: FakeDaemon;
  let mainId: string;
  let clusterId: string;
  let memberId: string;

  const zoneParams = { params: Promise.resolve({ zoneId: ZONE }) };
  const byId = (id: string) => ({ params: Promise.resolve({ id }) });
  const request = (method: string, body?: unknown, query = "") =>
    new Request(`http://panel/api?${query}`, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  function manage(scope: "server" | "cluster", name = NAME) {
    const snapshot = [{ type: "A", ttl: 300, records: [{ content: "192.0.2.1" }], comments: [] }];
    database.handle
      .prepare(
        `INSERT INTO lua_gslb_records
           (id, server_id, cluster_id, zone_name, name, settings, snapshot, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{"ttl":30}', ?, 'active', 0, 0)`,
      )
      .run(
        crypto.randomUUID(),
        scope === "server" ? mainId : null,
        scope === "cluster" ? clusterId : null,
        ZONE,
        name,
        JSON.stringify(snapshot),
      );
  }

  async function expectManaged(response: Response) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ details: { code: "managed_by_gslb" } });
  }

  beforeAll(() => {
    database = createTestDatabase();
    state.userId = database.addUser("op@example.com");
    mainId = database.addServer("main", { isDefault: true });
    clusterId = database.addCluster("pair");
    memberId = database.addServer("member", { clusterId });
    state.auth = {
      user: { id: state.userId, email: "op@example.com" },
      globalPermissions: new Set<string>(),
      zoneGrants: [],
      zoneScopedPermissions: new Map(),
    };
    vi.resetModules();
  });

  afterAll(() => database.close());

  beforeEach(() => {
    database.handle.exec("DELETE FROM lua_gslb_records;");
    main = new FakeDaemon();
    main.zones.set(ZONE, {
      kind: "Master",
      rrsets: [{ name: NAME, type: "LUA", ttl: 30, records: [{ content: 'A "x"' }] }],
    });
    state.daemons.set("main", main);
    state.daemons.set("member", main);
  });

  describe("RRset PATCH", () => {
    async function patch(change: Record<string, unknown>) {
      const { PATCH } = await import("../rrsets/route");
      return PATCH(request("PATCH", { serverSlug: "main", changes: [change] }), zoneParams);
    }
    const upsert = (name: string, type: string, content: string) => ({
      kind: "upsert",
      name,
      type,
      ttl: 60,
      records: [{ content }],
      ptr: false,
    });

    it.each([
      upsert(NAME, "A", "192.0.2.9"),
      upsert("www.sub", "CNAME", "x.example.net."),
      { kind: "delete", name: NAME, type: "LUA" },
      upsert("sub", "NS", "ns1.example.net."),
    ])("refuses %o", async (change) => {
      manage("server");
      await expectManaged(await patch(change));
      expect(main.writes).toEqual([]);
    });

    it("allows the apex NS while GSLB is on at the apex, not an apex address", async () => {
      manage("server", ZONE);
      const ns = await patch(upsert(ZONE, "NS", "ns2.example.net."));
      expect(ns.status).toBe(200);
      expect(main.writes.map((w) => w.method)).toEqual(["patchZone"]);
      await expectManaged(await patch(upsert(ZONE, "A", "192.0.2.9")));
      expect(main.writes).toHaveLength(1);
    });

    it("allows other types at the name and other names", async () => {
      manage("server");
      expect((await patch(upsert(NAME, "TXT", '"ok"'))).status).toBe(200);
      expect((await patch(upsert("mail", "A", "192.0.2.9"))).status).toBe(200);
    });
  });

  it("DynDNS answers dnserr for a managed name", async () => {
    const { GET } = await import("@/app/nic/update/route");
    const authorization = `Basic ${btoa("op@example.com:token")}`;
    const update = async () => {
      const url = "http://panel/nic/update?hostname=WWW.sub.example.com&myip=192.0.2.9";
      return (await GET(new Request(url, { headers: { authorization } }))).text();
    };

    manage("server");
    expect(await update()).toBe("dnserr");
    expect(main.writes).toEqual([]);

    database.handle.exec("DELETE FROM lua_gslb_records;");
    expect(await update()).toMatch(/^good/);
  });

  it("clones a managed name as its original records", async () => {
    manage("server");
    const { POST } = await import("@/app/api/admin/pdns/zones/clone/route");
    const response = await POST(request("POST", { sourceName: ZONE, targetName: "copy.example." }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      gslbNote: expect.stringContaining("1 name") as string,
    });
    const created = main.writes.find((w) => w.method === "createZone")!.body;
    expect(created).toMatchObject({
      rrsets: [{ name: "www.sub.copy.example.", type: "A", ttl: 300 }],
    });
  });

  describe("zone delete and settings", () => {
    it("refuses to delete a zone with a managed name", async () => {
      manage("server");
      const { DELETE } = await import("@/app/api/admin/pdns/zones/[zoneId]/route");
      await expectManaged(await DELETE(request("DELETE"), zoneParams));
      expect(main.writes).toEqual([]);

      database.handle.exec("DELETE FROM lua_gslb_records;");
      expect((await DELETE(request("DELETE"), zoneParams)).status).toBe(200);
    });

    it("lets a group's mirror copy be deleted", async () => {
      manage("cluster");
      main.zone(ZONE).kind = "Slave";
      const { DELETE } = await import("@/app/api/admin/pdns/zones/[zoneId]/route");
      const response = await DELETE(request("DELETE", undefined, "serverSlug=member"), zoneParams);
      expect(response.status).toBe(200);
    });

    it.each(["Slave", "Secondary", "Consumer", "Producer"])(
      "refuses to make a managed zone %s",
      async (kind) => {
        manage("server");
        const { PUT } = await import("@/app/api/admin/pdns/zones/[zoneId]/settings/route");
        await expectManaged(await PUT(request("PUT", { kind }), zoneParams));
        expect(main.writes).toEqual([]);
      },
    );

    it("allows other settings and kinds that keep GSLB working", async () => {
      manage("server");
      const { PUT } = await import("@/app/api/admin/pdns/zones/[zoneId]/settings/route");
      expect((await PUT(request("PUT", { kind: "Native" }), zoneParams)).status).toBe(200);
      expect((await PUT(request("PUT", { api_rectify: true }), zoneParams)).status).toBe(200);
    });
  });

  describe("servers and groups", () => {
    it("refuses to delete or group a server with managed names", async () => {
      manage("server");
      const { DELETE, PATCH } = await import("@/app/api/admin/pdns-servers/[id]/route");
      await expectManaged(await DELETE(request("DELETE"), byId(mainId)));
      await expectManaged(await PATCH(request("PATCH", { clusterId }), byId(mainId)));

      const clusters = await import("@/app/api/admin/pdns/clusters/route");
      await expectManaged(
        await clusters.POST(
          request("POST", { slug: "new-group", name: "New", memberServerIds: [mainId] }),
        ),
      );
    });

    it("refuses to delete a group, or remove its last member", async () => {
      manage("cluster");
      const cluster = await import("@/app/api/admin/pdns/clusters/[id]/route");
      await expectManaged(await cluster.DELETE(request("DELETE"), byId(clusterId)));
      const { DELETE, PATCH } = await import("@/app/api/admin/pdns-servers/[id]/route");
      await expectManaged(await DELETE(request("DELETE"), byId(memberId)));
      await expectManaged(await PATCH(request("PATCH", { clusterId: null }), byId(memberId)));
    });
  });
});
