/**
 * lib/lua-gslb/service.ts
 *
 * Switching GSLB on, changing it and switching it off for one name (ADR-0026).
 * The database, PowerDNS and the zone lock come in as ports, so every ordering
 * and failure path here runs in tests without either.
 *
 * Rules every path keeps:
 *   - The snapshot of the original records is committed before PowerDNS is
 *     touched, and is never overwritten.
 *   - A row is removed only when PowerDNS is known not to have the LUA record:
 *     the switch never applied, or the originals are confirmed back.
 *   - An unconfirmed write leaves the row in its intermediate state. Recovery is
 *     forward (repeat the request, or switch off); nothing is rolled back
 *     automatically.
 *   - LUA content is never read back. Only which types a name holds is checked.
 *
 * Not tested in the lab: HTTPS certificate verification.
 */

import "server-only";
import { AppError, LuaGslbSwitchError } from "@/lib/errors";
import { PdnsError, PdnsUpstreamError } from "@/lib/pdns/errors";
import { rrsetHash } from "@/lib/pdns/rrset-hash";
import { deleteRRset, replaceRRset, type RRsetPatch } from "@/lib/pdns/rrsets";
import { isReadOnlyZoneKind } from "@/lib/pdns/writable-kind";
import { droppedFamilies, ineligibleReason } from "./eligibility";
import { generateLuaGslbContents } from "./generate";
import {
  addressRRsetsAt,
  commentsOf,
  hasTypeAt,
  matchesSnapshot,
  rrsetsAt,
  snapshotOf,
  type ZoneRRset,
} from "./rrsets";
import {
  LUA_GSLB_DEFAULT_TTL,
  LUA_GSLB_MAX_TTL,
  LUA_GSLB_MIN_TTL,
  type LuaGslbError,
  type LuaGslbRecordState,
  type LuaGslbSettings,
  type LuaGslbSnapshotRRset,
} from "./types";
import { validateLuaGslbConfig } from "./validate";

export interface LuaGslbStoredRecord {
  id: string;
  name: string;
  settings: LuaGslbSettings;
  pendingSettings: LuaGslbSettings | null;
  snapshot: LuaGslbSnapshotRRset[];
  state: LuaGslbRecordState;
}

/** Rows of one (server or group, zone). Every method commits before resolving. */
export interface LuaGslbStorePort {
  find(name: string): Promise<LuaGslbStoredRecord | null>;
  /** Insert in state `enabling`. */
  create(input: {
    name: string;
    settings: LuaGslbSettings;
    snapshot: LuaGslbSnapshotRRset[];
  }): Promise<LuaGslbStoredRecord>;
  save(
    id: string,
    patch: {
      state: LuaGslbRecordState;
      settings?: LuaGslbSettings;
      pendingSettings?: LuaGslbSettings | null;
    },
  ): Promise<void>;
  /** Drop a row whose switch-on never reached PowerDNS. */
  discard(id: string): Promise<void>;
  /** State `active` with `settings`, plus the audit row, atomically. */
  confirm(
    record: LuaGslbStoredRecord,
    event: "enable" | "update",
    settings: LuaGslbSettings,
  ): Promise<LuaGslbStoredRecord>;
  /** Delete the row, plus the audit row (which keeps the snapshot), atomically. */
  remove(record: LuaGslbStoredRecord, event: "disable" | "forget"): Promise<void>;
}

export interface LuaGslbZoneState {
  kind: string;
  rrsets: ZoneRRset[];
}

export interface LuaGslbZonePort {
  /** @throws unless every daemon serving the zone can take a GSLB record. */
  assertCanWrite(): Promise<void>;
  /** @throws unless LUA records can be changed on the backend. */
  assertCanRemove(): Promise<void>;
  /** @throws {LuaGslbSwitchError} `zone_not_found`. */
  read(): Promise<LuaGslbZoneState>;
  hostedZoneNames(): Promise<string[]>;
  /** One PATCH request; PowerDNS errors come through unchanged. */
  patch(patches: RRsetPatch[]): Promise<void>;
  /** Events, record audit rows and NOTIFY for an applied patch. Never throws. */
  announce(patches: RRsetPatch[], before: LuaGslbZoneState): Promise<void>;
}

