import { describe, expect, it } from "vitest";
import type { LuaGslbRecordView } from "@/lib/lua-gslb/types";
import {
  convertBlockReason,
  describeCheck,
  describeGroups,
  filterTypesOf,
  gslbLockReason,
  gslbUnavailableReason,
  managedNames,
  mergeGslbRows,
  mergeGslbRRsets,
  stateLabel,
  type BaseRow,
  type GslbContext,
} from "./gslb-rows";

const record: LuaGslbRecordView = {
  name: "www.example.com.",
  state: "active",
  ttl: 30,
  config: {
    check: { type: "http", scheme: "https", host: "www.example.com", path: "/health" },
    groups: [["10.0.0.1", "10.0.0.2"], ["2001:db8::1"]],
    selector: "all",
    backupSelector: "all",
  },
  snapshot: [],
};

const row = (name: string, type: string, value: string, recordIdx = 0): BaseRow => ({
  name,
  type,
  ttl: 60,
  value,
  disabled: false,
  recordIdx,
  comment: "",
});

const rows = [
  row("www.example.com.", "LUA", 'A "…"'),
  row("www.example.com.", "LUA", 'AAAA "…"', 1),
  row("www.example.com.", "TXT", '"x"'),
  row("other.example.com.", "LUA", 'A "mine"'),
];

const context = (overrides: Partial<GslbContext> = {}): GslbContext => ({
  records: [record],
  capability: { available: true, reason: null },
  canManage: true,
  zoneKind: "Master",
  addressHashes: {},
  ...overrides,
});

describe("summaries", () => {
  it("describes the check and the groups", () => {
    expect(describeCheck(record.config)).toBe("HTTPS /health");
    expect(describeCheck({ ...record.config, check: { type: "tcp", port: 443 } })).toBe("TCP 443");
    expect(
      describeCheck({
        ...record.config,
        check: { type: "http", scheme: "http", host: "h", port: 8080, path: "/" },
      }),
    ).toBe("HTTP :8080 /");
    expect(describeGroups(record.config)).toEqual([
      { label: "Primary", addresses: "10.0.0.1, 10.0.0.2" },
      { label: "Backup 1", addresses: "2001:db8::1" },
    ]);
  });

  it("labels only unconfirmed states", () => {
    expect(stateLabel("active")).toBeNull();
    expect(stateLabel("disabling")).toBe("Switch-off not confirmed");
  });
});

describe("mergeGslbRows", () => {
  it("shows one GSLB row for a managed name's LUA records and keeps the rest", () => {
    const merged = mergeGslbRows(rows, [record]);
    expect(merged.map((r) => `${r.name} ${r.type}`)).toEqual([
      "www.example.com. TXT",
      "other.example.com. LUA",
      "www.example.com. GSLB",
    ]);
    const gslb = merged.at(-1)!;
    expect(gslb).toMatchObject({ ttl: 30, recordIdx: -1, gslb: record });
    // Search finds the addresses.
    expect(gslb.value).toContain("2001:db8::1");
    expect(filterTypesOf(gslb)).toEqual(["A", "AAAA", "LUA"]);
  });

  it("shows the row when the zone has no LUA record for it", () => {
    const merged = mergeGslbRows([], [{ ...record, state: "enabling" }]);
    expect(merged).toMatchObject([{ name: "www.example.com.", type: "GSLB" }]);
  });

  it("leaves the rows alone without managed names", () => {
    expect(mergeGslbRows(rows, [])).toEqual(rows);
  });
});

describe("mergeGslbRRsets", () => {
  it("swaps a managed name's LUA RRset for one GSLB entry", () => {
    const rrsets = [
      { name: "www.example.com.", type: "LUA", ttl: 30, records: [{ content: 'A "…"' }] },
      { name: "www.example.com.", type: "TXT", ttl: 30, records: [{ content: '"x"' }] },
    ];
    const merged = mergeGslbRRsets(rrsets, [record]);
    expect(merged.map((rr) => rr.type)).toEqual(["TXT", "GSLB"]);
    expect(merged[1]!.records.map((r) => r.content)).toContain("2001:db8::1");
  });
});

describe("gslbLockReason", () => {
  const names = managedNames([record]);

  it("locks the GSLB row and the guarded types at the name", () => {
    expect(gslbLockReason("example.com.", { ...rows[0]!, gslb: record }, names)).toMatch(
      "managed by GSLB",
    );
    expect(gslbLockReason("example.com.", row("WWW.example.com.", "A", "x"), names)).toMatch(
      "managed by GSLB",
    );
  });

  it("leaves the zone's own NS records editable at a managed apex", () => {
    const apex = managedNames([{ ...record, name: "example.com." }]);
    expect(gslbLockReason("Example.com.", row("example.com.", "NS", "ns1."), apex)).toBeNull();
    expect(gslbLockReason("example.com.", row("example.com.", "A", "x"), apex)).toMatch("GSLB");
    // An NS RRset anywhere else is a delegation, and stays locked.
    expect(gslbLockReason("example.com.", row("www.example.com.", "NS", "ns1."), names)).toMatch(
      "GSLB",
    );
  });

  it("leaves other types and names editable", () => {
    expect(gslbLockReason("example.com.", row("www.example.com.", "TXT", "x"), names)).toBeNull();
    expect(gslbLockReason("example.com.", row("mail.example.com.", "A", "x"), names)).toBeNull();
  });
});

describe("availability", () => {
  it("explains the zone kind or the backend", () => {
    expect(gslbUnavailableReason(context())).toBeNull();
    expect(gslbUnavailableReason(context({ zoneKind: "Producer" }))).toMatch("Native and Master");
    expect(
      gslbUnavailableReason(context({ capability: { available: false, reason: "too old" } })),
    ).toBe("too old");
  });

  it("blocks converting an ineligible name", () => {
    const input = { context: context(), zoneName: "example.com.", name: "web.example.com." };
    expect(convertBlockReason({ ...input, rrsets: [] })).toBeNull();
    expect(
      convertBlockReason({
        ...input,
        rrsets: [{ name: input.name, type: "CNAME", ttl: 1, records: [{ content: "x." }] }],
      }),
    ).toMatch("CNAME");
  });
});
