/**
 * lib/lua-gslb/generate.ts
 *
 * Turns a GSLB configuration into the content of a PowerDNS LUA RRset: one
 * `A "…"` row for the IPv4 members and one `AAAA "…"` row for the IPv6 ones.
 * The text is write-only. PowerDNS may normalize what it stores, so nothing
 * parses or compares it.
 *
 * Not tested in the lab: HTTPS certificate verification and
 * `failOnIncompleteCheck`. The PowerDNS 5.1.5 source shows HTTPS checks do not
 * verify certificates; see `README.md`.
 *
 * @see https://doc.powerdns.com/authoritative/lua-records/functions.html
 */

import { ValidationError } from "@/lib/errors";
import type { LuaGslbCheck, LuaGslbConfig, LuaGslbHttpCheck } from "./types";
import { validateLuaGslbConfig } from "./validate";

/** Already in Lua source form for strings and tables. */
type LuaValue = string | number;

/**
 * Build the LUA record contents for a configuration. Pure and deterministic.
 *
 * The configuration is validated again here, so a caller that skipped
 * `validateLuaGslbConfig` (or edited its result) cannot put unchecked text into
 * Lua source.
 *
 * @returns the A row (if there are IPv4 members) followed by the AAAA row (if
 *   there are IPv6 members). Within a row, groups keep their priority order and
 *   groups with no member of that family are left out.
 * @throws {ValidationError} if the configuration is invalid; `details.errors`
 *   holds the `LuaGslbError` list.
 * @example
 *   generateLuaGslbContents({ check: { type: "tcp", port: 443 }, groups: [["10.0.0.1"]],
 *     selector: "all", backupSelector: "empty" })
 *   // [`A "ifportup(443, { {'10.0.0.1'} }, {selector='all', backupSelector='empty'})"`]
 */
export function generateLuaGslbContents(config: LuaGslbConfig): string[] {
  const result = validateLuaGslbConfig(config);
  if (!result.ok) {
    throw new ValidationError("Invalid Lua GSLB configuration.", { errors: result.errors });
  }
  const { check, groups } = result.config;
  const options = formatOptions(result.config);

  const contents: string[] = [];
  for (const type of ["A", "AAAA"] as const) {
    const familyGroups = groups
      .map((group) => group.filter((address) => address.includes(":") === (type === "AAAA")))
      .filter((group) => group.length > 0);
    if (familyGroups.length === 0) continue;
    contents.push(`${type} "${formatCall(check, familyGroups, options)}"`);
  }
  return contents;
}

// Everything below interpolates into Lua source and relies on validated input.

function formatCall(check: LuaGslbCheck, groups: string[][], options: string): string {
  // Always the nested form, even for a single group.
  const addresses = `{ ${groups.map((g) => `{${g.map(quote).join(",")}}`).join(", ")} }`;
  return check.type === "tcp"
    ? `ifportup(${check.port}, ${addresses}, ${options})`
    : `ifurlup(${quote(formatUrl(check))}, ${addresses}, ${options})`;
}

function formatUrl(check: LuaGslbHttpCheck): string {
  const port = check.port === undefined ? "" : `:${check.port}`;
  return `${check.scheme}://${check.host}${port}${check.path}`;
}

/** The option table, in a fixed order so equal configurations give equal text. */
function formatOptions(config: LuaGslbConfig): string {
  const http = config.check.type === "http" ? config.check : undefined;
  const options: Array<[string, LuaValue | undefined]> = [
    ["selector", quote(config.selector)],
    ["backupSelector", quote(config.backupSelector)],
    ["timeout", config.timeoutSeconds],
    ["interval", config.intervalSeconds],
    ["minimumFailures", config.minimumFailures],
    // PowerDNS compares this with the string 'true'; a Lua boolean makes every
    // query SERVFAIL. Off is the default, so it is left out rather than written.
    ["failOnIncompleteCheck", config.failOnIncompleteCheck ? quote("true") : undefined],
    ["stringmatch", http?.stringMatch === undefined ? undefined : quote(http.stringMatch)],
    ["useragent", http?.userAgent === undefined ? undefined : quote(http.userAgent)],
    ["headers", http?.headers === undefined ? undefined : formatHeaders(http.headers)],
  ];
  return formatTable(
    options.filter((option): option is [string, LuaValue] => option[1] !== undefined),
  );
}

/** PowerDNS turns `_` in a header name back into `-` when it sends the request. */
function formatHeaders(headers: Record<string, string>): string {
  return formatTable(
    Object.entries(headers).map(([name, value]) => [name.replaceAll("-", "_"), quote(value)]),
  );
}

function formatTable(entries: Array<[string, LuaValue]>): string {
  return `{${entries.map(([key, value]) => `${key}=${value}`).join(", ")}}`;
}

/** No escaping on purpose: validation rejects every character that would need it. */
function quote(text: string): string {
  return `'${text}'`;
}