export interface LuaGslbPorts {
  /** Canonical zone name. */
  zoneName: string;
  store: LuaGslbStorePort;
  zone: LuaGslbZonePort;
  /** Runs `fn` under the zone lock. */
  lock<T>(fn: () => Promise<T>): Promise<T>;
}

export interface LuaGslbWriteRequest {
  /** Canonical owner name. */
  name: string;
  ttl?: number;
  /** Untrusted; an HTTP check may leave out `host`. */
  config: unknown;
  allowFamilyDrop?: boolean;
  /** Hashes of the A/AAAA RRsets the operator saw (ADR-0010). Switch-on only. */
  expected?: ReadonlyArray<{ type: string; hash: string }>;
}

const PATH_HOST = "check.host";

function invalid(errors: LuaGslbError[]): LuaGslbSwitchError {
  return new LuaGslbSwitchError("invalid_config", 400, "Invalid GSLB settings.", { errors });
}

/**
 * Validate and normalize the requested settings. An HTTP check without a host
 * uses the record's name (without the trailing dot).
 *
 * @throws {LuaGslbSwitchError} `invalid_config` with the validation errors.
 */
export function prepareLuaGslbSettings(request: {
  name: string;
  ttl?: number;
  config: unknown;
}): LuaGslbSettings {
  const ttl = request.ttl ?? LUA_GSLB_DEFAULT_TTL;
  if (!Number.isInteger(ttl) || ttl < LUA_GSLB_MIN_TTL || ttl > LUA_GSLB_MAX_TTL) {
    throw invalid([
      {
        path: "ttl",
        code: "out_of_range",
        message: `TTL must be ${LUA_GSLB_MIN_TTL}-${LUA_GSLB_MAX_TTL} seconds.`,
      },
    ]);
  }

  const { config, defaultedHost } = withDefaultHost(request.config, request.name);
  const result = validateLuaGslbConfig(config);
  if (!result.ok) {
    throw invalid(
      result.errors.map((error) =>
        defaultedHost && error.path === PATH_HOST
          ? { ...error, message: "The record name can't be used as the HTTP host; give one." }
          : error,
      ),
    );
  }
  return { ttl, config: result.config };
}

function withDefaultHost(
  config: unknown,
  name: string,
): { config: unknown; defaultedHost: boolean } {
  if (typeof config !== "object" || config === null || !("check" in config)) {
    return { config, defaultedHost: false };
  }
  const check = config.check;
  if (typeof check !== "object" || check === null || !("type" in check) || check.type !== "http") {
    return { config, defaultedHost: false };
  }
  const host = "host" in check ? check.host : undefined;
  if (host !== undefined && host !== "") return { config, defaultedHost: false };
  return {
    config: { ...config, check: { ...check, host: name.replace(/\.$/, "") } },
    defaultedHost: true,
  };
}

function luaPatch(
  name: string,
  settings: LuaGslbSettings,
  comments: Array<Record<string, unknown>>,
): RRsetPatch {
  return replaceRRset({
    name,
    type: "LUA",
    ttl: settings.ttl,
    records: generateLuaGslbContents(settings.config).map((content) => ({
      content,
      disabled: false,
    })),
    comments,
  });
}

function assertNoFamilyDrop(
  current: ReadonlyArray<"A" | "AAAA">,
  next: LuaGslbSettings,
  allow: boolean | undefined,
): void {
  const dropped = droppedFamilies(current, next.config.groups.flat());
  if (dropped.length > 0 && allow !== true) {
    throw new LuaGslbSwitchError(
      "family_drop",
      409,
      `The name answers ${dropped.join(" and ")} now, but the new settings have no such address. ` +
        "Send allowFamilyDrop to stop answering it.",
      { families: dropped },
    );
  }
}

