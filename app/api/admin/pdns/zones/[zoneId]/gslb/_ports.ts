/**
 * app/api/admin/pdns/zones/[zoneId]/gslb/_ports.ts
 *
 * The database and PowerDNS behind `lib/lua-gslb/service.ts`. Zone writes use
 * what the RRset PATCH route uses - the backend gateway, the zone event bus,
 * `record.*` audit rows and the best-effort NOTIFY - so a GSLB switch looks like
 * a record edit to everything downstream.
 */

import "server-only";
import { invalidateFleetScan } from "@/app/api/admin/pdns/auto-ptr/_scan";
import { appendAudit, type AppendAuditInput } from "@/lib/audit/log";
import { db } from "@/lib/db";
import {
  deleteLuaGslbRecord,
  findLuaGslbRecord,
  insertLuaGslbRecord,
  updateLuaGslbRecord,
} from "@/lib/db/repositories/lua-gslb-records";
import { listAllServersForCluster } from "@/lib/db/repositories/pdns-clusters";
import { horizonScopeFor } from "@/lib/db/repositories/zone-horizons";
import type { PdnsServer } from "@/lib/db/schema";
import { canonicalZoneName } from "@/lib/dns/zone-name";
import { ForbiddenError, LuaGslbSwitchError, ValidationError } from "@/lib/errors";
import { redact } from "@/lib/errors/redact";
import { logger } from "@/lib/logger";
import { daemonProblem, isSupportedLuaGslbVersion } from "@/lib/lua-gslb/capability";
import { withLuaGslbZoneLock } from "@/lib/lua-gslb/lock";
import type {
  LuaGslbPorts,
  LuaGslbStorePort,
  LuaGslbZonePort,
  LuaGslbZoneState,
} from "@/lib/lua-gslb/service";
import { PdnsError, PdnsNotFoundError } from "@/lib/pdns/errors";
import { assertLuaRecordsMutable } from "@/lib/pdns/lua-enablement";
import {
  areLuaRecordUpdatesLocked,
  ENABLE_LUA_RECORD_UPDATES_SETTING,
  ENABLE_LUA_RECORDS_SETTING,
  isLuaEnabledByZoneMetadata,
  isLuaEnabledGlobally,
} from "@/lib/pdns/metadata-policy";
import { zonePatchBody, type RRsetPatch } from "@/lib/pdns/rrsets";
import { isTransferredKind } from "@/lib/pdns/zone-kinds";
import { getBackendGateway } from "@/lib/realtime/backend-gateway";
import { publishZoneEvent } from "@/lib/realtime/event-bus";
import { scheduleImmediatePoll } from "@/lib/realtime/zone-poller";
import { newSystemRequestId, withRequestId } from "@/lib/request-context";
import { normalizeRRsetForAudit } from "../rrsets/_shared";
import type { GslbRouteContext } from "./_context";

type RequestInfo = AppendAuditInput["request"];

/** Every enabled server that may serve this zone: the whole group, or just the one. */
async function servingMembers(server: PdnsServer): Promise<PdnsServer[]> {
  if (!server.clusterId) return [server];
  const members = await listAllServersForCluster(server.clusterId);
  return members.filter((member) => member.disabledAt === null);
}

function unsupported(message: string): LuaGslbSwitchError {
  return new LuaGslbSwitchError("server_unsupported", 409, message);
}

function assertNotReadOnly(server: PdnsServer): void {
  // The gateway refuses the write too; refusing here avoids saving a row first.
  if (server.writeMode === "read_only") {
    throw new ForbiddenError(`Backend "${server.slug}" is marked read-only; writes are refused.`);
  }
}

