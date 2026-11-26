import { afterEach, describe, expect, it, vi } from "vitest";
import { failureTitle, gslbRequest, gslbUrl } from "./gslb-api";

function answer(status: number, body: unknown) {
  const fetch = vi.fn((_input: unknown, _init?: RequestInit) =>
    Promise.resolve(new Response(JSON.stringify(body), { status })),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe("gslbRequest", () => {
  it("sends JSON and returns the body", async () => {
    const fetch = answer(201, { ok: true });
    const result = await gslbRequest("/x", { method: "POST", body: { name: "www" } });
    expect(result).toEqual({ ok: true, data: { ok: true } });
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "POST", body: '{"name":"www"}' });
  });

  it("keeps the code, field errors and families of a failure", async () => {
    answer(409, { error: "no", details: { code: "family_drop", families: ["AAAA"] } });
    expect(await gslbRequest("/x", { method: "PATCH", body: {} })).toEqual({
      ok: false,
      failure: { status: 409, code: "family_drop", message: "no", errors: [], families: ["AAAA"] },
    });
  });

  it("turns body field errors into errors by path", async () => {
    answer(400, {
      error: "Invalid input.",
      details: { code: "invalid_config", fieldErrors: { ttl: ["bad"] } },
    });
    const result = await gslbRequest("/x", { method: "POST", body: {} });
    expect(result.ok ? [] : result.failure.errors).toEqual([
      { path: "ttl", code: "invalid_value", message: "bad" },
    ]);
  });

  it("reports a request that got no answer", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    const result = await gslbRequest("/x", { method: "DELETE" });
    expect(result).toMatchObject({ ok: false, failure: { status: 0 } });
  });
});

describe("helpers", () => {
  it("builds the route URL", () => {
    expect(gslbUrl("example.com.")).toBe("/api/admin/pdns/zones/example.com./gslb");
    expect(gslbUrl("z", { name: "a b" })).toBe("/api/admin/pdns/zones/z/gslb?name=a+b");
  });

  it("titles known codes and permission failures", () => {
    const failure = { status: 502, message: "", errors: [], families: [] };
    expect(failureTitle({ ...failure, code: "pdns_state_unknown" })).toBe("Not confirmed");
    expect(failureTitle({ ...failure, status: 403, code: null })).toBe("Not allowed");
    expect(failureTitle({ ...failure, code: "something" })).toBe("Request failed");
  });
});
