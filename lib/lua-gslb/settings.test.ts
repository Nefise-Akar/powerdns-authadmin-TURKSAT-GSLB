import { describe, expect, it } from "vitest";
import { LuaGslbSwitchError } from "@/lib/errors";
import { checkLuaGslbSettings, prepareLuaGslbSettings } from "./settings";

const NAME = "www.example.com.";

const config = {
  check: { type: "tcp", port: 443 },
  groups: [["10.0.0.1", "2001:db8::1"]],
  selector: "all",
  backupSelector: "all",
};

describe("prepareLuaGslbSettings", () => {
  const http = { ...config, check: { type: "http", scheme: "http", path: "/" } };

  it("defaults the TTL to 30 and the HTTP host to the record name", () => {
    const settings = prepareLuaGslbSettings({ name: NAME, config: http });
    expect(settings.ttl).toBe(30);
    expect(settings.config.check).toMatchObject({ host: "www.example.com" });
  });

  it("keeps a host that is given", () => {
    const check = { ...http.check, host: "other.example" };
    const settings = prepareLuaGslbSettings({ name: NAME, config: { ...http, check } });
    expect(settings.config.check).toMatchObject({ host: "other.example" });
  });

  it.each([5, 86_400])("accepts TTL %i", (ttl) => {
    expect(prepareLuaGslbSettings({ name: NAME, ttl, config }).ttl).toBe(ttl);
  });

  it.each([4, 86_401, 30.5])("rejects TTL %f", (ttl) => {
    expect(() => prepareLuaGslbSettings({ name: NAME, ttl, config })).toThrow(LuaGslbSwitchError);
  });

  it("asks for a host when the record name cannot be one", () => {
    expect.assertions(1);
    try {
      prepareLuaGslbSettings({ name: "_svc.example.com.", config: http });
    } catch (error) {
      expect((error as LuaGslbSwitchError).details).toMatchObject({
        code: "invalid_config",
        errors: [{ path: "check.host", message: expect.stringContaining("give one") as string }],
      });
    }
  });
});

describe("what the server reports", () => {
  it("is the TTL alone when it is bad, whatever else is wrong", () => {
    expect.assertions(1);
    try {
      prepareLuaGslbSettings({ name: NAME, ttl: 1, config: { ...config, groups: [] } });
    } catch (error) {
      expect((error as LuaGslbSwitchError).details!["errors"]).toEqual([
        expect.objectContaining({ path: "ttl" }),
      ]);
    }
  });
});

describe("checkLuaGslbSettings", () => {
  it("returns the problems instead of throwing", () => {
    expect(checkLuaGslbSettings({ name: NAME, ttl: 1, config })).toEqual({
      ok: false,
      errors: [expect.objectContaining({ path: "ttl", code: "out_of_range" })],
    });
    expect(checkLuaGslbSettings({ name: NAME, config })).toMatchObject({
      ok: true,
      settings: { ttl: 30 },
    });
  });
});