/** Live check of one daemon. Anything unreadable counts as unsupported. */
async function assertDaemonCapable(
  member: PdnsServer,
  zoneName: string,
  isWriteTarget: boolean,
): Promise<void> {
  const client = getBackendGateway(member);
  try {
    if (!isWriteTarget) {
      try {
        await client.getZone(zoneName, { rrsets: false });
      } catch (error) {
        // A group member that doesn't host the zone never serves the record.
        if (error instanceof PdnsNotFoundError) return;
        throw error;
      }
    }
    const [info, config] = await Promise.all([client.serverInfo(), client.getConfig()]);
    const valueOf = (setting: string) => config.find((row) => row.name === setting)?.value;
    const luaRecordsEnabled =
      isLuaEnabledGlobally(valueOf(ENABLE_LUA_RECORDS_SETTING)) ||
      isLuaEnabledByZoneMetadata(await client.listZoneMetadata(zoneName));
    const problem = daemonProblem({
      server: member.slug,
      version: info.version,
      luaRecordsEnabled,
      luaRecordUpdatesAllowed: !areLuaRecordUpdatesLocked(
        valueOf(ENABLE_LUA_RECORD_UPDATES_SETTING),
      ),
    });
    if (problem) throw unsupported(problem);
  } catch (error) {
    if (error instanceof PdnsNotFoundError) {
      throw new LuaGslbSwitchError("zone_not_found", 404, "Zone not found on backend.");
    }
    if (error instanceof PdnsError) {
      throw unsupported(
        `Could not verify GSLB support on ${member.slug}: ${redact(error.message)}`,
      );
    }
    throw error;
  }
}

/**
 * Cheap answer for the list view, from the last probe of each member. Writes
 * repeat the check live.
 */
export async function cachedGslbCapability(
  server: PdnsServer,
): Promise<{ available: boolean; reason: string | null }> {
  const no = (reason: string) => ({ available: false, reason });
  if (server.writeMode === "read_only") return no(`${server.slug} is marked read-only.`);
  for (const member of await servingMembers(server)) {
    const version = member.versionCache?.version;
    if (!version) return no(`${member.slug} has not been probed yet.`);
    if (!isSupportedLuaGslbVersion(version)) {
      return no(`GSLB needs PowerDNS 5.1 or newer; ${member.slug} runs ${version}.`);
    }
    if (member.capabilities?.luaRecordUpdates === false) {
      return no(
        `${member.slug} does not allow LUA record updates; set enable-lua-record-updates=yes.`,
      );
    }
  }
  return { available: true, reason: null };
}

function storePort(context: GslbRouteContext, request: RequestInfo): LuaGslbStorePort {
  const { server, zoneName, user } = context;
  const scope = horizonScopeFor(server);
  const actor = { type: "user", id: user.id } as const;

  return {
    find: (name) => findLuaGslbRecord(scope, zoneName, name),
    create: ({ name, settings, snapshot }) =>
      insertLuaGslbRecord({
        ...scope,
        zoneName,
        name,
        settings,
        snapshot,
        state: "enabling",
        createdBy: user.id,
        updatedBy: user.id,
      }),
    async save(id, patch) {
      const row = await updateLuaGslbRecord(id, { ...patch, updatedBy: user.id });
      if (!row) throw new LuaGslbSwitchError("not_enabled", 404, "GSLB is not on for this name.");
    },
    discard: (id) => deleteLuaGslbRecord(id),
    confirm: (record, event, settings) =>
      db.transaction(async (tx) => {
        const row = await updateLuaGslbRecord(
          record.id,
          { state: "active", settings, pendingSettings: null, updatedBy: user.id },
          tx,
        );
        if (!row) throw new Error("lua_gslb_records row vanished while confirming.");
        await appendAudit(
          {
            actor,
            action: `lua-gslb.${event}`,
            resource: { type: "lua_gslb_record", id: record.id },
            before:
              event === "enable"
                ? { name: record.name, snapshot: record.snapshot }
                : { name: record.name, ...record.settings },
            after: { server: server.slug, zone: zoneName, name: record.name, ...settings },
            request,
          },
          tx,
        );
        return row;
      }),
    remove: (record, event) =>
      db.transaction(async (tx) => {
        await deleteLuaGslbRecord(record.id, tx);
        await appendAudit(
          {
            actor,
            action: `lua-gslb.${event}`,
            resource: { type: "lua_gslb_record", id: record.id },
            // The row is gone after this; the audit keeps the originals.
            before: {
              server: server.slug,
              zone: zoneName,
              name: record.name,
              state: record.state,
              ...record.settings,
              snapshot: record.snapshot,
            },
            request,
          },
          tx,
        );
      }),
  };
}

