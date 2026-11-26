/**
 * The switch against an in-memory zone and store: ordering, the snapshot, and
 * what is left behind when PowerDNS or the database fails part-way.
 */

import { describe, expect, it } from "vitest";
import { LuaGslbSwitchError } from "@/lib/errors";
import { PdnsUnprocessableError, PdnsUpstreamError } from "@/lib/pdns/errors";
import { rrsetHash } from "@/lib/pdns/rrset-hash";
import type { RRsetPatch } from "@/lib/pdns/rrsets";
import type { ZoneRRset } from "./rrsets";
import {
  disableLuaGslb,
  enableLuaGslb,
  prepareLuaGslbSettings,
  updateLuaGslb,
  type LuaGslbPorts,
  type LuaGslbStoredRecord,
  type LuaGslbWriteRequest,
} from "./service";

const ZONE = "example.com.";
const NAME = "www.example.com.";

const originalA: ZoneRRset = {
  name: NAME,
  type: "A",
  ttl: 300,
  records: [{ content: "192.0.2.1" }, { content: "192.0.2.2", disabled: true }],
  comments: [{ content: "web", account: "a", modified_at: 1 }],
};
const originalAaaa: ZoneRRset = {
  name: NAME,
  type: "AAAA",
  ttl: 600,
  records: [{ content: "2001:db8::10" }],
  comments: [],
};
const txt: ZoneRRset = { name: NAME, type: "TXT", ttl: 60, records: [{ content: '"keep"' }] };

const config = {
  check: { type: "tcp", port: 443 },
  groups: [["10.0.0.1", "2001:db8::1"]],
  selector: "all",
  backupSelector: "all",
};

const request: LuaGslbWriteRequest = { name: NAME, config };

/** What the next PATCH does. */
type Failure = "refused" | "lost" | "applied-then-lost";

