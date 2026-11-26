/**
 * app/(app)/zones/[zoneId]/_components/gslb/gslb-form.ts
 *
 * The GSLB dialog's state and its translation to and from the API's settings
 * (ADR-0026). Pure. Field rules are not repeated here: the draft goes through
 * the same check the server runs.
 */

import { normalizeName } from "@/app/api/admin/pdns/zones/[zoneId]/rrsets/_shared";
import { droppedFamilies } from "@/lib/lua-gslb/eligibility";
import { checkLuaGslbSettings, defaultHttpHost } from "@/lib/lua-gslb/settings";
import {
  LUA_GSLB_DEFAULT_TTL,
  type LuaGslbBackupSelector,
  type LuaGslbError,
  type LuaGslbRecordView,
  type LuaGslbSelector,
  type LuaGslbSettings,
} from "@/lib/lua-gslb/types";

export type CheckType = "tcp" | "http" | "https";

/** Everything the dialog edits; numbers stay text until they are checked. */
export interface GslbDraft {
  /** As typed: relative, `@`, or fully qualified. */
  name: string;
  ttl: string;
  checkType: CheckType;
  port: string;
  path: string;
  stringMatch: string;
  host: string;
  userAgent: string;
  headers: Array<{ name: string; value: string }>;
  /** One textarea per group, primary first; one address per line. */
  groups: string[];
  selector: LuaGslbSelector;
  backupSelector: LuaGslbBackupSelector;
  timeout: string;
  interval: string;
  minimumFailures: string;
  failOnIncompleteCheck: boolean;
}

export function newDraft(name = "", addresses: readonly string[] = []): GslbDraft {
  return {
    name,
    ttl: String(LUA_GSLB_DEFAULT_TTL),
    checkType: "tcp",
    port: "443",
    path: "/",
    stringMatch: "",
    host: "",
    userAgent: "",
    headers: [],
    groups: [addresses.join("\n")],
    selector: "all",
    backupSelector: "all",
    timeout: "",
    interval: "",
    minimumFailures: "",
    failOnIncompleteCheck: false,
  };
}

const text = (value: number | undefined) => (value === undefined ? "" : String(value));

/** A draft showing stored settings. A host equal to the default shows empty. */
export function draftFromSettings(
  name: string,
  settings: LuaGslbSettings,
  ownerName: string,
): GslbDraft {
  const { config } = settings;
  const { check } = config;
  const draft: GslbDraft = {
    ...newDraft(name),
    ttl: String(settings.ttl),
    groups: config.groups.map((group) => group.join("\n")),
    selector: config.selector,
    backupSelector: config.backupSelector,
    timeout: text(config.timeoutSeconds),
    interval: text(config.intervalSeconds),
    minimumFailures: text(config.minimumFailures),
    failOnIncompleteCheck: config.failOnIncompleteCheck === true,
  };
  if (check.type === "tcp") return { ...draft, checkType: "tcp", port: String(check.port) };
  return {
    ...draft,
    checkType: check.scheme,
    port: text(check.port),
    path: check.path,
    stringMatch: check.stringMatch ?? "",
    host: check.host === defaultHttpHost(ownerName) ? "" : check.host,
    userAgent: check.userAgent ?? "",
    headers: Object.entries(check.headers ?? {}).map(([header, value]) => ({
      name: header,
      value,
    })),
  };
}

/** The canonical owner name the server will derive from what was typed. */
export function ownerNameOf(typed: string, zoneName: string): string {
  return normalizeName(typed, zoneName);
}

/** Non-empty lines of a group, with the line number each came from (from 1). */
export function groupLines(group: string): Array<{ line: number; address: string }> {
  return group
    .split("\n")
    .map((raw, index) => ({ line: index + 1, address: raw.trim() }))
    .filter((entry) => entry.address !== "");
}

export function addressesOf(draft: GslbDraft): string[] {
  return draft.groups.flatMap((group) => groupLines(group).map((entry) => entry.address));
}

const optionalNumber = (value: string) => (value.trim() === "" ? undefined : Number(value));

function usedHeaders(draft: GslbDraft) {
  return draft.headers.filter((header) => header.name !== "" || header.value !== "");
}

