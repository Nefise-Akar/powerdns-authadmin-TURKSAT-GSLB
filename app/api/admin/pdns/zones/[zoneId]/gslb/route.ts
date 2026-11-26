/**
 * app/api/admin/pdns/zones/[zoneId]/gslb/route.ts
 *
 * LUA-record GSLB for the names of one zone (ADR-0026).
 *
 * GET    ?serverSlug=             - managed names and whether the backend can take more.
 * POST   {name, config, ttl?, …}  - switch on (or repeat an unconfirmed switch-on).
 * PATCH  {name, config, ttl?, …}  - change the settings.
 * DELETE ?name=&force=&forget=    - switch off. `force` overwrites records changed
 *                                   outside GSLB; `forget` only drops the panel's row.
 *
 * Errors are `{ error, details: { code } }`. A 502 `pdns_state_unknown` means
 * the switch was started and not confirmed. Auth: see `_context.ts`.
 */

import { headers } from "next/headers";
import { z, ZodError } from "zod";
import { getRequestContext } from "@/lib/client-ip";
import { listLuaGslbRecordsForZone } from "@/lib/db/repositories/lua-gslb-records";
import { horizonScopeFor } from "@/lib/db/repositories/zone-horizons";
import type { LuaGslbRecordRow } from "@/lib/db/schema";
import { LuaGslbSwitchError } from "@/lib/errors";
import { errorResponse } from "@/lib/http/error-response";
import { logger } from "@/lib/logger";
import {
  disableLuaGslb,
  enableLuaGslb,
  updateLuaGslb,
  type LuaGslbStoredRecord,
} from "@/lib/lua-gslb/service";
import { normalizeName } from "../rrsets/_shared";
import { resolveGslbContext, type GslbRouteContext } from "./_context";
import { cachedGslbCapability, luaGslbPorts } from "./_ports";

interface RouteContext {
  params: Promise<{ zoneId: string }>;
}

const updateSchema = z.strictObject({
  serverSlug: z.string().optional(),
  name: z.string().min(1).max(255),
  ttl: z.number().optional(),
  /** Validated by `validateLuaGslbConfig`, after an HTTP host is defaulted. */
  config: z.unknown(),
  allowFamilyDrop: z.boolean().optional(),
});

const enableSchema = updateSchema.extend({
  /** ADR-0010 hashes of the A/AAAA RRsets the operator saw. */
  expected: z
    .array(z.strictObject({ type: z.enum(["A", "AAAA"]), hash: z.string().max(64) }))
    .max(2)
    .optional(),
});

const flag = z
  .enum(["true", "false"])
  .optional()
  .transform((value) => value === "true");

const disableSchema = z.strictObject({
  serverSlug: z.string().optional(),
  name: z.string().min(1).max(255),
  force: flag,
  forget: flag,
});

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  try {
    return schema.parse(input);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new LuaGslbSwitchError("invalid_config", 400, "Invalid input.", {
        fieldErrors: z.flattenError(error).fieldErrors,
      });
    }
    throw error;
  }
}

function fail(error: unknown, context: string): Response {
  // `errorResponse` hides 5xx messages; the operator needs this one.
  if (error instanceof LuaGslbSwitchError && error.status >= 500) {
    logger.warn({ details: error.details }, context);
    return Response.json(
      { error: error.message, details: error.details },
      { status: error.status },
    );
  }
  return errorResponse(error, context);
}

function present(record: LuaGslbStoredRecord | LuaGslbRecordRow) {
  return {
    name: record.name,
    state: record.state,
    ttl: record.settings.ttl,
    config: record.settings.config,
    ...(record.pendingSettings ? { pending: record.pendingSettings } : {}),
    snapshot: record.snapshot.map(({ type, ttl, records }) => ({ type, ttl, records })),
  };
}

async function requestPorts(context: GslbRouteContext) {
  return luaGslbPorts(context, getRequestContext(await headers()));
}

export async function GET(request: Request, route: RouteContext): Promise<Response> {
  try {
    const url = new URL(request.url);
    const context = await resolveGslbContext(request, (await route.params).zoneId, {
      access: "read",
      serverSlug: () => Promise.resolve(url.searchParams.get("serverSlug")),
    });
    const [capability, rows] = await Promise.all([
      cachedGslbCapability(context.server),
      listLuaGslbRecordsForZone(horizonScopeFor(context.server), context.zoneName),
    ]);
    return Response.json({ capability, records: rows.map(present) });
  } catch (error) {
    return fail(error, "lua-gslb.list.error");
  }
}

/** The body is read once; auth runs before it is validated. */
async function writeRequest(request: Request, route: RouteContext) {
  const body: unknown = await request.json().catch(() => null);
  const context = await resolveGslbContext(request, (await route.params).zoneId, {
    access: "write",
    serverSlug: () =>
      Promise.resolve(
        typeof body === "object" && body !== null && "serverSlug" in body ? body.serverSlug : null,
      ),
  });
  return { body, context };
}

export async function POST(request: Request, route: RouteContext): Promise<Response> {
  try {
    const { body, context } = await writeRequest(request, route);
    const { serverSlug: _resolved, name, ...input } = parse(enableSchema, body);
    const record = await enableLuaGslb(await requestPorts(context), {
      ...input,
      name: normalizeName(name, context.zoneName),
    });
    return Response.json({ ok: true, record: present(record) }, { status: 201 });
  } catch (error) {
    return fail(error, "lua-gslb.enable.error");
  }
}

export async function PATCH(request: Request, route: RouteContext): Promise<Response> {
  try {
    const { body, context } = await writeRequest(request, route);
    const { serverSlug: _resolved, name, ...input } = parse(updateSchema, body);
    const record = await updateLuaGslb(await requestPorts(context), {
      ...input,
      name: normalizeName(name, context.zoneName),
    });
    return Response.json({ ok: true, record: present(record) });
  } catch (error) {
    return fail(error, "lua-gslb.update.error");
  }
}

export async function DELETE(request: Request, route: RouteContext): Promise<Response> {
  try {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    const context = await resolveGslbContext(request, (await route.params).zoneId, {
      access: "write",
      serverSlug: () => Promise.resolve(query["serverSlug"]),
      allowDisabled: query["forget"] === "true",
    });
    const input = parse(disableSchema, query);
    const result = await disableLuaGslb(await requestPorts(context), {
      name: normalizeName(input.name, context.zoneName),
      force: input.force,
      forget: input.forget,
    });
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return fail(error, "lua-gslb.disable.error");
  }
}
