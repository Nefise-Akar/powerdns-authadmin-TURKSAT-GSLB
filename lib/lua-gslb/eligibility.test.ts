import { describe, expect, it } from "vitest";
import { droppedFamilies, ineligibleReason, type EligibilityInput } from "./eligibility";
import type { ZoneRRset } from "./rrsets";

const ZONE = "example.com.";
const NAME = "www.example.com.";

function rr(name: string, type: string, content = "x"): ZoneRRset {
  return { name, type, ttl: 300, records: [{ content }] };
}

function reason(overrides: Partial<EligibilityInput> = {}) {
  return ineligibleReason({
    zoneName: ZONE,
    zoneKind: "Native",
    name: NAME,
    rrsets: [],
    hostedZones: [ZONE],
    ownsLuaRRset: false,
    ...overrides,
  });
}

describe("ineligibleReason", () => {
  it.each(["Native", "Master", "Primary"])("accepts a %s zone", (zoneKind) => {
    expect(reason({ zoneKind })).toBeNull();
  });

  it.each(["Slave", "Secondary", "Consumer", "Producer"])("rejects a %s zone", (zoneKind) => {
    expect(reason({ zoneKind })).toMatch(zoneKind);
  });

  it("accepts the apex beside SOA, NS, MX and TXT", () => {
    const rrsets = ["SOA", "NS", "MX", "TXT", "CAA", "SRV"].map((type) => rr(ZONE, type));
    expect(reason({ name: ZONE, rrsets })).toBeNull();
  });

  it("accepts a name with addresses and other data", () => {
    const rrsets = [rr(NAME, "A"), rr(NAME, "AAAA"), rr(NAME, "TXT"), rr(NAME, "MX")];
    expect(reason({ rrsets })).toBeNull();
  });

  it("accepts underscore labels and a name without records", () => {
    expect(reason({ name: "_x.sub.example.com." })).toBeNull();
  });

  it.each([
    ["outside the zone", "www.example.net."],
    ["a lookalike suffix", "wwwexample.com."],
  ])("rejects a name %s", (_label, name) => {
    expect(reason({ name })).toMatch("outside the zone");
  });

  it.each(["*.example.com.", "a.*.example.com."])("rejects the wildcard %s", (name) => {
    expect(reason({ name })).toMatch("Wildcard");
  });

  it.each(["a b.example.com.", "a..example.com.", `${"a".repeat(64)}.example.com.`])(
    "rejects the invalid name %j",
    (name) => {
      expect(reason({ name })).toMatch("not a valid record name");
    },
  );

  it.each(["CNAME", "ALIAS"])("rejects a name with %s", (type) => {
    expect(reason({ rrsets: [rr(NAME, type)] })).toMatch(type);
  });

  it("rejects a LUA record it does not own, and accepts its own", () => {
    const rrsets = [rr(NAME, "LUA")];
    expect(reason({ rrsets })).toMatch("did not create");
    expect(reason({ rrsets, ownsLuaRRset: true })).toBeNull();
  });

  it("rejects a delegation at or above the name, but not the apex NS", () => {
    expect(reason({ rrsets: [rr(NAME, "NS")] })).toMatch("delegation");
    expect(reason({ name: "a.sub.example.com.", rrsets: [rr("sub.example.com.", "NS")] })).toMatch(
      "delegation sub.example.com.",
    );
    expect(reason({ rrsets: [rr(ZONE, "NS")] })).toBeNull();
  });

  it("rejects a DNAME above the name, not one at it", () => {
    expect(reason({ rrsets: [rr(ZONE, "DNAME")] })).toMatch("DNAME");
    expect(reason({ rrsets: [rr(NAME, "DNAME")] })).toBeNull();
  });

  it("rejects a name a more specific hosted zone answers", () => {
    const hostedZones = [ZONE, "sub.example.com.", "com."];
    expect(reason({ name: "sub.example.com.", hostedZones })).toMatch("zone sub.example.com.");
    expect(reason({ name: "a.sub.example.com.", hostedZones })).toMatch("zone sub.example.com.");
    expect(reason({ hostedZones })).toBeNull();
  });

  it("compares stored names without regard to case", () => {
    expect(reason({ rrsets: [rr("WWW.Example.com.", "CNAME")] })).toMatch("CNAME");
  });

  it("ignores RRsets that hold only comments", () => {
    expect(reason({ rrsets: [{ name: NAME, type: "CNAME", ttl: 1, records: [] }] })).toBeNull();
  });
});

describe("droppedFamilies", () => {
  it("names the families the new settings no longer answer", () => {
    expect(droppedFamilies(["A", "AAAA"], ["10.0.0.1"])).toEqual(["AAAA"]);
    expect(droppedFamilies(["A"], ["2001:db8::1"])).toEqual(["A"]);
    expect(droppedFamilies(["A", "AAAA"], ["10.0.0.1", "2001:db8::1"])).toEqual([]);
    expect(droppedFamilies([], ["10.0.0.1"])).toEqual([]);
  });
});