/** The request `config`. Empty optional fields are left out. */
export function configFromDraft(draft: GslbDraft): Record<string, unknown> {
  const port = optionalNumber(draft.port);
  const headers = usedHeaders(draft);
  const check =
    draft.checkType === "tcp"
      ? { type: "tcp", ...(port === undefined ? {} : { port }) }
      : {
          type: "http",
          scheme: draft.checkType,
          path: draft.path === "" ? "/" : draft.path,
          ...(port === undefined ? {} : { port }),
          ...(draft.host === "" ? {} : { host: draft.host }),
          ...(draft.stringMatch === "" ? {} : { stringMatch: draft.stringMatch }),
          ...(draft.userAgent === "" ? {} : { userAgent: draft.userAgent }),
          ...(headers.length === 0
            ? {}
            : // fromEntries keeps a `__proto__` header an own key, so it is rejected, not lost.
              { headers: Object.fromEntries(headers.map((h) => [h.name, h.value])) }),
        };
  const timeoutSeconds = optionalNumber(draft.timeout);
  const intervalSeconds = optionalNumber(draft.interval);
  const minimumFailures = optionalNumber(draft.minimumFailures);
  return {
    check,
    groups: draft.groups.map((group) => groupLines(group).map((entry) => entry.address)),
    selector: draft.selector,
    backupSelector: draft.backupSelector,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(intervalSeconds === undefined ? {} : { intervalSeconds }),
    ...(minimumFailures === undefined ? {} : { minimumFailures }),
    ...(draft.failOnIncompleteCheck ? { failOnIncompleteCheck: true } : {}),
  };
}

export function ttlOf(draft: GslbDraft): number {
  return draft.ttl.trim() === "" ? Number.NaN : Number(draft.ttl);
}

export type DraftCheck =
  | { ok: true; settings: LuaGslbSettings }
  | { ok: false; errors: LuaGslbError[] };

/** The server's check, plus what turning header rows into an object would hide. */
export function checkDraft(draft: GslbDraft, ownerName: string): DraftCheck {
  const result = checkLuaGslbSettings({
    name: ownerName,
    ttl: ttlOf(draft),
    config: configFromDraft(draft),
  });
  const names = draft.checkType === "tcp" ? [] : usedHeaders(draft).map((h) => h.name);
  if (new Set(names).size === names.length) return result;
  return {
    ok: false,
    errors: [
      ...(result.ok ? [] : result.errors),
      {
        path: "check.headers",
        code: "duplicate_header",
        message: "A header is given more than once.",
      },
    ],
  };
}

export type GslbField =
  | "name"
  | "ttl"
  | "checkType"
  | "port"
  | "path"
  | "stringMatch"
  | "host"
  | "userAgent"
  | "headers"
  | "groups"
  | `group-${number}`
  | "selector"
  | "backupSelector"
  | "timeout"
  | "interval"
  | "minimumFailures"
  | "failOnIncompleteCheck"
  | "form";

const FIELD_OF_PATH: Record<string, GslbField> = {
  name: "name",
  ttl: "ttl",
  "check.type": "checkType",
  "check.scheme": "checkType",
  "check.port": "port",
  "check.path": "path",
  "check.stringMatch": "stringMatch",
  "check.host": "host",
  "check.userAgent": "userAgent",
  groups: "groups",
  selector: "selector",
  backupSelector: "backupSelector",
  timeoutSeconds: "timeout",
  intervalSeconds: "interval",
  minimumFailures: "minimumFailures",
  failOnIncompleteCheck: "failOnIncompleteCheck",
};

/** Put each error next to its field. Address errors name the line they are on. */
export function errorsByField(
  errors: readonly LuaGslbError[],
  draft: GslbDraft,
): Map<GslbField, string[]> {
  const byField = new Map<GslbField, string[]>();
  const add = (field: GslbField, message: string) => {
    byField.set(field, [...(byField.get(field) ?? []), message]);
  };
  for (const error of errors) {
    const group = /^groups\[(\d+)\](?:\[(\d+)\])?$/.exec(error.path);
    if (group) {
      const index = Number(group[1]);
      const lines = groupLines(draft.groups[index] ?? "");
      const entry = group[2] === undefined ? undefined : lines[Number(group[2])];
      add(`group-${index}`, entry ? `Line ${entry.line}: ${error.message}` : error.message);
    } else if (error.path === "check.headers" || error.path.startsWith("check.headers.")) {
      const header = error.path.slice("check.headers.".length);
      add("headers", header ? `${header}: ${error.message}` : error.message);
    } else {
      const field = FIELD_OF_PATH[error.path];
      if (field) add(field, error.message);
      else add("form", error.path ? `${error.path}: ${error.message}` : error.message);
    }
  }
  return byField;
}

/** Families answered now (`current`) that the draft's addresses would not answer. */
export function droppedByDraft(
  current: ReadonlyArray<"A" | "AAAA">,
  draft: GslbDraft,
): Array<"A" | "AAAA"> {
  const addresses = addressesOf(draft);
  return addresses.length === 0 ? [] : droppedFamilies(current, addresses);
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
