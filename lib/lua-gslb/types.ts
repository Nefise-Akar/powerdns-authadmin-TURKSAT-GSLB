/**
 * lib/lua-gslb/types.ts
 *
 * Shapes for GSLB built on PowerDNS LUA records: the settings an operator picks,
 * and the validation result. `validate.ts` enforces the limits; `generate.ts`
 * turns a configuration into record content.
 *
 * Not tested in the lab: HTTPS certificate verification. See `README.md` for what
 * the PowerDNS source says about it.
 */

export type LuaGslbScheme = "http" | "https";

export interface LuaGslbTcpCheck {
  type: "tcp";
  port: number;
}

export interface LuaGslbHttpCheck {
  type: "http";
  scheme: LuaGslbScheme;
  host: string;
  /** Written into the URL only when given. */
  port?: number;
  path: string;
  stringMatch?: string;
  userAgent?: string;
  /** Real header names (`X-Api-Key`); the generator writes the Lua spelling. */
  headers?: Record<string, string>;
}

export type LuaGslbCheck = LuaGslbTcpCheck | LuaGslbHttpCheck;

export type LuaGslbSelector = "all" | "random" | "hashed";

export type LuaGslbBackupSelector = "empty" | "all" | "random";

export interface LuaGslbConfig {
  check: LuaGslbCheck;
  /** Address groups by priority: the first is primary, the rest are backups. */
  groups: string[][];
  selector: LuaGslbSelector;
  backupSelector: LuaGslbBackupSelector;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  minimumFailures?: number;
  failOnIncompleteCheck?: boolean;
}

export type LuaGslbErrorCode =
  | "required"
  | "invalid_type"
  | "invalid_value"
  | "unknown_field"
  | "out_of_range"
  | "empty_value"
  | "too_long"
  | "forbidden_character"
  | "invalid_host"
  | "invalid_path"
  | "invalid_header_name"
  | "forbidden_header"
  | "duplicate_header"
  | "too_many_headers"
  | "no_groups"
  | "empty_group"
  | "too_many_groups"
  | "too_many_members"
  | "invalid_ip"
  | "forbidden_address"
  | "duplicate_ip";

export interface LuaGslbError {
  /** Location in the input, e.g. `check.path` or `groups[1][0]`; empty for the root. */
  path: string;
  code: LuaGslbErrorCode;
  message: string;
}

export type LuaGslbValidationResult =
  | { ok: true; config: LuaGslbConfig }
  | { ok: false; errors: LuaGslbError[] };

/** What the panel stores for one managed name: the only source of truth. */
export interface LuaGslbSettings {
  ttl: number;
  config: LuaGslbConfig;
}

/** An A or AAAA RRset as it was before GSLB replaced it, written back verbatim. */
export interface LuaGslbSnapshotRRset {
  type: "A" | "AAAA";
  ttl: number;
  records: Array<{ content: string; disabled?: boolean }>;
  /** PowerDNS comment objects, passed through untouched. */
  comments: Array<Record<string, unknown>>;
}

/**
 * Where a managed name is in its life. Anything but `active` means a switch was
 * started and not confirmed: PowerDNS may or may not have it.
 */
export type LuaGslbRecordState = "enabling" | "active" | "updating" | "disabling";

export const LUA_GSLB_DEFAULT_TTL = 30;
export const LUA_GSLB_MIN_TTL = 5;
export const LUA_GSLB_MAX_TTL = 86_400;

/** Stable reasons a switch is refused or left unconfirmed; clients branch on these. */
export type LuaGslbFailureCode =
  | "invalid_config"
  | "pdns_rejected"
  | "zone_not_found"
  | "not_enabled"
  | "already_enabled"
  | "not_eligible"
  | "rrset_changed"
  | "changed_outside"
  | "family_drop"
  | "server_unsupported"
  | "managed_by_gslb"
  | "busy"
  | "pdns_state_unknown";

/** A managed name as the GSLB API and the zone page present it. */
export interface LuaGslbRecordView {
  /** Canonical owner name. */
  name: string;
  state: LuaGslbRecordState;
  ttl: number;
  config: LuaGslbConfig;
  /** Settings of an update PowerDNS has not confirmed. */
  pending?: LuaGslbSettings;
  snapshot: Array<Pick<LuaGslbSnapshotRRset, "type" | "ttl" | "records">>;
}

/** Whether a backend can take GSLB records, as far as its last probe knows. */
export interface LuaGslbCapability {
  available: boolean;
  reason: string | null;
}