function harness(initial: ZoneRRset[] = [originalA, originalAaaa, txt]) {
  let rrsets = structuredClone(initial);
  let kind = "Native";
  const rows = new Map<string, LuaGslbStoredRecord>();
  const log: string[] = [];
  const sent: RRsetPatch[][] = [];
  const failures: { patch?: Failure; read?: boolean; confirm?: boolean; remove?: boolean } = {};
  let nextId = 0;

  function apply(patches: RRsetPatch[]) {
    for (const patch of patches) {
      rrsets = rrsets.filter((rr) => !(rr.name === patch.name && rr.type === patch.type));
      if (patch.changetype === "REPLACE") {
        rrsets.push({
          name: patch.name,
          type: patch.type,
          ttl: patch.ttl!,
          records: structuredClone(patch.records!),
          comments: structuredClone(patch.comments ?? []),
        });
      }
    }
  }

  const copy = <T>(value: T): T => structuredClone(value);

  const ports: LuaGslbPorts = {
    zoneName: ZONE,
    lock: (fn) => fn(),
    store: {
      find: (name) => Promise.resolve(copy(rows.get(name) ?? null)),
      create: (input) => {
        log.push("create");
        const row = { id: `r${++nextId}`, pendingSettings: null, ...copy(input) };
        rows.set(input.name, { ...row, state: "enabling" });
        return Promise.resolve(copy(rows.get(input.name)!));
      },
      save: (id, patch) => {
        log.push(`save:${patch.state}`);
        const row = [...rows.values()].find((r) => r.id === id)!;
        rows.set(row.name, { ...row, ...copy(patch) });
        return Promise.resolve();
      },
      discard: (id) => {
        log.push("discard");
        for (const row of rows.values()) if (row.id === id) rows.delete(row.name);
        return Promise.resolve();
      },
      confirm: (record, event, settings) => {
        if (failures.confirm) return Promise.reject(new Error("db down"));
        log.push(`confirm:${event}`);
        const row = rows.get(record.name)!;
        rows.set(record.name, { ...row, state: "active", settings, pendingSettings: null });
        return Promise.resolve(copy(rows.get(record.name)!));
      },
      remove: (record, event) => {
        if (failures.remove) return Promise.reject(new Error("db down"));
        log.push(`remove:${event}`);
        rows.delete(record.name);
        return Promise.resolve();
      },
    },
    zone: {
      assertCanWrite: () => Promise.resolve(),
      assertCanRemove: () => Promise.resolve(),
      read: () =>
        failures.read && log.includes("patch")
          ? Promise.reject(new Error("unreachable"))
          : Promise.resolve({ kind, rrsets: copy(rrsets) }),
      hostedZoneNames: () => Promise.resolve([ZONE]),
      patch: (patches) => {
        log.push("patch");
        sent.push(copy(patches));
        const failure = failures.patch;
        if (failure === "refused") {
          return Promise.reject(new PdnsUnprocessableError("nope", { status: 422 }));
        }
        if (failure === "lost") {
          return Promise.reject(new PdnsUpstreamError("timeout", { status: 0 }));
        }
        apply(patches);
        if (failure === "applied-then-lost") {
          return Promise.reject(new PdnsUpstreamError("timeout", { status: 0 }));
        }
        return Promise.resolve();
      },
      announce: () => {
        log.push("announce");
        return Promise.resolve();
      },
    },
  };

  return {
    ports,
    log,
    sent,
    failures,
    row: () => rows.get(NAME),
    zone: () => rrsets,
    types: () =>
      rrsets
        .filter((rr) => rr.name === NAME)
        .map((rr) => rr.type)
        .sort(),
    edit: (next: ZoneRRset[]) => {
      rrsets = next;
    },
    setKind: (next: string) => {
      kind = next;
    },
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(LuaGslbSwitchError);
  return (error as LuaGslbSwitchError).details!["code"] as string;
}

/** The address RRsets as they must come back. */
function addresses(zone: ZoneRRset[]) {
  return zone
    .filter((rr) => rr.type === "A" || rr.type === "AAAA")
    .sort((a, b) => a.type.localeCompare(b.type));
}

describe("prepareLuaGslbSettings", () => {
  const http = { ...config, check: { type: "http", scheme: "http", path: "/" } };

  it("defaults the TTL to 30 and the HTTP host to the record name", () => {
    const settings = prepareLuaGslbSettings({ name: NAME, config: http });
    expect(settings.ttl).toBe(30);
    expect(settings.config.check).toMatchObject({ host: "www.example.com" });
  });

  it("keeps a host that is given", () => {
    const check = { ...http.check, host: "other.example" };
    const settings = prepareLuaGslbSettings({ name: NAME, config: { ...http, check } });
    expect(settings.config.check).toMatchObject({ host: "other.example" });
  });

  it.each([5, 86_400])("accepts TTL %i", (ttl) => {
    expect(prepareLuaGslbSettings({ name: NAME, ttl, config }).ttl).toBe(ttl);
  });

  it.each([4, 86_401, 30.5])("rejects TTL %f", (ttl) => {
    expect(() => prepareLuaGslbSettings({ name: NAME, ttl, config })).toThrow(LuaGslbSwitchError);
  });

  it("asks for a host when the record name cannot be one", () => {
    expect.assertions(1);
    try {
      prepareLuaGslbSettings({ name: "_svc.example.com.", config: http });
    } catch (error) {
      expect((error as LuaGslbSwitchError).details).toMatchObject({
        code: "invalid_config",
        errors: [{ path: "check.host", message: expect.stringContaining("give one") as string }],
      });
    }
  });
});

describe("enableLuaGslb", () => {
  it("commits the snapshot before one PATCH that swaps A/AAAA for LUA", async () => {
    const h = harness();
    const record = await enableLuaGslb(h.ports, request);

    expect(h.log).toEqual(["create", "patch", "announce", "confirm:enable"]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.map((p) => `${p.changetype} ${p.type}`)).toEqual([
      "DELETE A",
      "DELETE AAAA",
      "REPLACE LUA",
    ]);
    expect(h.sent[0]![0]).toEqual({ name: NAME, type: "A", changetype: "DELETE" });
    expect(h.sent[0]![2]!.ttl).toBe(30);
    expect(h.types()).toEqual(["LUA", "TXT"]);
    expect(record.state).toBe("active");
    expect(record.snapshot).toEqual([
      { type: "A", ttl: 300, records: originalA.records, comments: originalA.comments },
      { type: "AAAA", ttl: 600, records: originalAaaa.records, comments: [] },
    ]);
  });

  it("works on a name without records", async () => {
    const h = harness([]);
    await enableLuaGslb(h.ports, request);
    expect(h.sent[0]!.map((p) => p.type)).toEqual(["LUA"]);
    expect(h.row()!.snapshot).toEqual([]);
  });

  it("refuses a name that is already managed", async () => {
    const h = harness();
    await enableLuaGslb(h.ports, request);
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("already_enabled");
  });

  it("refuses an ineligible name before saving anything", async () => {
    const h = harness([{ ...txt, type: "CNAME" }]);
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("not_eligible");
    expect(h.log).toEqual([]);
  });

  it("checks the hashes the operator saw", async () => {
    const h = harness();
    const stale = [{ type: "A", hash: rrsetHash(originalA) }];
    expect(await codeOf(enableLuaGslb(h.ports, { ...request, expected: stale }))).toBe(
      "rrset_changed",
    );
    const expected = [originalA, originalAaaa].map((rr) => ({
      type: rr.type,
      hash: rrsetHash(rr),
    }));
    await expect(enableLuaGslb(h.ports, { ...request, expected })).resolves.toBeDefined();
  });

  it("drops an address family only when told to", async () => {
    const h = harness();
    const ipv4Only = { ...request, config: { ...config, groups: [["10.0.0.1"]] } };
    expect(await codeOf(enableLuaGslb(h.ports, ipv4Only))).toBe("family_drop");
    expect(h.log).toEqual([]);
    await enableLuaGslb(h.ports, { ...ipv4Only, allowFamilyDrop: true });
    expect(h.row()!.snapshot.map((rr) => rr.type)).toEqual(["A", "AAAA"]);
  });

  it("discards the row when PowerDNS refuses and nothing changed", async () => {
    const h = harness();
    h.failures.patch = "refused";
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("pdns_rejected");
    expect(h.log).toEqual(["create", "patch", "discard"]);
    expect(h.row()).toBeUndefined();
  });

  it("keeps the row and snapshot when the outcome is unknown", async () => {
    const h = harness();
    h.failures.patch = "lost";
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("pdns_state_unknown");
    expect(h.row()).toMatchObject({ state: "enabling" });
    expect(h.row()!.snapshot).toHaveLength(2);
  });

  it("completes when a re-read shows the lost PATCH landed", async () => {
    const h = harness();
    h.failures.patch = "applied-then-lost";
    const record = await enableLuaGslb(h.ports, request);
    expect(record.state).toBe("active");
  });

  it("keeps the row when the zone cannot be re-read, even after a refusal", async () => {
    const h = harness();
    h.failures.patch = "refused";
    h.failures.read = true;
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("pdns_state_unknown");
    expect(h.row()).toMatchObject({ state: "enabling" });
  });

  it("keeps the snapshot when the database fails after PowerDNS, and a retry finishes", async () => {
    const h = harness();
    h.failures.confirm = true;
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("pdns_state_unknown");
    expect(h.types()).toEqual(["LUA", "TXT"]);
    const snapshot = h.row()!.snapshot;

    h.failures.confirm = false;
    const record = await enableLuaGslb(h.ports, request);
    expect(record.state).toBe("active");
    // The zone holds no addresses any more; the saved originals must survive.
    expect(record.snapshot).toEqual(snapshot);
    expect(h.sent[1]!.map((p) => `${p.changetype} ${p.type}`)).toEqual(["REPLACE LUA"]);
  });

  it("retries a lost PATCH with the original snapshot and the new settings", async () => {
    const h = harness();
    h.failures.patch = "lost";
    await codeOf(enableLuaGslb(h.ports, request));
    h.failures.patch = undefined;
    const record = await enableLuaGslb(h.ports, { ...request, ttl: 60 });
    expect(record.settings.ttl).toBe(60);
    expect(h.sent[1]!.map((p) => p.type)).toEqual(["A", "AAAA", "LUA"]);
    expect(record.snapshot).toHaveLength(2);
  });

  it("keeps a half-done row when the retry is refused", async () => {
    const h = harness();
    h.failures.patch = "lost";
    await codeOf(enableLuaGslb(h.ports, request));
    h.failures.patch = "refused";
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("pdns_rejected");
    expect(h.row()).toBeDefined();
  });

  it.each(["refused", "lost"] as const)(
    "does not take an earlier attempt's LUA record for a %s retry",
    async (failure) => {
      const h = harness();
      h.failures.confirm = true;
      await codeOf(enableLuaGslb(h.ports, request));
      h.failures.confirm = false;
      h.failures.patch = failure;
      await codeOf(enableLuaGslb(h.ports, { ...request, ttl: 60 }));
      expect(h.row()).toMatchObject({ state: "enabling" });
    },
  );

  it("does not retry over addresses that changed outside", async () => {
    const h = harness();
    h.failures.patch = "lost";
    await codeOf(enableLuaGslb(h.ports, request));
    h.edit([{ ...originalA, records: [{ content: "198.51.100.1" }] }]);
    h.failures.patch = undefined;
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("changed_outside");
    expect(h.row()!.snapshot).toHaveLength(2);
  });
});

describe("updateLuaGslb", () => {
  async function enabled() {
    const h = harness();
    await enableLuaGslb(h.ports, request);
    h.log.length = 0;
    h.sent.length = 0;
    return h;
  }
  const next = { ...request, ttl: 120 };

  it("replaces only the LUA RRset and leaves the snapshot", async () => {
    const h = await enabled();
    const before = h.row()!.snapshot;
    const record = await updateLuaGslb(h.ports, next);
    expect(h.log).toEqual(["save:updating", "patch", "announce", "confirm:update"]);
    expect(h.sent[0]!.map((p) => `${p.changetype} ${p.type}`)).toEqual(["REPLACE LUA"]);
    expect(record).toMatchObject({ state: "active", settings: { ttl: 120 } });
    expect(record.snapshot).toEqual(before);
  });

  it("keeps the current TTL when none is given", async () => {
    const h = await enabled();
    await updateLuaGslb(h.ports, next);
    const record = await updateLuaGslb(h.ports, request);
    expect(record.settings.ttl).toBe(120);
  });

  it("refuses a name that is not managed", async () => {
    expect(await codeOf(updateLuaGslb(harness().ports, next))).toBe("not_enabled");
  });

  it("refuses when records were added beside the LUA record", async () => {
    const h = await enabled();
    h.edit([...h.zone(), originalA]);
    expect(await codeOf(updateLuaGslb(h.ports, next))).toBe("changed_outside");
  });

  it("asks before it stops answering a family", async () => {
    const h = await enabled();
    const ipv4Only = { ...next, config: { ...config, groups: [["10.0.0.1"]] } };
    expect(await codeOf(updateLuaGslb(h.ports, ipv4Only))).toBe("family_drop");
    await expect(
      updateLuaGslb(h.ports, { ...ipv4Only, allowFamilyDrop: true }),
    ).resolves.toBeDefined();
  });

  it("returns to the previous state when PowerDNS refuses", async () => {
    const h = await enabled();
    h.failures.patch = "refused";
    expect(await codeOf(updateLuaGslb(h.ports, next))).toBe("pdns_rejected");
    expect(h.row()).toMatchObject({ state: "active", settings: { ttl: 30 } });
    expect(h.row()!.pendingSettings).toBeNull();
  });

  it("stays updating after a refusal if the zone cannot be re-read", async () => {
    const h = await enabled();
    h.failures.patch = "refused";
    // The fake's read fails once a PATCH has been sent.
    const patch = h.ports.zone.patch.bind(h.ports.zone);
    h.ports.zone.patch = (patches) => {
      h.failures.read = true;
      return patch(patches);
    };
    expect(await codeOf(updateLuaGslb(h.ports, next))).toBe("pdns_state_unknown");
    expect(h.row()).toMatchObject({ state: "updating" });
  });

  it("stays updating on an unknown outcome and can be repeated", async () => {
    const h = await enabled();
    h.failures.patch = "applied-then-lost";
    expect(await codeOf(updateLuaGslb(h.ports, next))).toBe("pdns_state_unknown");
    expect(h.row()).toMatchObject({ state: "updating", pendingSettings: { ttl: 120 } });
    h.failures.patch = undefined;
    await expect(updateLuaGslb(h.ports, next)).resolves.toMatchObject({ state: "active" });
  });

  it("refuses while a switch-on is unconfirmed", async () => {
    const h = harness();
    h.failures.patch = "lost";
    await codeOf(enableLuaGslb(h.ports, request));
    expect(await codeOf(updateLuaGslb(h.ports, next))).toBe("busy");
  });
});

describe("disableLuaGslb", () => {
  async function enabled(initial?: ZoneRRset[]) {
    const h = harness(initial);
    await enableLuaGslb(h.ports, request);
    h.log.length = 0;
    h.sent.length = 0;
    return h;
  }
  const off = { name: NAME };

  it("restores the originals exactly in one PATCH, then removes the row", async () => {
    const h = await enabled();
    await expect(disableLuaGslb(h.ports, off)).resolves.toEqual({ restored: true });
    expect(h.log).toEqual(["save:disabling", "patch", "announce", "remove:disable"]);
    expect(h.sent[0]!.map((p) => `${p.changetype} ${p.type}`)).toEqual([
      "DELETE LUA",
      "REPLACE A",
      "REPLACE AAAA",
    ]);
    expect(addresses(h.zone())).toEqual(addresses([originalA, originalAaaa]));
    expect(h.types()).toEqual(["A", "AAAA", "TXT"]);
    expect(h.row()).toBeUndefined();
  });

  it("only deletes the LUA record when there was nothing before", async () => {
    const h = await enabled([]);
    await disableLuaGslb(h.ports, off);
    expect(h.sent[0]!.map((p) => `${p.changetype} ${p.type}`)).toEqual(["DELETE LUA"]);
  });

  it("restores when the LUA record was removed outside", async () => {
    const h = await enabled();
    h.edit([txt]);
    await disableLuaGslb(h.ports, off);
    expect(h.types()).toEqual(["A", "AAAA", "TXT"]);
  });

  it("just removes the row when the originals are already there", async () => {
    const h = await enabled();
    h.edit([originalA, originalAaaa, txt]);
    await expect(disableLuaGslb(h.ports, off)).resolves.toEqual({ restored: false });
    expect(h.sent).toEqual([]);
    expect(h.row()).toBeUndefined();
  });

  it("does not overwrite outside changes without force", async () => {
    const h = await enabled([originalA]);
    const outside = { ...originalAaaa, records: [{ content: "2001:db8::99" }] };
    h.edit([...h.zone(), outside]);
    expect(await codeOf(disableLuaGslb(h.ports, off))).toBe("changed_outside");
    expect(h.sent).toEqual([]);

    await disableLuaGslb(h.ports, { ...off, force: true });
    expect(h.sent[0]!.map((p) => `${p.changetype} ${p.type}`)).toEqual([
      "DELETE LUA",
      "DELETE AAAA",
      "REPLACE A",
    ]);
    expect(h.types()).toEqual(["A"]);
  });

  it("forget removes the row and leaves PowerDNS alone", async () => {
    const h = await enabled();
    await disableLuaGslb(h.ports, { ...off, forget: true });
    expect(h.log).toEqual(["remove:forget"]);
    expect(h.types()).toEqual(["LUA", "TXT"]);
  });

  it("refuses a zone that became a mirror", async () => {
    const h = await enabled();
    h.setKind("Slave");
    await expect(disableLuaGslb(h.ports, off)).rejects.toThrow("Slave");
    expect(h.row()).toBeDefined();
  });

  it("keeps the row in its earlier state when PowerDNS refuses", async () => {
    const h = await enabled();
    h.failures.patch = "refused";
    expect(await codeOf(disableLuaGslb(h.ports, off))).toBe("pdns_rejected");
    expect(h.row()).toMatchObject({ state: "active" });
  });

  it("stays disabling on an unknown outcome, then finishes on retry", async () => {
    const h = await enabled();
    h.failures.patch = "lost";
    expect(await codeOf(disableLuaGslb(h.ports, off))).toBe("pdns_state_unknown");
    expect(h.row()).toMatchObject({ state: "disabling" });
    h.failures.patch = undefined;
    await disableLuaGslb(h.ports, off);
    expect(addresses(h.zone())).toEqual(addresses([originalA, originalAaaa]));
  });

  it("finishes after the database failed behind a restore", async () => {
    const h = await enabled();
    h.failures.remove = true;
    expect(await codeOf(disableLuaGslb(h.ports, off))).toBe("pdns_state_unknown");
    h.failures.remove = false;
    await expect(disableLuaGslb(h.ports, off)).resolves.toEqual({ restored: false });
    expect(h.row()).toBeUndefined();
  });

  it("asks to finish an unconfirmed switch-off before switching on", async () => {
    const h = await enabled();
    h.failures.patch = "lost";
    await codeOf(disableLuaGslb(h.ports, off));
    expect(await codeOf(enableLuaGslb(h.ports, request))).toBe("busy");
  });

  it("switches off an unconfirmed switch-on without writing", async () => {
    const h = harness();
    h.failures.patch = "lost";
    await codeOf(enableLuaGslb(h.ports, request));
    h.sent.length = 0;
    await disableLuaGslb(h.ports, off);
    expect(h.sent).toEqual([]);
    expect(h.row()).toBeUndefined();
  });
});
