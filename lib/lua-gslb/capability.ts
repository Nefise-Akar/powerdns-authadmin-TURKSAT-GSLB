/**
 * lib/lua-gslb/capability.ts
 *
 * What a PowerDNS daemon needs before a GSLB record may be written to a zone it
 * serves, primaries and secondaries alike (ADR-0026): 5.1 or newer (the
 * `empty` backup selector), LUA records enabled, and LUA record updates
 * allowed.
 *
 * Server-only because version parsing is. The I/O is the caller's.
 */

import "server-only";
import { buildVersionCache } from "@/lib/pdns/version";

const MINIMUM = { major: 5, minor: 1 };

export interface DaemonFacts {
  /** Server slug, for the message. */
  server: string;
  version: string;
  /** Daemon-wide or through the zone's metadata. */
  luaRecordsEnabled: boolean;
  luaRecordUpdatesAllowed: boolean;
}

export function isSupportedLuaGslbVersion(version: string): boolean {
  const { major, minor } = buildVersionCache(version, "").parsed;
  return major > MINIMUM.major || (major === MINIMUM.major && minor >= MINIMUM.minor);
}

/** @returns why the daemon cannot serve a GSLB record, or null. */
export function daemonProblem(facts: DaemonFacts): string | null {
  const { server } = facts;
  if (!isSupportedLuaGslbVersion(facts.version)) {
    return `GSLB needs PowerDNS 5.1 or newer; ${server} runs ${facts.version}.`;
  }
  if (!facts.luaRecordsEnabled) {
    return `LUA records are not enabled on ${server} (enable-lua-records or ENABLE-LUA-RECORDS).`;
  }
  if (!facts.luaRecordUpdatesAllowed) {
    return `${server} does not allow LUA record updates; set enable-lua-record-updates=yes.`;
  }
  return null;
}