function familiesOf(settings: LuaGslbSettings): Array<"A" | "AAAA"> {
  return settings.config.groups.flat().map((address) => (address.includes(":") ? "AAAA" : "A"));
}

function assertSeenByOperator(
  live: readonly ZoneRRset[],
  expected: LuaGslbWriteRequest["expected"],
): void {
  if (!expected) return;
  const changed =
    live.length !== expected.length ||
    live.some((rr) => expected.find((e) => e.type === rr.type)?.hash !== rrsetHash(rr));
  if (changed) {
    throw new LuaGslbSwitchError(
      "rrset_changed",
      409,
      "This record changed since it was loaded. Reload the zone and try again.",
    );
  }
}

function assertEligible(
  ports: LuaGslbPorts,
  name: string,
  zone: LuaGslbZoneState,
  hostedZones: string[],
  ownsLuaRRset: boolean,
): void {
  const reason = ineligibleReason({
    zoneName: ports.zoneName,
    zoneKind: zone.kind,
    name,
    rrsets: zone.rrsets,
    hostedZones,
    ownsLuaRRset,
  });
  if (reason) throw new LuaGslbSwitchError("not_eligible", 409, reason);
}

function changedOutside(message: string): LuaGslbSwitchError {
  return new LuaGslbSwitchError("changed_outside", 409, message);
}

/** A refusal that proves the request changed nothing, as far as one answer can. */
function isDefiniteRefusal(error: unknown): boolean {
  if (error instanceof AppError) return true; // refused before it was sent
  return error instanceof PdnsError && !(error instanceof PdnsUpstreamError);
}

function rejected(error: unknown): unknown {
  if (error instanceof AppError || !(error instanceof Error)) return error;
  // PdnsError messages are redacted at construction.
  return new LuaGslbSwitchError("pdns_rejected", 400, `PowerDNS: ${error.message}`);
}

function unconfirmed(): LuaGslbSwitchError {
  return new LuaGslbSwitchError(
    "pdns_state_unknown",
    502,
    "PowerDNS did not confirm the change. The original records are saved: " +
      "try again, or switch GSLB off.",
  );
}

async function tryRead(ports: LuaGslbPorts): Promise<LuaGslbZoneState | null> {
  try {
    return await ports.zone.read();
  } catch {
    // The caller treats an unreadable zone as unconfirmed and keeps the row.
    return null;
  }
}

/** PowerDNS already has the change; a failing database write must say so. */
async function record<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw new LuaGslbSwitchError(
      "pdns_state_unknown",
      502,
      "PowerDNS was updated but the panel could not record it. Try again, or switch GSLB off.",
      { cause: error instanceof Error ? error.name : "unknown" },
    );
  }
}

/** Switched on: the LUA record is there and no plain address is beside it. */
function hasSwitchedOn(zone: LuaGslbZoneState, name: string): boolean {
  return hasTypeAt(zone.rrsets, name, "LUA") && addressRRsetsAt(zone.rrsets, name).length === 0;
}

/** Original: no LUA record and exactly the saved address records. */
function isOriginal(
  zone: LuaGslbZoneState,
  name: string,
  snapshot: readonly LuaGslbSnapshotRRset[],
): boolean {
  return (
    !hasTypeAt(zone.rrsets, name, "LUA") &&
    matchesSnapshot(addressRRsetsAt(zone.rrsets, name), snapshot)
  );
}

/**
 * Switch GSLB on, or repeat a switch-on that was never confirmed.
 *
 * @throws {LuaGslbSwitchError} see `LuaGslbFailureCode`.
 */