function zonePort(context: GslbRouteContext, request: RequestInfo): LuaGslbZonePort {
  const { server, zoneName, user } = context;
  const client = getBackendGateway(server);

  return {
    async assertCanWrite() {
      assertNotReadOnly(server);
      await assertDaemonCapable(server, zoneName, true);
      for (const member of await servingMembers(server)) {
        if (member.id !== server.id) await assertDaemonCapable(member, zoneName, false);
      }
    },

    async assertCanRemove() {
      assertNotReadOnly(server);
      try {
        await assertLuaRecordsMutable(client);
      } catch (error) {
        if (error instanceof ValidationError) throw unsupported(error.message);
        throw error;
      }
    },

    async read() {
      try {
        const zone = await client.getZone(zoneName);
        return { kind: zone.kind, rrsets: zone.rrsets ?? [] };
      } catch (error) {
        if (error instanceof PdnsNotFoundError) {
          throw new LuaGslbSwitchError("zone_not_found", 404, "Zone not found on backend.");
        }
        throw error;
      }
    },

    async hostedZoneNames() {
      return (await client.listZones()).map((zone) => canonicalZoneName(zone.name));
    },

    patch: (patches) => client.patchZone(zoneName, zonePatchBody(...patches)),

    async announce(patches, before) {
      try {
        publishZoneEvent({
          type: "zone.updated",
          zone: zoneName,
          serverSlug: server.slug,
          actor: user.email,
          at: new Date().toISOString(),
        });
        scheduleImmediatePoll();
        invalidateFleetScan();
        await auditRRsets(context, request, patches, before);
        if (isTransferredKind(before.kind)) notify(context);
      } catch (error) {
        // PowerDNS has applied the change; bookkeeping must not fail the request.
        logger.warn(
          { server: server.slug, zone: zoneName, error: errorMessage(error) },
          "lua-gslb.announce.failed",
        );
      }
    },
  };
}

async function auditRRsets(
  { server, zoneName, user }: GslbRouteContext,
  request: RequestInfo,
  patches: RRsetPatch[],
  before: LuaGslbZoneState,
): Promise<void> {
  const priorByKey = new Map(before.rrsets.map((rr) => [`${rr.name}|${rr.type}`, rr]));
  const results = await Promise.allSettled(
    patches.map((patch) => {
      const key = `${patch.name}|${patch.type}`;
      const prior = priorByKey.get(key);
      const isDelete = patch.changetype === "DELETE";
      return appendAudit({
        actor: { type: "user", id: user.id },
        action: isDelete ? "record.delete" : prior ? "record.update" : "record.create",
        resource: { type: "rrset", id: `${server.slug}:${zoneName}:${key}` },
        before: prior ? normalizeRRsetForAudit(prior) : null,
        after: isDelete
          ? null
          : {
              name: patch.name,
              type: patch.type,
              ttl: patch.ttl,
              records: patch.records,
              comments: patch.comments,
            },
        request,
      });
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      logger.warn(
        { server: server.slug, zone: zoneName, error: errorMessage(result.reason) },
        "lua-gslb.audit.failed",
      );
    }
  }
}

function notify({ server, zoneName }: GslbRouteContext): void {
  void withRequestId(newSystemRequestId(), async () => {
    try {
      await getBackendGateway(server).notifyZone(zoneName);
    } catch (error) {
      logger.warn(
        { server: server.slug, zone: zoneName, error: errorMessage(error) },
        "lua-gslb.notify.failed",
      );
    }
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? redact(error.message) : "unknown";
}

export function luaGslbPorts(context: GslbRouteContext, request: RequestInfo): LuaGslbPorts {
  const scope = horizonScopeFor(context.server);
  return {
    zoneName: context.zoneName,
    store: storePort(context, request),
    zone: zonePort(context, request),
    lock: (fn) => withLuaGslbZoneLock(scope, context.zoneName, fn),
  };
}
