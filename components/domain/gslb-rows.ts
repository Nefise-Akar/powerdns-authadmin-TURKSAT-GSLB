/**
 * components/domain/gslb-rows.ts
 *
 * What the record tables show for GSLB (ADR-0026): one row per managed name in
 * place of its LUA record, which edits are locked, and why a switch-on is not
 * offered. Pure; the data is loaded by the zone page and passed in. The server
 * enforces every rule again.
 */

import { ineligibleReason, isLuaGslbZoneKind, familiesOf } from "@/lib/lua-gslb/eligibility";
import { isGuardedAt, managedByGslbMessage } from "@/lib/lua-gslb/guard";
import type {
  LuaGslbCapability,
  LuaGslbConfig,
  LuaGslbRecordState,
  LuaGslbRecordView,
  LuaGslbSelector,
} from "@/lib/lua-gslb/types";

export interface GslbContext {
  records: LuaGslbRecordView[];
  /** Null for someone who cannot manage GSLB. */
  capability: LuaGslbCapability | null;
  canManage: boolean;
  zoneKind: string;
  /** A/AAAA RRset hashes by lowercase owner name, as the page read them. */
  addressHashes: Record<string, Array<{ type: "A" | "AAAA"; hash: string }>>;
}

/** The type shown for a managed name's row. */
export const GSLB_ROW_TYPE = "GSLB";

export const GSLB_METHOD_LABEL: Record<LuaGslbSelector, string> = {
  all: "Round robin",
  random: "Random",
  hashed: "Persistent",
};

const STATE_LABEL: Record<LuaGslbRecordState, string | null> = {
  active: null,
  enabling: "Switch-on not confirmed",
  updating: "Update not confirmed",
  disabling: "Switch-off not confirmed",
};

export function stateLabel(state: LuaGslbRecordState): string | null {
  return STATE_LABEL[state];
}

export function describeCheck(config: LuaGslbConfig): string {
  const { check } = config;
  if (check.type === "tcp") return `TCP ${check.port}`;
  const port = check.port === undefined ? "" : ` :${check.port}`;
  return `${check.scheme.toUpperCase()}${port} ${check.path}`;
}

export function describeGroups(config: LuaGslbConfig): Array<{ label: string; addresses: string }> {
  return config.groups.map((group, index) => ({
    label: index === 0 ? "Primary" : `Backup ${index}`,
    addresses: group.join(", "),
  }));
}

export interface BaseRow {
  name: string;
  type: string;
  ttl: number;
  value: string;
  disabled: boolean;
  recordIdx: number;
  comment: string;
}

export type WithGslb<Row> = Row & { gslb?: LuaGslbRecordView };

/**
 * Replace each managed name's LUA rows with one row carrying its GSLB record.
 * The row is there even when the zone holds no LUA record (an unconfirmed
 * switch, or one removed outside). LUA records the panel did not create stay.
 */
export function mergeGslbRows<Row extends BaseRow>(
  rows: readonly Row[],
  records: readonly LuaGslbRecordView[],
): Array<WithGslb<Row>> {
  if (records.length === 0) return [...rows];
  const managed = new Map(records.map((record) => [record.name, record]));
  const isManagedLua = (row: Row) => row.type === "LUA" && managed.has(row.name.toLowerCase());
  const merged: Array<WithGslb<Row>> = rows.filter((row) => !isManagedLua(row));
  for (const record of records) {
    const lua = rows.find((row) => isManagedLua(row) && row.name.toLowerCase() === record.name);
    merged.push({
      // Keeps a caller's extra row fields when there is a LUA row to take them from.
      ...(lua ?? ({} as Row)),
      name: lua?.name ?? record.name,
      type: GSLB_ROW_TYPE,
      ttl: record.ttl,
      // Searchable: the summary and every address.
      value: [
        describeCheck(record.config),
        GSLB_METHOD_LABEL[record.config.selector],
        ...record.config.groups.flat(),
      ].join(" "),
      disabled: false,
      recordIdx: -1,
      comment: lua?.comment ?? "",
      gslb: record,
    });
  }
  return merged;
}

/** A managed row answers to A / AAAA / LUA in the type filter. */
export function filterTypesOf(row: WithGslb<{ type: string }>): string[] {
  return row.gslb ? [...familiesOf(row.gslb.config), "LUA"] : [row.type];
}

export function managedNames(records: readonly LuaGslbRecordView[]): ReadonlySet<string> {
  return new Set(records.map((record) => record.name));
}

/** Why a row cannot be edited or deleted as an ordinary record, or null. */
export function gslbLockReason(
  zoneName: string,
  row: WithGslb<{ name: string; type: string }>,
  names: ReadonlySet<string>,
): string | null {
  const name = row.name.toLowerCase();
  const guarded = names.has(name) && isGuardedAt(zoneName.toLowerCase(), name, row.type);
  return row.gslb || guarded ? managedByGslbMessage(name) : null;
}

/** Why no name in this zone can be switched on or changed, or null. */
export function gslbUnavailableReason(context: GslbContext): string | null {
  if (!isLuaGslbZoneKind(context.zoneKind)) return "GSLB works in Native and Master zones only.";
  if (context.capability && !context.capability.available) {
    return context.capability.reason ?? "GSLB is unavailable on this backend.";
  }
  return null;
}

/** Why this name cannot be switched on, or null. A hint: the server decides. */
export function convertBlockReason(input: {
  context: GslbContext;
  zoneName: string;
  name: string;
  rrsets: ReadonlyArray<{
    name: string;
    type: string;
    ttl: number;
    records: Array<{ content: string; disabled?: boolean }>;
  }>;
}): string | null {
  const { context, zoneName, name } = input;
  return (
    gslbUnavailableReason(context) ??
    ineligibleReason({
      zoneName: zoneName.toLowerCase(),
      zoneKind: context.zoneKind,
      name: name.toLowerCase(),
      rrsets: input.rrsets,
      // Child zones on the same server are only known to the server.
      hostedZones: [],
      ownsLuaRRset: false,
    })
  );
}

export interface BaseRRset {
  name: string;
  type: string;
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
}

/** The read-only table's version of {@link mergeGslbRows}, one entry per RRset. */
export function mergeGslbRRsets<RRset extends BaseRRset>(
  rrsets: readonly RRset[],
  records: readonly LuaGslbRecordView[],
): Array<WithGslb<RRset | BaseRRset>> {
  if (records.length === 0) return [...rrsets];
  const names = managedNames(records);
  return [
    ...rrsets.filter((rr) => !(rr.type === "LUA" && names.has(rr.name.toLowerCase()))),
    ...records.map((record) => ({
      name: record.name,
      type: GSLB_ROW_TYPE,
      ttl: record.ttl,
      records: record.config.groups.flat().map((content) => ({ content })),
      gslb: record,
    })),
  ];
}