export async function enableLuaGslb(
  ports: LuaGslbPorts,
  request: LuaGslbWriteRequest,
): Promise<LuaGslbStoredRecord> {
  const { name } = request;
  const settings = prepareLuaGslbSettings(request);
  return ports.lock(async () => {
    const existing = await ports.store.find(name);
    if (existing?.state === "disabling") {
      throw new LuaGslbSwitchError(
        "busy",
        409,
        "Switching GSLB off was not confirmed. Switch it off again first.",
      );
    }
    if (existing && existing.state !== "enabling") {
      throw new LuaGslbSwitchError("already_enabled", 409, "GSLB is already on for this name.");
    }
    await ports.zone.assertCanWrite();
    const zone = await ports.zone.read();
    assertEligible(ports, name, zone, await ports.zone.hostedZoneNames(), existing !== null);

    const live = addressRRsetsAt(zone.rrsets, name);
    let snapshot: LuaGslbSnapshotRRset[];
    if (existing) {
      // Never re-take the snapshot: after a half-done switch the zone may no
      // longer hold the originals.
      if (live.length > 0 && !matchesSnapshot(live, existing.snapshot)) {
        throw changedOutside("The address records of this name changed outside GSLB.");
      }
      snapshot = existing.snapshot;
    } else {
      assertSeenByOperator(live, request.expected);
      snapshot = snapshotOf(live);
    }
    assertNoFamilyDrop(
      snapshot.map((rr) => rr.type),
      settings,
      request.allowFamilyDrop,
    );

    const patches = [...live.map((rr) => deleteRRset(name, rr.type)), luaPatch(name, settings, [])];

    let row: LuaGslbStoredRecord;
    if (existing) {
      await ports.store.save(existing.id, { state: "enabling", settings });
      row = { ...existing, settings };
    } else {
      row = await ports.store.create({ name, settings, snapshot });
    }

    try {
      await ports.zone.patch(patches);
    } catch (error) {
      const after = await tryRead(ports);
      // A re-read proves this PATCH landed only if the name did not already look
      // switched on: a retry may find an earlier attempt's LUA record.
      const landed = after !== null && !hasSwitchedOn(zone, name) && hasSwitchedOn(after, name);
      if (!landed) {
        if (!isDefiniteRefusal(error) || !after) throw unconfirmed();
        // A row left from an earlier attempt stays: that attempt may have landed.
        if (existing) throw rejected(error);
        if (!isOriginal(after, name, snapshot)) throw unconfirmed();
        await ports.store.discard(row.id);
        throw rejected(error);
      }
    }

    await ports.zone.announce(patches, zone);
    return record(() => ports.store.confirm(row, "enable", settings));
  });
}

/**
 * Change the settings of a managed name. The snapshot is left alone.
 *
 * @throws {LuaGslbSwitchError} see `LuaGslbFailureCode`.
 */
export async function updateLuaGslb(
  ports: LuaGslbPorts,
  request: LuaGslbWriteRequest,
): Promise<LuaGslbStoredRecord> {
  const { name } = request;
  return ports.lock(async () => {
    const row = await ports.store.find(name);
    if (!row) throw new LuaGslbSwitchError("not_enabled", 404, "GSLB is not on for this name.");
    // An omitted TTL keeps the current one rather than falling back to the default.
    const ttl = request.ttl ?? (row.pendingSettings ?? row.settings).ttl;
    const settings = prepareLuaGslbSettings({ ...request, ttl });
    if (row.state === "enabling" || row.state === "disabling") {
      const action = row.state === "enabling" ? "on" : "off";
      throw new LuaGslbSwitchError(
        "busy",
        409,
        `Switching GSLB ${action} was not confirmed. Switch it ${action} again first.`,
      );
    }
    await ports.zone.assertCanWrite();
    const zone = await ports.zone.read();
    if (addressRRsetsAt(zone.rrsets, name).length > 0 || hasTypeAt(zone.rrsets, name, "CNAME")) {
      throw changedOutside("Records were added to this name outside GSLB. Remove them first.");
    }
    assertEligible(ports, name, zone, await ports.zone.hostedZoneNames(), true);
    // An unconfirmed update may already be live, so both versions count.
    assertNoFamilyDrop(
      [row.settings, row.pendingSettings].flatMap((s) => (s ? familiesOf(s) : [])),
      settings,
      request.allowFamilyDrop,
    );

    const lua = rrsetsAt(zone.rrsets, name).find((rr) => rr.type === "LUA");
    const patches = [luaPatch(name, settings, commentsOf(lua))];
    await ports.store.save(row.id, { state: "updating", pendingSettings: settings });
    try {
      await ports.zone.patch(patches);
    } catch (error) {
      // LUA is present before and after, so a re-read cannot settle an ambiguous
      // failure. A refusal is trusted only if the name's types are unchanged.
      const after = await tryRead(ports);
      const unchanged =
        after !== null &&
        hasTypeAt(after.rrsets, name, "LUA") === hasTypeAt(zone.rrsets, name, "LUA") &&
        addressRRsetsAt(after.rrsets, name).length === 0;
      if (!isDefiniteRefusal(error) || !unchanged) throw unconfirmed();
      await ports.store.save(row.id, {
        state: row.state,
        pendingSettings: row.pendingSettings,
      });
      throw rejected(error);
    }

    await ports.zone.announce(patches, zone);
    return record(() => ports.store.confirm(row, "update", settings));
  });
}

