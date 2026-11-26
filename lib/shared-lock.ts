/**
 * lib/shared-lock.ts
 *
 * A lock every replica honours, for a check-then-write against a system that has
 * no row versions of its own: switching GSLB on a zone, and the record paths
 * that must not interleave with it (ADR-0026). Callers first queue in-process (`withBackendLock`), so
 * Redis only arbitrates between replicas. With `REDIS_URL` set the cross-replica
 * part is a Redis lease: `SET NX PX` with a per-holder token, renewed while the
 * work runs, released only by its holder. A replica that dies mid-write frees
 * the lease when it expires.
 *
 * Without Redis, or when a Redis command fails, the in-process lock alone guards
 * the write - enough for one replica, and the same degrade-don't-fail rule as the
 * other Redis-backed pieces (ADR-0016).
 */

import "server-only";
import { randomUUID } from "node:crypto";
import { ConflictError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { withBackendLock } from "@/lib/pdns/backend-lock";
import { getRedis } from "@/lib/redis";

/** The Redis commands the lease needs - narrow so tests can supply a fake. */
export interface LeaseRedis {
  set(key: string, value: string, px: "PX", ms: number, nx: "NX"): Promise<"OK" | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export interface LeaseOptions {
  /** Lease length; renewed every third of it while the work runs. */
  leaseMs?: number;
  /** How long to wait for another replica's lease before giving up. */
  waitMs?: number;
}

const KEY_PREFIX = "pda:lock:";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_WAIT_MS = 30_000;
const RETRY_MIN_MS = 50;
const RETRY_MAX_MS = 250;

// Only the holder may extend or release: compare the token, then act, atomically.
const RENEW_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';
const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/** Run `fn` holding `key` on this replica and, with Redis, across replicas. */
export function withSharedLock<T>(
  key: string,
  fn: () => Promise<T>,
  options?: LeaseOptions,
): Promise<T> {
  return withBackendLock(key, () => {
    const redis = getRedis();
    return redis ? withRedisLease(redis, key, fn, options) : fn();
  });
}

/**
 * The cross-replica half. Exported for tests, which play several replicas
 * against one fake Redis.
 */
export async function withRedisLease<T>(
  redis: LeaseRedis,
  key: string,
  fn: () => Promise<T>,
  { leaseMs = DEFAULT_LEASE_MS, waitMs = DEFAULT_WAIT_MS }: LeaseOptions = {},
): Promise<T> {
  const redisKey = KEY_PREFIX + key;
  const token = randomUUID();

  let acquired: boolean;
  try {
    acquired = await acquire(redis, redisKey, token, leaseMs, waitMs);
  } catch (err) {
    logger.warn({ key, err: errorMessage(err) }, "shared-lock.redis.unavailable");
    return fn();
  }
  if (!acquired) {
    throw new ConflictError("Another change to this zone is still running. Try again.", {
      code: "busy",
    });
  }

  const renew = setInterval(() => {
    redis.eval(RENEW_SCRIPT, 1, redisKey, token, String(leaseMs)).catch((err: unknown) => {
      logger.warn({ key, err: errorMessage(err) }, "shared-lock.renew.failed");
    });
  }, leaseMs / 3);
  renew.unref();
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    await redis.eval(RELEASE_SCRIPT, 1, redisKey, token).catch((err: unknown) => {
      // The lease still expires on its own; only the next writer waits longer.
      logger.warn({ key, err: errorMessage(err) }, "shared-lock.release.failed");
    });
  }
}

async function acquire(
  redis: LeaseRedis,
  redisKey: string,
  token: string,
  leaseMs: number,
  waitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await redis.set(redisKey, token, "PX", leaseMs, "NX")) === "OK") return true;
    if (Date.now() >= deadline) return false;
    const jitter = RETRY_MIN_MS + Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS);
    await new Promise((resolve) => setTimeout(resolve, jitter));
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "unknown";
}
