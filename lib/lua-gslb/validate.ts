/**
 * lib/lua-gslb/validate.ts
 *
 * Validation and normalization of a GSLB configuration.
 *
 * This is a security boundary: host, path, match string, user agent and header
 * names and values end up inside Lua source that PowerDNS executes. Quotes,
 * backslashes and control characters are rejected outright, never escaped, and
 * every object is strict so an unknown option cannot ride along.
 *
 * Dependency-free apart from Zod and pure helpers (no "server-only") so a form
 * can share it.
 *
 * Not tested in the lab: HTTPS certificate verification.
 */

// Must come first: it configures Zod before the schemas below are built.
import "./zod-jitless";
import { z } from "zod";
import { parseMemberAddress } from "./address";
import type { LuaGslbError, LuaGslbErrorCode, LuaGslbValidationResult } from "./types";

export const MAX_GSLB_GROUPS = 8;
export const MAX_GSLB_MEMBERS = 32;
export const MAX_GSLB_HEADERS = 10;

const MAX_HOST_LENGTH = 253;
const MAX_PATH_LENGTH = 255;
const MAX_STRING_MATCH_LENGTH = 128;
const MAX_USER_AGENT_LENGTH = 128;
const MAX_HEADER_NAME_LENGTH = 64;
const MAX_HEADER_VALUE_LENGTH = 256;

// Quotes, backslash, and the C0, DEL and C1 control ranges.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARACTER = /['"\\\u0000-\u001f\u007f-\u009f]/;
/** Printable ASCII (0x20-0x7E) minus the quotes and backslash. */
const SAFE_TEXT = /^[\x20\x21\x23-\x26\x28-\x5b\x5d-\x7e]*$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const PATH = /^\/[A-Za-z0-9\-._~/?&=%:@+,!]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;

/**
 * A header name becomes a bare Lua table key (`-` written as `_`). Lua rejects a
 * key that starts with a digit or is a reserved word, which would break the
 * whole record at query time.
 */
const LUA_RESERVED_WORDS: ReadonlySet<string> = new Set(
  (
    "and break do else elseif end false for function goto if in local nil not or " +
    "repeat return then true until while"
  ).split(" "),
);

type Report = (code: LuaGslbErrorCode, message: string, path?: Array<string | number>) => void;

function reporter(context: z.RefinementCtx): Report {
  return (code, message, path = []) => {
    context.addIssue({ code: "custom", message, path, params: { code } });
  };
}

/** A string that must match `pattern` and may never carry a forbidden character. */
function patternText(options: {
  pattern: RegExp;
  maximum: number;
  code: LuaGslbErrorCode;
  message: string;
}) {
  return z.string().superRefine((value, context) => {
    const report = reporter(context);
    if (value === "") report("empty_value", "Must not be empty.");
    else if (FORBIDDEN_CHARACTER.test(value)) {
      report("forbidden_character", "Quotes, backslashes and control characters are not allowed.");
    } else if (value.length > options.maximum) {
      report("too_long", `Must be at most ${options.maximum} characters.`);
    } else if (!options.pattern.test(value)) report(options.code, options.message);
  });
}

function checkFreeText(value: string, maximum: number, report: Report, path: string[] = []): void {
  if (value === "") report("empty_value", "Must not be empty.", path);
  else if (!SAFE_TEXT.test(value)) {
    report(
      "forbidden_character",
      "Only printable ASCII without quotes or backslashes is allowed.",
      path,
    );
  } else if (value.length > maximum) {
    report("too_long", `Must be at most ${maximum} characters.`, path);
  }
}

function freeText(maximum: number) {
  return z.string().superRefine((value, context) => {
    checkFreeText(value, maximum, reporter(context));
  });
}

function integer(minimum: number, maximum: number) {
  return z.number().int().min(minimum).max(maximum);
}

