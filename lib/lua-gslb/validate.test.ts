import { describe, expect, it } from "vitest";
import { validateLuaGslbConfig } from "./validate";

const base = {
  check: { type: "tcp", port: 443 },
  groups: [["10.0.0.1"]],
  selector: "all",
  backupSelector: "empty",
};

const httpCheck = { type: "http", scheme: "http", host: "app.turksat.com", path: "/health" };

function withHttp(fields: Record<string, unknown>) {
  return { ...base, check: { ...httpCheck, ...fields } };
}

function errorsOf(input: unknown) {
  const result = validateLuaGslbConfig(input);
  return result.ok ? [] : result.errors;
}

function codesOf(input: unknown) {
  return errorsOf(input).map((error) => error.code);
}

/** `count` distinct usable IPv4 addresses. */
function addresses(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `10.0.1.${i + 1}`);
}

const FORBIDDEN = [
  ["single quote", "'"],
  ["double quote", '"'],
  ["backslash", "\\"],
  ["line feed", "\n"],
  ["carriage return", "\r"],
  ["CRLF", "\r\n"],
  ["NUL", "\0"],
  ["tab", "\t"],
  ["escape", "\u001b"],
  ["DEL", "\u007f"],
  ["C1 next line", "\u0085"],
] as const;

const TEXT_FIELDS: Array<[string, (bad: string) => unknown]> = [
  ["check.host", (bad) => withHttp({ host: `app${bad}.example` })],
  ["check.path", (bad) => withHttp({ path: `/x${bad}` })],
  ["check.stringMatch", (bad) => withHttp({ stringMatch: `ok${bad}` })],
  ["check.userAgent", (bad) => withHttp({ userAgent: `agent${bad}` })],
  ["check.headers", (bad) => withHttp({ headers: { [`X-A${bad}`]: "1" } })],
  ["check.headers.X-A", (bad) => withHttp({ headers: { "X-A": `1${bad}` } })],
  ["groups[0][0]", (bad) => ({ ...base, groups: [[`10.0.0.1${bad}`]] })],
];

describe.each(TEXT_FIELDS)("injection through %s", (field, build) => {
  it.each(FORBIDDEN)("rejects a %s", (_name, bad) => {
    expect(errorsOf(build(bad))).toEqual([
      expect.objectContaining({ path: field, code: "forbidden_character" }),
    ]);
  });
});

describe("injection payloads", () => {
  it.each([
    ["path", { path: "/x'" }],
    ["path breaking out of the call", { path: "/x', {'10.0.0.1'}) --" }],
    ["path with a space", { path: "/a b" }],
    ["path with a parenthesis", { path: "/a)" }],
    ["relative path", { path: "health" }],
    ["host with a slash", { host: "a.example/x" }],
    ["host with a port", { host: "a.example:80" }],
    ["host with userinfo", { host: "user@a.example" }],
    ["stringMatch with a double quote", { stringMatch: 'say "ok"' }],
    ["stringMatch with a backslash", { stringMatch: "a\\b" }],
    ["stringMatch outside ASCII", { stringMatch: "sağlıklı" }],
    ["stringMatch with a Unicode line separator", { stringMatch: "a b" }],
    ["header value with CRLF", { headers: { "X-A": "1\r\nX-B: 2" } }],
  ])("rejects %s", (_name, fields) => {
    expect(validateLuaGslbConfig(withHttp(fields)).ok).toBe(false);
  });

  it("does not echo control characters in messages", () => {
    const errors = errorsOf(withHttp({ headers: { "X\r\n\u0000": "1" } }));
    expect(errors[0]!.message).not.toMatch(/[\r\n\0]/);
  });
});

describe("text limits", () => {
  it.each([
    ["host", 253, (n: number) => "a".repeat(n)],
    ["path", 255, (n: number) => `/${"a".repeat(n - 1)}`],
    ["stringMatch", 128, (n: number) => "a".repeat(n)],
    ["userAgent", 128, (n: number) => "a".repeat(n)],
  ])("caps %s at %i characters", (field, maximum, make) => {
    expect(validateLuaGslbConfig(withHttp({ [field]: make(maximum) })).ok).toBe(true);
    expect(codesOf(withHttp({ [field]: make(maximum + 1) }))).toEqual(["too_long"]);
    expect(codesOf(withHttp({ [field]: "" }))).toEqual(["empty_value"]);
  });

  it("accepts all other printable ASCII in free text", () => {
    const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i))
      .filter((character) => !`'"\\`.includes(character))
      .join("");
    expect(validateLuaGslbConfig(withHttp({ stringMatch: printable })).ok).toBe(true);
  });
});

