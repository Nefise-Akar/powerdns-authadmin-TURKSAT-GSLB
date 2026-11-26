import { describe, expect, it, vi } from "vitest";
import type { LeaseRedis } from "./shared-lock";

vi.mock("server-only", () => ({}));

const { withRedisLease } = await import("./shared-lock");
const { ConflictError } = await import("./errors");

/** One Redis shared by every simulated replica: SET NX PX plus the two scripts. */
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt <= Date.now()) store.delete(key);
    return store.get(key);
  };
  const redis: LeaseRedis = {
    set(key, value, _px, ms) {
      if (live(key)) return Promise.resolve(null);
      store.set(key, { value, expiresAt: Date.now() + ms });
      return Promise.resolve("OK");
    },
    eval(script, _numKeys, key, token, ms) {
      const entry = live(key);
      if (entry?.value !== token) return Promise.resolve(0);
      if (script.includes("pexpire")) entry.expiresAt = Date.now() + Number(ms);
      else store.delete(key);
      return Promise.resolve(1);
    },
  };
  return { redis, store };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("withRedisLease", () => {
  it("lets one replica write at a time", async () => {
    const { redis } = fakeRedis();
    const events: string[] = [];
    const write = (name: string) =>
      withRedisLease(redis, "lua-gslb:server:s1:example.com.", async () => {
        events.push(`${name} start`);
        await sleep(40);
        events.push(`${name} end`);
      });

    await Promise.all([write("a"), write("b")]);

    expect(events).toHaveLength(4);
    expect(events[1]).toBe(events[0]!.replace("start", "end"));
    expect(events[3]).toBe(events[2]!.replace("start", "end"));
  });

  it("keeps the lease while the work outlasts it, then releases it", async () => {
    const { redis, store } = fakeRedis();
    // Renewal runs every leaseMs / 3; the margins leave room for a busy event loop.
    const holder = withRedisLease(redis, "lua-gslb:server:s1:example.com.", () => sleep(1_500), {
      leaseMs: 600,
    });
    await sleep(800);
    await expect(
      withRedisLease(redis, "lua-gslb:server:s1:example.com.", () => Promise.resolve(), {
        waitMs: 100,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    await holder;
    expect(store.size).toBe(0);
  });

  it("takes over a lease its dead holder never released", async () => {
    const { redis, store } = fakeRedis();
    store.set("pda:lock:lua-gslb:server:s1:example.com.", {
      value: "crashed-replica",
      expiresAt: Date.now() + 80,
    });
    await expect(
      withRedisLease(redis, "lua-gslb:server:s1:example.com.", () => Promise.resolve("written"), {
        waitMs: 1_000,
      }),
    ).resolves.toBe("written");
  });

  it("never releases a lease another replica holds", async () => {
    const { redis, store } = fakeRedis();
    store.set("pda:lock:lua-gslb:server:s1:example.com.", {
      value: "other",
      expiresAt: Date.now() + 10_000,
    });
    await expect(
      withRedisLease(redis, "lua-gslb:server:s1:example.com.", () => Promise.resolve(), {
        waitMs: 60,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(store.get("pda:lock:lua-gslb:server:s1:example.com.")?.value).toBe("other");
  });

  it("still runs the write when Redis is down", async () => {
    const down: LeaseRedis = {
      set: () => Promise.reject(new Error("ECONNREFUSED")),
      eval: () => Promise.reject(new Error("ECONNREFUSED")),
    };
    await expect(
      withRedisLease(down, "lua-gslb:server:s1:example.com.", () => Promise.resolve("written")),
    ).resolves.toBe("written");
  });
});