// Walked by hand: `z.record` silently drops a `__proto__` key instead of rejecting it.
const headersSchema = z.unknown().transform((input, context) => {
  const report = reporter(context);
  const prototype: unknown =
    typeof input === "object" && input !== null ? Object.getPrototypeOf(input) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    report("invalid_type", "Headers must be an object of name/value strings.");
    return z.NEVER;
  }

  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_GSLB_HEADERS) {
    report("too_many_headers", `At most ${MAX_GSLB_HEADERS} headers are allowed.`);
    return z.NEVER;
  }

  const seen = new Set<string>();
  const headers: Array<[string, string]> = [];
  for (const [name, value] of entries) {
    // JSON-quoted so a rejected name cannot put control characters into a message.
    const label = JSON.stringify(name.slice(0, MAX_HEADER_NAME_LENGTH));
    const lower = name.toLowerCase();
    if (FORBIDDEN_CHARACTER.test(name)) {
      report("forbidden_character", `Header name ${label} contains a forbidden character.`);
    } else if (name.length > MAX_HEADER_NAME_LENGTH || !HEADER_NAME.test(name)) {
      report(
        "invalid_header_name",
        `Header name ${label} must be 1-${MAX_HEADER_NAME_LENGTH} letters, digits or hyphens.`,
      );
    } else if (/^[0-9]/.test(name) || LUA_RESERVED_WORDS.has(name)) {
      report(
        "invalid_header_name",
        `Header name ${label} cannot start with a digit or be a Lua reserved word.`,
      );
    } else if (lower === "host") {
      report("forbidden_header", "The Host header cannot be set; use the check host.", [name]);
    } else if (seen.has(lower)) {
      report("duplicate_header", `Header ${label} is given more than once.`, [name]);
    } else if (typeof value !== "string") {
      report("invalid_type", "Header value must be a string.", [name]);
    } else {
      seen.add(lower);
      checkFreeText(value, MAX_HEADER_VALUE_LENGTH, report, [name]);
      headers.push([name, value]);
    }
  }

  // Sorted so the same headers always produce the same record text.
  headers.sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(headers);
});

const groupsSchema = z.array(z.array(z.string())).transform((groups, context) => {
  const report = reporter(context);
  if (groups.length === 0) report("no_groups", "At least one address group is required.");
  if (groups.length > MAX_GSLB_GROUPS) {
    report("too_many_groups", `At most ${MAX_GSLB_GROUPS} address groups are allowed.`);
    return z.NEVER;
  }
  const memberCount = groups.reduce((total, group) => total + group.length, 0);
  if (memberCount > MAX_GSLB_MEMBERS) {
    report("too_many_members", `At most ${MAX_GSLB_MEMBERS} addresses are allowed in total.`);
    return z.NEVER;
  }

  const seen = new Set<string>();
  return groups.map((group, groupIndex) => {
    if (group.length === 0) {
      report("empty_group", "An address group must not be empty.", [groupIndex]);
    }
    return group.map((text, memberIndex) => {
      const path = [groupIndex, memberIndex];
      if (FORBIDDEN_CHARACTER.test(text)) {
        report(
          "forbidden_character",
          "Quotes, backslashes and control characters are not allowed.",
          path,
        );
        return text;
      }
      const member = parseMemberAddress(text);
      if (!member) {
        report("invalid_ip", "Not a valid IPv4 or IPv6 address.", path);
        return text;
      }
      if (!member.usable) {
        report(
          "forbidden_address",
          "Unspecified, loopback, multicast and broadcast addresses are not allowed.",
          path,
        );
      }
      if (seen.has(member.address)) {
        report("duplicate_ip", `Address ${member.address} is listed more than once.`, path);
      }
      seen.add(member.address);
      return member.address;
    });
  });
});

const tcpCheckSchema = z.strictObject({
  type: z.literal("tcp"),
  port: integer(1, 65535),
});

