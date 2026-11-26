import { describe, expect, it } from "vitest";
import { daemonProblem, isSupportedLuaGslbVersion, type DaemonFacts } from "./capability";

const ok: DaemonFacts = {
  server: "ns1",
  version: "5.1.5",
  luaRecordsEnabled: true,
  luaRecordUpdatesAllowed: true,
};

describe("isSupportedLuaGslbVersion", () => {
  it.each(["5.1.0", "5.1.5", "5.2.0-alpha1", "6.0.0"])("accepts %s", (version) => {
    expect(isSupportedLuaGslbVersion(version)).toBe(true);
  });

  it.each(["5.0.9", "4.9.12", "", "unknown"])("rejects %j", (version) => {
    expect(isSupportedLuaGslbVersion(version)).toBe(false);
  });
});

describe("daemonProblem", () => {
  it("passes a capable daemon", () => {
    expect(daemonProblem(ok)).toBeNull();
  });

  it.each([
    [{ version: "5.0.1" }, "5.1 or newer"],
    [{ luaRecordsEnabled: false }, "not enabled"],
    [{ luaRecordUpdatesAllowed: false }, "enable-lua-record-updates=yes"],
  ])("names the daemon and the problem for %o", (facts, expected) => {
    const problem = daemonProblem({ ...ok, ...facts });
    expect(problem).toMatch("ns1");
    expect(problem).toMatch(expected);
  });
});