describe("headers", () => {
  it.each([
    ["an underscore", "X_Deneme"],
    ["a space", "X Deneme"],
    ["a colon", "X:Deneme"],
    ["no characters", ""],
    ["65 characters", "a".repeat(65)],
    ["a leading digit", "1-Header"],
    ["a Lua reserved word", "end"],
  ])("rejects a name with %s", (_name, header) => {
    expect(codesOf(withHttp({ headers: { [header]: "1" } }))).toEqual(["invalid_header_name"]);
  });

  it("rejects a __proto__ key instead of dropping it", () => {
    const headers: unknown = JSON.parse('{"__proto__":"1"}');
    expect(codesOf(withHttp({ headers }))).toEqual(["invalid_header_name"]);
  });

  it.each(["Host", "host", "HOST"])("forbids the %s header", (header) => {
    expect(codesOf(withHttp({ headers: { [header]: "evil.example" } }))).toEqual([
      "forbidden_header",
    ]);
  });

  it("rejects names that differ only in case", () => {
    expect(codesOf(withHttp({ headers: { "X-A": "1", "x-a": "2" } }))).toEqual([
      "duplicate_header",
    ]);
  });

  it("allows 10 headers, not 11", () => {
    const make = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`X-${i}`, "v"]));
    expect(validateLuaGslbConfig(withHttp({ headers: make(10) })).ok).toBe(true);
    expect(codesOf(withHttp({ headers: make(11) }))).toEqual(["too_many_headers"]);
  });

  it("caps a value at 256 printable characters", () => {
    expect(validateLuaGslbConfig(withHttp({ headers: { "X-A": "a".repeat(256) } })).ok).toBe(true);
    expect(codesOf(withHttp({ headers: { "X-A": "a".repeat(257) } }))).toEqual(["too_long"]);
  });

  it.each([null, [], "X-A: 1", new Map()])("rejects %o as the header object", (headers) => {
    expect(codesOf(withHttp({ headers }))).toEqual(["invalid_type"]);
  });

  it("rejects a value that is not a string", () => {
    expect(codesOf(withHttp({ headers: { "X-A": 1 } }))).toEqual(["invalid_type"]);
  });
});

describe("addresses and groups", () => {
  it.each(["", "999.0.0.1", "10.0.0", "010.0.0.1", "example.com", "10.0.0.1/32", "[2001:db8::1]"])(
    "rejects the invalid address %j",
    (address) => {
      expect(codesOf({ ...base, groups: [[address]] })).toEqual(["invalid_ip"]);
    },
  );

  it("rejects an IPv6 zone identifier", () => {
    expect(codesOf({ ...base, groups: [["fe80::1%eth0"]] })).toEqual(["invalid_ip"]);
  });

  it.each([
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:0",
    "127.0.0.1",
    "127.255.255.254",
    "::1",
    "224.0.0.1",
    "239.255.255.255",
    "ff00::1",
    "FF02::1",
    "255.255.255.255",
    "::ffff:127.0.0.1",
    "::ffff:0.0.0.0",
    "::ffff:e000:1",
  ])("rejects the unusable address %s", (address) => {
    expect(codesOf({ ...base, groups: [[address]] })).toEqual(["forbidden_address"]);
  });

  it.each([
    "10.0.0.1",
    "192.168.1.1",
    "223.255.255.255",
    "240.0.0.1",
    "2001:db8::1",
    "fd00::1",
    "::ffff:10.0.0.1",
  ])("accepts %s", (address) => {
    expect(validateLuaGslbConfig({ ...base, groups: [[address]] }).ok).toBe(true);
  });

  it.each([
    ["within a group", [["10.0.0.1", "10.0.0.1"]]],
    ["across groups", [["10.0.0.1"], ["10.0.0.1"]]],
    ["spelled differently", [["2001:db8::1"], ["2001:0DB8:0::0001"]]],
  ])("rejects a duplicate address %s", (_name, groups) => {
    expect(codesOf({ ...base, groups })).toEqual(["duplicate_ip"]);
  });

  it("rejects an empty group list and an empty group", () => {
    expect(codesOf({ ...base, groups: [] })).toEqual(["no_groups"]);
    expect(errorsOf({ ...base, groups: [["10.0.0.1"], []] })).toEqual([
      expect.objectContaining({ path: "groups[1]", code: "empty_group" }),
    ]);
  });

  it("allows 32 members, not 33", () => {
    const all = addresses(33);
    const split = (list: string[]) => [list.slice(0, 16), list.slice(16)];
    expect(validateLuaGslbConfig({ ...base, groups: split(all.slice(0, 32)) }).ok).toBe(true);
    expect(codesOf({ ...base, groups: split(all) })).toEqual(["too_many_members"]);
  });

  it("allows 8 groups, not 9", () => {
    const groups = addresses(9).map((address) => [address]);
    expect(validateLuaGslbConfig({ ...base, groups: groups.slice(0, 8) }).ok).toBe(true);
    expect(codesOf({ ...base, groups })).toEqual(["too_many_groups"]);
  });
});