const httpCheckSchema = z.strictObject({
  type: z.literal("http"),
  scheme: z.enum(["http", "https"]),
  host: patternText({
    pattern: HOST,
    maximum: MAX_HOST_LENGTH,
    code: "invalid_host",
    message: "Host may contain only letters, digits, dots and hyphens.",
  }),
  port: integer(1, 65535).optional(),
  path: patternText({
    pattern: PATH,
    maximum: MAX_PATH_LENGTH,
    code: "invalid_path",
    message: "Path must start with '/' and use only URL path and query characters.",
  }),
  stringMatch: freeText(MAX_STRING_MATCH_LENGTH).optional(),
  userAgent: freeText(MAX_USER_AGENT_LENGTH).optional(),
  headers: headersSchema.optional(),
});

const configSchema = z.strictObject({
  check: z.discriminatedUnion("type", [tcpCheckSchema, httpCheckSchema]),
  groups: groupsSchema,
  selector: z.enum(["all", "random", "hashed"]),
  backupSelector: z.enum(["empty", "all", "random"]),
  timeoutSeconds: integer(1, 10).optional(),
  intervalSeconds: integer(1, 300).optional(),
  minimumFailures: integer(1, 10).optional(),
  failOnIncompleteCheck: z.boolean().optional(),
});

/**
 * Validate an untrusted GSLB configuration. The input is never modified.
 *
 * @returns on success a fresh, normalized copy: canonical addresses, headers
 *   sorted by name, an empty header object dropped. On failure every problem
 *   found, each with a stable `code`.
 * @example
 *   validateLuaGslbConfig({ check: { type: "tcp", port: 443 }, groups: [["10.0.0.1"]],
 *     selector: "all", backupSelector: "empty" }) // { ok: true, config: { … } }
 */
export function validateLuaGslbConfig(input: unknown): LuaGslbValidationResult {
  const parsed = configSchema.safeParse(input, { reportInput: true });
  const errors = [
    ...protoKeyErrors(input),
    ...(parsed.success ? [] : parsed.error.issues.flatMap(toErrors)),
  ];
  if (!parsed.success || errors.length > 0) return { ok: false, errors };
  const config = parsed.data;
  if (config.check.type === "http" && Object.keys(config.check.headers ?? {}).length === 0) {
    delete config.check.headers;
  }
  return { ok: true, config };
}

/** Zod skips an own `__proto__` key even on a strict object, so look for it here. */
function protoKeyErrors(input: unknown): LuaGslbError[] {
  const check: unknown =
    typeof input === "object" && input !== null && "check" in input ? input.check : undefined;
  return [
    { value: input, path: "__proto__" },
    { value: check, path: "check.__proto__" },
  ]
    .filter(
      ({ value }) =>
        typeof value === "object" && value !== null && Object.hasOwn(value, "__proto__"),
    )
    .map(({ path }): LuaGslbError => ({ path, code: "unknown_field", message: "Unknown field." }));
}

function formatPath(segments: readonly PropertyKey[]): string {
  return segments.reduce<string>((path, segment) => {
    if (typeof segment === "number") return `${path}[${segment}]`;
    return path === "" ? String(segment) : `${path}.${String(segment)}`;
  }, "");
}

/** Translate Zod's issue vocabulary into the module's stable codes. */
function toErrors(issue: z.core.$ZodIssue): LuaGslbError[] {
  const path = formatPath(issue.path);
  const isMissing =
    (issue.code === "invalid_type" || issue.code === "invalid_value") && issue.input === undefined;
  const error = (code: LuaGslbErrorCode, message: string): LuaGslbError[] => [
    { path, code, message },
  ];

  if (isMissing) return error("required", "This field is required.");
  switch (issue.code) {
    case "custom":
      return error(issue.params?.["code"] as LuaGslbErrorCode, issue.message);
    case "unrecognized_keys":
      return issue.keys.map((key) => ({
        path: formatPath([...issue.path, key.slice(0, MAX_HEADER_NAME_LENGTH)]),
        code: "unknown_field",
        message: "Unknown field.",
      }));
    case "invalid_type":
      return error("invalid_type", `Expected ${issue.expected}.`);
    case "too_small":
    case "too_big":
      return error("out_of_range", "Number is out of range.");
    default:
      // Enum, literal and discriminator mismatches.
      return error("invalid_value", "Value is not one of the allowed options.");
  }
}
