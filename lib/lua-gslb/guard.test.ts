import { describe, expect, it } from "vitest";
import {
  backendRemovalBlocker,
  guardedChangeMessage,
  replaceManagedForClone,
  type GuardedChange,
} from "./guard";
import type { ZoneRRset } from "./rrsets";

const ZONE = "example.com.";
const MANAGED = ["www.example.com.", "a.sub.example.com."];

function check(name: string, type: string, kind: GuardedChange["kind"] = "upsert") {
  return guardedChangeMessage(ZONE, [{ name, type, kind }], MANAGED);
}

describe("guardedChangeMessage", () => {
  it.each(["A", "AAAA", "LUA", "CNAME", "ALIAS", "DNAME", "NS", "a"])(
    "blocks %s at a managed name, upsert and delete",
    (type) => {
      expect(check("www.example.com.", type)).toMatch("managed by GSLB");
      expect(check("www.example.com.", type, "delete")).toMatch("managed by GSLB");
    },
  );

  it.each(["MX", "TXT", "SRV", "CAA"])("leaves %s at a managed name alone", (type) => {
    expect(check("www.example.com.", type)).toBeNull();
  });

  it("leaves other names alone", () => {
    expect(check("mail.example.com.", "A")).toBeNull();
  });

  it("blocks a new delegation or DNAME above a managed name, not its removal", () => {
    expect(check("sub.example.com.", "NS")).toMatch("hide a.sub.example.com.");
    expect(check("sub.example.com.", "DNAME")).toMatch("hide");
    expect(check(ZONE, "DNAME")).toMatch("hide");
    expect(check("sub.example.com.", "NS", "delete")).toBeNull();
  });

  it("allows apex NS edits", () => {
    expect(check(ZONE, "NS")).toBeNull();
  });

  it("allows apex NS edits while GSLB is on at the apex, and nothing else it guards", () => {
    const atApex = (type: string, kind: GuardedChange["kind"] = "upsert") =>
      guardedChangeMessage(ZONE, [{ name: ZONE, type, kind }], [ZONE]);
    for (const type of ["NS", "ns"]) {
      expect(atApex(type)).toBeNull();
      expect(atApex(type, "delete")).toBeNull();
    }
    for (const type of ["A", "AAAA", "LUA", "CNAME", "ALIAS", "DNAME"]) {
      expect(atApex(type)).toMatch("managed by GSLB");
    }
  });

  it("finds the offending change in a batch", () => {
    expect(
      guardedChangeMessage(
        ZONE,
        [
          { name: "mail.example.com.", type: "A", kind: "upsert" },
          { name: "www.example.com.", type: "AAAA", kind: "delete" },
        ],
        MANAGED,
      ),
    ).toMatch("www.example.com.");
  });
});

describe("backendRemovalBlocker", () => {
  it("is silent without managed names and lists them otherwise", () => {
    expect(backendRemovalBlocker("server", [])).toBeNull();
    const records = Array.from({ length: 7 }, (_, i) => ({
      zoneName: ZONE,
      name: `n${i}.${ZONE}`,
    }));
    expect(backendRemovalBlocker("group", records)).toMatch("This group");
    expect(backendRemovalBlocker("group", records)).toMatch("and 2 more");
  });
});

describe("replaceManagedForClone", () => {
  const rrsets: ZoneRRset[] = [
    { name: "www.example.com.", type: "LUA", ttl: 30, records: [{ content: 'A "…"' }] },
    { name: "www.example.com.", type: "TXT", ttl: 60, records: [{ content: '"t"' }] },
    { name: "new.example.com.", type: "LUA", ttl: 30, records: [{ content: 'A "…"' }] },
    { name: "mine.example.com.", type: "LUA", ttl: 30, records: [{ content: 'A "…"' }] },
  ];

  it("puts the originals where the managed LUA records were", () => {
    const result = replaceManagedForClone(rrsets, [
      {
        name: "www.example.com.",
        snapshot: [
          {
            type: "A",
            ttl: 300,
            records: [{ content: "192.0.2.1", disabled: true }],
            comments: [],
          },
        ],
      },
      { name: "new.example.com.", snapshot: [] },
    ]);
    expect(result.replacedNames).toBe(2);
    expect(result.rrsets.map((rr) => `${rr.name} ${rr.type}`)).toEqual([
      "www.example.com. TXT",
      "mine.example.com. LUA",
      "www.example.com. A",
    ]);
    expect(result.rrsets[2]).toMatchObject({
      ttl: 300,
      records: [{ content: "192.0.2.1", disabled: true }],
    });
  });

  it("copies a name as it is when the zone has no LUA record for it", () => {
    const plain: ZoneRRset[] = [
      { name: "www.example.com.", type: "A", ttl: 5, records: [{ content: "192.0.2.9" }] },
    ];
    const result = replaceManagedForClone(plain, [{ name: "www.example.com.", snapshot: [] }]);
    expect(result).toEqual({ rrsets: plain, replacedNames: 0 });
  });
});
