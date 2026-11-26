import { describe, expect, it } from "vitest";
import type { LuaGslbRecordView, LuaGslbSettings } from "@/lib/lua-gslb/types";
import {
  checkDraft,
  configFromDraft,
  draftFromSettings,
  droppedByDraft,
  errorsByField,
  newDraft,
  ownerNameOf,
  retryRequest,
  type GslbDraft,
} from "./gslb-form";

const NAME = "www.example.com.";

const draft = (overrides: Partial<GslbDraft> = {}): GslbDraft => ({
  ...newDraft("www", ["10.0.0.1"]),
  ...overrides,
});

const stored: LuaGslbSettings = {
  ttl: 60,
  config: {
    check: {
      type: "http",
      scheme: "https",
      host: "www.example.com",
      port: 8443,
      path: "/health",
      stringMatch: "ok",
      userAgent: "probe",
      headers: { "X-A": "1" },
    },
    groups: [["10.0.0.1", "2001:db8::1"], ["10.1.0.1"]],
    selector: "hashed",
    backupSelector: "empty",
    timeoutSeconds: 3,
    intervalSeconds: 10,
    minimumFailures: 2,
    failOnIncompleteCheck: true,
  },
};

describe("drafts", () => {
  it("starts with TCP 443, TTL 30 and the primary group answering when all are down", () => {
    expect(configFromDraft(draft())).toEqual({
      check: { type: "tcp", port: 443 },
      groups: [["10.0.0.1"]],
      selector: "all",
      backupSelector: "all",
    });
    expect(checkDraft(draft(), NAME)).toMatchObject({ ok: true, settings: { ttl: 30 } });
  });

  it("round-trips stored settings", () => {
    const loaded = draftFromSettings("www", stored, NAME);
    expect(loaded.host).toBe("");
    expect(checkDraft(loaded, NAME)).toEqual({ ok: true, settings: stored });
  });

  it("keeps a host that is not the default", () => {
    const settings: LuaGslbSettings = {
      ttl: 30,
      config: {
        ...stored.config,
        check: { type: "http", scheme: "http", host: "other.example", path: "/" },
      },
    };
    expect(draftFromSettings("www", settings, NAME).host).toBe("other.example");
  });

  it("ignores blank lines and empty header rows", () => {
    const config = configFromDraft(
      draft({
        checkType: "http",
        port: "",
        path: "",
        headers: [{ name: "", value: "" }],
        groups: ["\n 10.0.0.1 \n\n10.0.0.2\n"],
      }),
    );
    expect(config).toMatchObject({
      check: { type: "http", scheme: "http", path: "/" },
      groups: [["10.0.0.1", "10.0.0.2"]],
    });
    expect(config["check"]).not.toHaveProperty("headers");
    expect(config["check"]).not.toHaveProperty("port");
  });

  it("derives the owner name like the server", () => {
    expect(ownerNameOf("WWW", "example.com.")).toBe(NAME);
    expect(ownerNameOf("@", "example.com.")).toBe("example.com.");
  });
});

describe("errorsByField", () => {
  function fieldsFor(value: GslbDraft) {
    const result = checkDraft(value, NAME);
    expect(result.ok).toBe(false);
    return errorsByField(result.ok ? [] : result.errors, value);
  }

  it("names the line of a bad address in its group", () => {
    const fields = fieldsFor(draft({ groups: ["10.0.0.1", "\n\nnope"] }));
    expect(fields.get("group-1")).toEqual(["Line 3: Not a valid IPv4 or IPv6 address."]);
  });

  it("puts scalar errors on their fields", () => {
    const fields = fieldsFor(
      draft({ ttl: "", port: "", timeout: "99", interval: "x", minimumFailures: "0" }),
    );
    expect([...fields.keys()].sort()).toEqual(
      ["interval", "minimumFailures", "port", "timeout", "ttl"].sort(),
    );
  });

  it("marks an empty backup group and a repeated header", () => {
    expect(fieldsFor(draft({ groups: ["10.0.0.1", ""] })).has("group-1")).toBe(true);
    const headers = [
      { name: "X-A", value: "1" },
      { name: "X-A", value: "2" },
    ];
    expect(fieldsFor(draft({ checkType: "http", headers })).get("headers")).toEqual([
      "A header is given more than once.",
    ]);
  });

  it("rejects a __proto__ header instead of dropping it", () => {
    const headers = [{ name: "__proto__", value: "1" }];
    expect(fieldsFor(draft({ checkType: "http", headers })).has("headers")).toBe(true);
  });

  it("keeps an unknown path visible on the form", () => {
    const fields = errorsByField(
      [{ path: "surprise", code: "unknown_field", message: "Unknown field." }],
      draft(),
    );
    expect(fields.get("form")).toEqual(["surprise: Unknown field."]);
  });
});

describe("droppedByDraft", () => {
  it("names the families that would stop answering, once there are addresses", () => {
    expect(droppedByDraft(["A", "AAAA"], draft())).toEqual(["AAAA"]);
    expect(droppedByDraft(["A"], draft({ groups: [""] }))).toEqual([]);
  });
});

describe("retryRequest", () => {
  const record: LuaGslbRecordView = {
    name: NAME,
    state: "enabling",
    ttl: 60,
    config: stored.config,
    snapshot: [],
  };

  it("repeats an unconfirmed switch-on with POST", () => {
    expect(retryRequest(record)).toEqual({
      method: "POST",
      body: { name: NAME, ttl: 60, config: stored.config },
    });
  });

  it("repeats an unconfirmed update with the pending settings", () => {
    const pending = { ttl: 90, config: { ...stored.config, selector: "all" as const } };
    expect(retryRequest({ ...record, state: "updating", pending })).toEqual({
      method: "PATCH",
      body: { name: NAME, ...pending },
    });
  });

  it("has nothing to repeat for a switch-off or an active record", () => {
    expect(retryRequest({ ...record, state: "disabling" })).toBeNull();
    expect(retryRequest({ ...record, state: "active" })).toBeNull();
  });
});