describe("numbers and allow-lists", () => {
  it.each([0, 65536, -1])("rejects port %i", (port) => {
    expect(codesOf({ ...base, check: { type: "tcp", port } })).toEqual(["out_of_range"]);
    expect(codesOf(withHttp({ port }))).toEqual(["out_of_range"]);
  });

  it.each([1.5, "443", Number.NaN])("rejects port %o", (port) => {
    expect(codesOf({ ...base, check: { type: "tcp", port } })).toEqual(["invalid_type"]);
  });

  it.each([1, 65535])("accepts port %i", (port) => {
    expect(validateLuaGslbConfig({ ...base, check: { type: "tcp", port } }).ok).toBe(true);
  });

  it.each([
    ["timeoutSeconds", 1, 10],
    ["intervalSeconds", 1, 300],
    ["minimumFailures", 1, 10],
  ])("bounds %s to %i..%i", (field, minimum, maximum) => {
    expect(validateLuaGslbConfig({ ...base, [field]: minimum }).ok).toBe(true);
    expect(validateLuaGslbConfig({ ...base, [field]: maximum }).ok).toBe(true);
    expect(codesOf({ ...base, [field]: minimum - 1 })).toEqual(["out_of_range"]);
    expect(codesOf({ ...base, [field]: maximum + 1 })).toEqual(["out_of_range"]);
  });

  it.each([
    ["selector", "pickclosest"],
    ["selector", "empty"],
    ["selector", "all'}) --"],
    ["backupSelector", "hashed"],
    ["backupSelector", "pickclosest"],
  ])("rejects %s %j", (field, value) => {
    expect(errorsOf({ ...base, [field]: value })).toEqual([
      expect.objectContaining({ path: field, code: "invalid_value" }),
    ]);
  });

  it("rejects an unknown check type and scheme", () => {
    expect(codesOf({ ...base, check: { type: "icmp" } })).toEqual(["invalid_value"]);
    expect(codesOf(withHttp({ scheme: "ftp" }))).toEqual(["invalid_value"]);
  });

  it("rejects a boolean given as text", () => {
    expect(codesOf({ ...base, failOnIncompleteCheck: "true" })).toEqual(["invalid_type"]);
  });

  it("rejects unknown fields, including HTTP options on a TCP check", () => {
    expect(errorsOf({ ...base, source: "10.0.0.9" })).toEqual([
      expect.objectContaining({ path: "source", code: "unknown_field" }),
    ]);
    expect(errorsOf({ ...base, check: { type: "tcp", port: 1, stringMatch: "ok" } })).toEqual([
      expect.objectContaining({ path: "check.stringMatch", code: "unknown_field" }),
    ]);
  });

  it("rejects a __proto__ field", () => {
    const input: unknown = JSON.parse(`{"__proto__":{},${JSON.stringify(base).slice(1)}`);
    expect(codesOf(input)).toEqual(["unknown_field"]);
    const check: unknown = JSON.parse('{"type":"tcp","port":1,"__proto__":{}}');
    expect(codesOf({ ...base, check })).toEqual(["unknown_field"]);
  });

  it("reports missing fields", () => {
    expect(errorsOf({}).map((error) => [error.path, error.code])).toEqual([
      ["check", "required"],
      ["groups", "required"],
      ["selector", "required"],
      ["backupSelector", "required"],
    ]);
  });

  it.each([null, undefined, "config", []])("rejects %o as the configuration", (input) => {
    expect(validateLuaGslbConfig(input).ok).toBe(false);
  });

  it("reports every problem at once", () => {
    expect(codesOf({ ...base, groups: [["nope", "127.0.0.1"]], timeoutSeconds: 99 })).toEqual([
      "invalid_ip",
      "forbidden_address",
      "out_of_range",
    ]);
  });
});

describe("normalized result", () => {
  it("canonicalizes addresses without touching the input", () => {
    const input = { ...base, groups: [[" 2001:DB8:0::1 ", "10.0.0.1"]] };
    const before = structuredClone(input);
    const result = validateLuaGslbConfig(input);
    expect(result).toEqual({
      ok: true,
      config: { ...base, groups: [["2001:db8::1", "10.0.0.1"]] },
    });
    expect(input).toEqual(before);
  });

  it("is stable when validated again", () => {
    const first = validateLuaGslbConfig(withHttp({ headers: { "X-B": "2", "X-A": "1" } }));
    expect(first.ok).toBe(true);
    if (first.ok) expect(validateLuaGslbConfig(first.config)).toEqual(first);
  });

  it("adds no keys for options that were not given", () => {
    const result = validateLuaGslbConfig(withHttp({ headers: {} }));
    expect(result.ok && Object.keys(result.config)).toEqual([
      "check",
      "groups",
      "selector",
      "backupSelector",
    ]);
    expect(result.ok && Object.keys(result.config.check)).toEqual([
      "type",
      "scheme",
      "host",
      "path",
    ]);
  });
});