export interface LuaGslbDisableRequest {
  name: string;
  /** Restore even though the records were changed outside GSLB. */
  force?: boolean;
  /** Drop the panel's row and leave PowerDNS exactly as it is. */
  forget?: boolean;
}

/**
 * Switch GSLB off: write the snapshot back and delete the LUA record in one
 * PATCH, then remove the row.
 *
 * @throws {LuaGslbSwitchError} see `LuaGslbFailureCode`.
 */
export async function disableLuaGslb(
  ports: LuaGslbPorts,
  request: LuaGslbDisableRequest,
): Promise<{ restored: boolean }> {
  const { name } = request;
  return ports.lock(async () => {
    const row = await ports.store.find(name);
    if (!row) throw new LuaGslbSwitchError("not_enabled", 404, "GSLB is not on for this name.");
    if (request.forget) {
      await ports.store.remove(row, "forget");
      return { restored: false };
    }

    await ports.zone.assertCanRemove();
    const zone = await ports.zone.read();
    // A zone turned into a mirror would have the restore overwritten by AXFR.
    if (isReadOnlyZoneKind(zone.kind)) {
      throw new LuaGslbSwitchError(
        "not_eligible",
        409,
        `This is a ${zone.kind} zone now; its records come from its primary.`,
      );
    }
    const live = addressRRsetsAt(zone.rrsets, name);
    const hasLua = hasTypeAt(zone.rrsets, name, "LUA");

    // Already as it was: an earlier attempt landed, or the switch-on never did.
    if (isOriginal(zone, name, row.snapshot)) {
      await ports.store.remove(row, "disable");
      return { restored: false };
    }
    if (live.length > 0 && !matchesSnapshot(live, row.snapshot) && request.force !== true) {
      throw changedOutside(
        "The address records of this name changed outside GSLB. " +
          "Use force to overwrite them with the saved originals.",
      );
    }

    const restoredTypes = new Set<string>(row.snapshot.map((rr) => rr.type));
    const patches: RRsetPatch[] = [
      ...(hasLua ? [deleteRRset(name, "LUA")] : []),
      // Only reachable with force or alongside a LUA record: a type the name did
      // not have before GSLB.
      ...live.filter((rr) => !restoredTypes.has(rr.type)).map((rr) => deleteRRset(name, rr.type)),
      ...row.snapshot.map((rr) =>
        replaceRRset({
          name,
          type: rr.type,
          ttl: rr.ttl,
          records: rr.records,
          comments: rr.comments,
        }),
      ),
    ];

    await ports.store.save(row.id, { state: "disabling" });
    try {
      await ports.zone.patch(patches);
    } catch (error) {
      const after = await tryRead(ports);
      if (!after || !isOriginal(after, name, row.snapshot)) {
        if (!isDefiniteRefusal(error) || !after) throw unconfirmed();
        await ports.store.save(row.id, { state: row.state });
        throw rejected(error);
      }
    }

    await ports.zone.announce(patches, zone);
    await record(() => ports.store.remove(row, "disable"));
    return { restored: true };
  });
}
