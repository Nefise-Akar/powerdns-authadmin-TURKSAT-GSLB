import { describe, expect, it } from "vitest";
import { ValidationError } from "@/lib/errors";
import { generateLuaGslbContents } from "./generate";
import type { LuaGslbConfig } from "./types";

const tcp: LuaGslbConfig = {
  check: { type: "tcp", port: 443 },
  groups: [["10.0.0.1", "10.0.0.2", "10.0.0.3"]],
  selector: "all",
  backupSelector: "empty",
};

const httpWithBackup: LuaGslbConfig = {
  check: {
    type: "http",
    scheme: "http",
    host: "app.turksat.com",
    path: "/health",
    stringMatch: "ok",
  },
  groups: [["10.0.0.1", "10.0.0.2"], ["10.1.0.1"]],
  selector: "all",
  backupSelector: "empty",
};

const mixedFamilies: LuaGslbConfig = {
  ...tcp,
  groups: [
    ["10.0.0.1", "2001:db8::1"],
    ["2001:db8::2", "10.1.0.1"],
  ],
};

const everyHttpOption: LuaGslbConfig = {
  check: {
    type: "http",
    scheme: "https",
    host: "app.turksat.com",
    port: 8443,
    path: "/health?full=1&node=a%20b",
    stringMatch: "Welcome to nginx",
    userAgent: "TurksatGSLB",
    headers: { "X-Deneme": "1" },
  },
  groups: [["10.0.0.1"]],
  selector: "hashed",
  backupSelector: "all",
  timeoutSeconds: 3,
  intervalSeconds: 10,
  minimumFailures: 2,
  failOnIncompleteCheck: true,
};

describe("generateLuaGslbContents golden output", () => {
  it("writes a TCP check with the nested form for a single group", () => {
    expect(generateLuaGslbContents(tcp)).toEqual([
      "A \"ifportup(443, { {'10.0.0.1','10.0.0.2','10.0.0.3'} }, {selector='all', backupSelector='empty'})\"",
    ]);
  });

  it("writes an HTTP check with a backup group", () => {
    expect(generateLuaGslbContents(httpWithBackup)).toEqual([
      "A \"ifurlup('http://app.turksat.com/health', { {'10.0.0.1','10.0.0.2'}, {'10.1.0.1'} }, {selector='all', backupSelector='empty', stringmatch='ok'})\"",
    ]);
  });

  it("writes one row per family, A first", () => {
    expect(generateLuaGslbContents(mixedFamilies)).toEqual([
      "A \"ifportup(443, { {'10.0.0.1'}, {'10.1.0.1'} }, {selector='all', backupSelector='empty'})\"",
      "AAAA \"ifportup(443, { {'2001:db8::1'}, {'2001:db8::2'} }, {selector='all', backupSelector='empty'})\"",
    ]);
  });

  it("writes the string options and the header table", () => {
    const config: LuaGslbConfig = {
      ...httpWithBackup,
      check: {
        type: "http",
        scheme: "http",
        host: "app.turksat.com",
        path: "/health",
        stringMatch: "Welcome to nginx",
        userAgent: "TurksatGSLB",
        headers: { "X-Deneme": "1" },
      },
      groups: [["10.0.0.1"]],
    };
    expect(generateLuaGslbContents(config)).toEqual([
      "A \"ifurlup('http://app.turksat.com/health', { {'10.0.0.1'} }, {selector='all', backupSelector='empty', stringmatch='Welcome to nginx', useragent='TurksatGSLB', headers={X_Deneme='1'}})\"",
    ]);
  });

  it("writes every option in the fixed order, numbers unquoted", () => {
    expect(generateLuaGslbContents(everyHttpOption)).toEqual([
      "A \"ifurlup('https://app.turksat.com:8443/health?full=1&node=a%20b', { {'10.0.0.1'} }, {selector='hashed', backupSelector='all', timeout=3, interval=10, minimumFailures=2, failOnIncompleteCheck='true', stringmatch='Welcome to nginx', useragent='TurksatGSLB', headers={X_Deneme='1'}})\"",
    ]);
  });

  it("leaves failOnIncompleteCheck out when it is off", () => {
    expect(generateLuaGslbContents({ ...tcp, failOnIncompleteCheck: false })).toEqual(
      generateLuaGslbContents(tcp),
    );
  });

  it("converts every hyphen in header names and sorts the headers", () => {
    const check = { type: "http", scheme: "http", host: "a.example", path: "/" } as const;
    const first = generateLuaGslbContents({
      ...tcp,
      check: { ...check, headers: { "X-Api-Key": "k", "Cache-Control": "no-cache" } },
    });
    const second = generateLuaGslbContents({
      ...tcp,
      check: { ...check, headers: { "Cache-Control": "no-cache", "X-Api-Key": "k" } },
    });
    expect(first[0]).toContain("headers={Cache_Control='no-cache', X_Api_Key='k'}}");
    expect(second).toEqual(first);
  });

  it("leaves out an empty header table", () => {
    const check = { type: "http", scheme: "http", host: "a.example", path: "/" } as const;
    expect(generateLuaGslbContents({ ...tcp, check: { ...check, headers: {} } })[0]).not.toContain(
      "headers",
    );
  });
});

describe("generateLuaGslbContents families", () => {
  it("omits the A row without IPv4 members", () => {
    expect(generateLuaGslbContents({ ...tcp, groups: [["2001:db8::1"]] })).toEqual([
      "AAAA \"ifportup(443, { {'2001:db8::1'} }, {selector='all', backupSelector='empty'})\"",
    ]);
  });

  it("omits the AAAA row without IPv6 members", () => {
    const contents = generateLuaGslbContents(tcp);
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatch(/^A "/);
  });

  it("drops groups that are empty for a family and keeps the order of the rest", () => {
    const contents = generateLuaGslbContents({
      ...tcp,
      groups: [["10.0.0.2", "10.0.0.1"], ["2001:db8::9"], ["10.2.0.1"]],
    });
    expect(contents).toEqual([
      "A \"ifportup(443, { {'10.0.0.2','10.0.0.1'}, {'10.2.0.1'} }, {selector='all', backupSelector='empty'})\"",
      "AAAA \"ifportup(443, { {'2001:db8::9'} }, {selector='all', backupSelector='empty'})\"",
    ]);
  });

  it("writes IPv6 addresses in canonical form", () => {
    const contents = generateLuaGslbContents({ ...tcp, groups: [["2001:0DB8:0:0::0001"]] });
    expect(contents[0]).toContain("{'2001:db8::1'}");
  });
});

describe("generateLuaGslbContents guarantees", () => {
  it("is deterministic and does not modify its input", () => {
    const input = structuredClone({
      ...everyHttpOption,
      groups: [["2001:DB8::1", " 10.0.0.1 "]],
    });
    const before = structuredClone(input);
    expect(generateLuaGslbContents(input)).toEqual(generateLuaGslbContents(input));
    expect(input).toEqual(before);
  });

  it("refuses a configuration that does not validate", () => {
    const injected: LuaGslbConfig = {
      ...tcp,
      check: { type: "http", scheme: "http", host: "a.example", path: "/x'" },
    };
    expect(() => generateLuaGslbContents(injected)).toThrow(ValidationError);
    expect(() => generateLuaGslbContents({ ...tcp, groups: [["1'}) os.exit() --"]] })).toThrow(
      ValidationError,
    );
  });
});
