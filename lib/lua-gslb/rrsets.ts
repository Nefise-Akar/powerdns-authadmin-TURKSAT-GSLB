/**
 * lib/lua-gslb/rrsets.ts
 *
 * Small pure helpers over the RRsets of one zone, shared by the eligibility
 * rules, the guards and the switch. Lua content is never read here: only which
 * types a name holds.
 */

import type { LuaGslbSnapshotRRset } from "./types";

/** An RRset as the PowerDNS zone GET returns it. */
export interface ZoneRRset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
  comments?: unknown[];
}

/** The RRsets at exactly `name` (canonical) that hold records. */
export function rrsetsAt(rrsets: readonly ZoneRRset[], name: string): ZoneRRset[] {
  return rrsets.filter((rr) => rr.name.toLowerCase() === name && rr.records.length > 0);
}

export function addressRRsetsAt(rrsets: readonly ZoneRRset[], name: string): ZoneRRset[] {
  return rrsetsAt(rrsets, name).filter((rr) => rr.type === "A" || rr.type === "AAAA");
}

export function hasTypeAt(rrsets: readonly ZoneRRset[], name: string, type: string): boolean {
  return rrsetsAt(rrsets, name).some((rr) => rr.type === type);
}

/** PowerDNS comment objects of an RRset, passed through untouched. */
export function commentsOf(rrset: ZoneRRset | undefined): Array<Record<string, unknown>> {
  return (rrset?.comments ?? []).filter(
    (comment): comment is Record<string, unknown> =>
      typeof comment === "object" && comment !== null,
  );
}

/** Capture A/AAAA RRsets so they can be written back exactly. */
export function snapshotOf(addressRRsets: readonly ZoneRRset[]): LuaGslbSnapshotRRset[] {
  return addressRRsets.map((rr) => ({
    type: rr.type as "A" | "AAAA",
    ttl: rr.ttl,
    records: rr.records.map((record) => ({ ...record })),
    comments: commentsOf(rr),
  }));
}

/**
 * Whether the live A/AAAA RRsets are the snapshot: same types, TTLs, records
 * and disabled flags. Record order and comments don't change what is served.
 */
export function matchesSnapshot(
  addressRRsets: readonly ZoneRRset[],
  snapshot: readonly LuaGslbSnapshotRRset[],
): boolean {
  const fingerprint = (rr: {
    type: string;
    ttl: number;
    records: ReadonlyArray<{ content: string; disabled?: boolean }>;
  }) =>
    JSON.stringify([
      rr.type,
      rr.ttl,
      rr.records.map((r) => `${r.content} ${r.disabled === true}`).sort(),
    ]);
  const live = addressRRsets.map(fingerprint).sort();
  const stored = snapshot.map(fingerprint).sort();
  return JSON.stringify(live) === JSON.stringify(stored);
}
