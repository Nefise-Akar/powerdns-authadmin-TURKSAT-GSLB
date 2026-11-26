/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-api.ts
 *
 * Browser calls to the GSLB routes. Unlike `mutate`, a failure keeps the
 * `details` the dialogs branch on: the code, the field errors and the families.
 */

import { apiFetch } from "@/lib/client/api-fetch";
import type { LuaGslbError, LuaGslbRecordView } from "@/lib/lua-gslb/types";

export interface GslbFailure {
  /** 0 when the request never got an answer. */
  status: number;
  code: string | null;
  message: string;
  errors: LuaGslbError[];
  /** For `family_drop`. */
  families: string[];
}

export type GslbResult<T> = { ok: true; data: T } | { ok: false; failure: GslbFailure };

export function gslbUrl(zoneIdEncoded: string, query?: Record<string, string>): string {
  const base = `/api/admin/pdns/zones/${zoneIdEncoded}/gslb`;
  return query ? `${base}?${new URLSearchParams(query).toString()}` : base;
}

const TITLES: Record<string, string> = {
  invalid_config: "Check the settings",
  pdns_rejected: "PowerDNS refused the change",
  zone_not_found: "Zone not found on the backend",
  not_enabled: "GSLB is no longer on",
  already_enabled: "GSLB is already on",
  not_eligible: "This name can't use GSLB",
  rrset_changed: "The records changed",
  changed_outside: "Changed outside GSLB",
  family_drop: "An address family would stop answering",
  server_unsupported: "This backend can't take GSLB",
  busy: "Another change is in progress",
  pdns_state_unknown: "Not confirmed",
};

export function failureTitle(failure: GslbFailure): string {
  if (failure.status === 403) return "Not allowed";
  return TITLES[failure.code ?? ""] ?? "Request failed";
}

interface ErrorBody {
  error?: unknown;
  details?: {
    code?: unknown;
    errors?: unknown;
    families?: unknown;
    fieldErrors?: Record<string, string[]>;
  };
}

export async function gslbRequest<T = unknown>(
  url: string,
  init: { method: "POST" | "PATCH" | "DELETE"; body?: unknown },
): Promise<GslbResult<T>> {
  const failed = (failure: Partial<GslbFailure>): GslbResult<T> => ({
    ok: false,
    failure: {
      status: 0,
      code: null,
      message: "Could not reach the server.",
      errors: [],
      families: [],
      ...failure,
    },
  });

  let response: Response;
  try {
    response = await apiFetch(url, {
      method: init.method,
      ...(init.body === undefined
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(init.body),
          }),
    });
  } catch {
    return failed({});
  }
  const body = (await response.json().catch(() => null)) as (ErrorBody & T) | null;
  if (response.ok) return { ok: true, data: body as T };

  const details = body?.details;
  const fieldErrors = Object.entries(details?.fieldErrors ?? {}).flatMap(([path, messages]) =>
    messages.map((message) => ({ path, code: "invalid_value" as const, message })),
  );
  return failed({
    status: response.status,
    code: typeof details?.code === "string" ? details.code : null,
    message: typeof body?.error === "string" ? body.error : "Unexpected error.",
    errors: Array.isArray(details?.errors) ? (details.errors as LuaGslbError[]) : fieldErrors,
    families: Array.isArray(details?.families) ? (details.families as string[]) : [],
  });
}

/**
 * The request that repeats an unconfirmed switch-on or update. A switch-off has
 * none: it goes through the switch-off dialog.
 */
export function retryRequest(
  record: LuaGslbRecordView,
): { method: "POST" | "PATCH"; body: { name: string; ttl: number; config: unknown } } | null {
  if (record.state === "enabling") {
    return { method: "POST", body: { name: record.name, ttl: record.ttl, config: record.config } };
  }
  if (record.state !== "updating") return null;
  const { ttl, config } = record.pending ?? record;
  return { method: "PATCH", body: { name: record.name, ttl, config } };
}
