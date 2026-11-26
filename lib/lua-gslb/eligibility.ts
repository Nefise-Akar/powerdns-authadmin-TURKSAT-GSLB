/**
 * lib/lua-gslb/eligibility.ts
 *
 * Which names GSLB may take over (ADR-0026). A LUA RRset answers only A and
 * AAAA, so it can live at the apex and beside MX, TXT, SRV or CAA; it cannot
 * share a name with something that redirects those queries, or sit where this
 * zone does not serve the answer.
 *
 * Pure.
 */

import { rrsetsAt, type ZoneRRset } from "./rrsets";

/** Kinds whose content this panel may edit and that serve it as ordinary data. */
const ELIGIBLE_ZONE_KINDS: ReadonlySet<string> = new Set(["native", "master", "primary"]);

const LABEL = /^[a-z0-9_-]{1,63}$/;
const MAX_NAME_LENGTH = 254;

export function isLuaGslbZoneKind(kind: string): boolean {
  return ELIGIBLE_ZONE_KINDS.has(kind.toLowerCase());
}

function isBelow(name: string, ancestor: string): boolean {
  return name.endsWith(`.${ancestor}`);
}

export interface EligibilityInput {
  /** Canonical zone name. */
  zoneName: string;
  zoneKind: string;
  /** Canonical owner name. */
  name: string;
  /** Every RRset of the zone: delegations above the name matter. */
  rrsets: readonly ZoneRRset[];
  /** Canonical names of the zones the backend hosts. */
  hostedZones: readonly string[];
  /** A LUA RRset at the name is the panel's own (resume and update). */
  ownsLuaRRset: boolean;
}

/**
 * @returns why the name cannot be managed, or null when it can.
 * @example
 *   ineligibleReason({ zoneName: "example.com.", zoneKind: "Native",
 *     name: "example.com.", rrsets: [], hostedZones: [], ownsLuaRRset: false }) // null
 */
export function ineligibleReason(input: EligibilityInput): string | null {
  const { zoneName, zoneKind, name, rrsets, hostedZones, ownsLuaRRset } = input;

  if (!isLuaGslbZoneKind(zoneKind)) {
    return `GSLB works in Native and Master zones only; this is a ${zoneKind} zone.`;
  }
  if (name !== zoneName && !isBelow(name, zoneName)) return "This name is outside the zone.";
  const labels = name.slice(0, -1).split(".");
  if (labels.includes("*")) return "Wildcard names can't use GSLB.";
  if (name.length > MAX_NAME_LENGTH || !labels.every((label) => LABEL.test(label))) {
    return "This is not a valid record name.";
  }

  const occluding = hostedZones
    .map((zone) => zone.toLowerCase())
    .find((zone) => isBelow(zone, zoneName) && (name === zone || isBelow(name, zone)));
  if (occluding) return `This name belongs to the zone ${occluding} on the same server.`;

  for (const rr of rrsets) {
    const owner = rr.name.toLowerCase();
    if (rr.records.length === 0) continue;
    if (rr.type === "NS" && owner !== zoneName && (name === owner || isBelow(name, owner))) {
      return `This name is at or below the delegation ${owner}.`;
    }
    if (rr.type === "DNAME" && isBelow(name, owner)) {
      return `This name is below the DNAME at ${owner}.`;
    }
  }

  const types = new Set(rrsetsAt(rrsets, name).map((rr) => rr.type));
  if (types.has("CNAME")) return "This name has a CNAME record.";
  if (types.has("ALIAS")) return "This name has an ALIAS record.";
  if (types.has("LUA") && !ownsLuaRRset) {
    return "This name already has a LUA record that GSLB did not create.";
  }
  return null;
}

/**
 * Address families the name answers now that `next` would stop answering.
 * Switching to such a configuration needs an explicit `allowFamilyDrop`.
 */
export function droppedFamilies(
  current: ReadonlyArray<"A" | "AAAA">,
  next: readonly string[],
): Array<"A" | "AAAA"> {
  const offered = new Set(next.map((address) => (address.includes(":") ? "AAAA" : "A")));
  return (["A", "AAAA"] as const).filter((type) => current.includes(type) && !offered.has(type));
}

/** The address families a configuration answers. */
export function familiesOf(config: { groups: readonly string[][] }): Array<"A" | "AAAA"> {
  const types = new Set(
    config.groups.flat().map((address) => (address.includes(":") ? "AAAA" : "A")),
  );
  return (["A", "AAAA"] as const).filter((type) => types.has(type));
}
