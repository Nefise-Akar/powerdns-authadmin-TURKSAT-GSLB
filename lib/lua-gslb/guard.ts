/**
 * lib/lua-gslb/guard.ts
 *
 * Keeps the other write paths off the names GSLB manages (ADR-0026). An
 * ordinary record edit there would change what is served behind the stored
 * settings, or make the restore on switch-off overwrite newer data.
 *
 * Pure. Callers load the managed names and hold the zone lock.
 */

import type { ZoneRRset } from "./rrsets";
import type { LuaGslbSnapshotRRset } from "./types";

/** Types that would change, shadow or redirect the A/AAAA answers of a name. */
const GUARDED_TYPES: ReadonlySet<string> = new Set([
  "A",
  "AAAA",
  "LUA",
  "CNAME",
  "ALIAS",
  "DNAME",
  "NS",
]);

export function isGuardedType(type: string): boolean {
  return GUARDED_TYPES.has(type.toUpperCase());
}

/**
 * Whether editing `type` at a managed `name` is refused. The zone's own NS
 * RRset is not: unlike a delegation it neither redirects nor shadows the apex's
 * A/AAAA answers. (It still needs `record.update.apex-ns`.)
 */
export function isGuardedAt(zoneName: string, name: string, type: string): boolean {
  const isApexNs = name === zoneName && type.toUpperCase() === "NS";
  return isGuardedType(type) && !isApexNs;
}

export function managedByGslbMessage(name: string): string {
  return `${name} is managed by GSLB. Change it through GSLB, or switch GSLB off first.`;
}

export interface GuardedChange {
  /** Canonical owner name. */
  name: string;
  type: string;
  kind: "upsert" | "delete";
}

/**
 * @returns the message for the first change that touches a managed name, or
 *   null. Besides edits at the name itself, a new delegation or DNAME above it
 *   would take it out of service.
 */
export function guardedChangeMessage(
  zoneName: string,
  changes: readonly GuardedChange[],
  managedNames: readonly string[],
): string | null {
  for (const change of changes) {
    const type = change.type.toUpperCase();
    if (managedNames.includes(change.name) && isGuardedAt(zoneName, change.name, type)) {
      return managedByGslbMessage(change.name);
    }
    const occludes = (type === "NS" && change.name !== zoneName) || type === "DNAME";
    if (change.kind !== "upsert" || !occludes) continue;
    const below = managedNames.find((name) => name.endsWith(`.${change.name}`));
    if (below) {
      return `A ${type} record at ${change.name} would hide ${below}, which is managed by GSLB.`;
    }
  }
  return null;
}

/** Why a server or group cannot be removed or regrouped yet, or null. */
export function backendRemovalBlocker(
  target: "server" | "group",
  records: ReadonlyArray<{ zoneName: string; name: string }>,
): string | null {
  if (records.length === 0) return null;
  const shown = records.slice(0, 5).map((record) => record.name);
  const more = records.length > shown.length ? ` and ${records.length - shown.length} more` : "";
  return (
    `This ${target} still has GSLB switched on for ${shown.join(", ")}${more}. ` +
    "Switch GSLB off for those names first."
  );
}

export interface ManagedForClone {
  name: string;
  snapshot: readonly LuaGslbSnapshotRRset[];
}

/**
 * RRsets of a zone being cloned with GSLB taken out: GSLB isn't copied, so a
 * managed name gets its original records instead of a LUA record that points at
 * the source. A name without an original is left out.
 */
export function replaceManagedForClone(
  rrsets: readonly ZoneRRset[],
  managed: readonly ManagedForClone[],
): { rrsets: ZoneRRset[]; replacedNames: number } {
  // A row without a LUA record in the zone (half-done switch) changes nothing.
  const active = managed.filter(({ name }) =>
    rrsets.some((rr) => rr.type === "LUA" && rr.name.toLowerCase() === name),
  );
  const names = new Set(active.map((entry) => entry.name));
  const replaced = new Set(["A", "AAAA", "LUA"]);
  const kept = rrsets.filter((rr) => !(names.has(rr.name.toLowerCase()) && replaced.has(rr.type)));
  const restored = active.flatMap(({ name, snapshot }) =>
    snapshot.map((rr) => ({
      name,
      type: rr.type,
      ttl: rr.ttl,
      records: rr.records.map((record) => ({ ...record })),
    })),
  );
  return { rrsets: [...kept, ...restored], replacedNames: active.length };
}
