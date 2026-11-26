/**
 * lib/lua-gslb/settings.ts
 *
 * Turns a requested configuration into the settings that get stored and written:
 * TTL bounds, the HTTP host default and validation. Client-safe, so the form
 * checks and previews exactly what the server will accept.
 */

import { LuaGslbSwitchError } from "@/lib/errors";
import {
  LUA_GSLB_DEFAULT_TTL,
  LUA_GSLB_MAX_TTL,
  LUA_GSLB_MIN_TTL,
  type LuaGslbError,
  type LuaGslbSettings,
} from "./types";
import { validateLuaGslbConfig } from "./validate";

const PATH_HOST = "check.host";

export interface LuaGslbSettingsRequest {
  /** Canonical owner name. */
  name: string;
  ttl?: number;
  /** Untrusted; an HTTP check may leave out `host`. */
  config: unknown;
}

export type LuaGslbSettingsResult =
  | { ok: true; settings: LuaGslbSettings }
  | { ok: false; errors: LuaGslbError[] };

/** The host an HTTP check uses when none is given: the name, without the dot. */
export function defaultHttpHost(name: string): string {
  return name.replace(/\.$/, "");
}

/** Validate and normalize the requested settings without throwing. */
export function checkLuaGslbSettings(request: LuaGslbSettingsRequest): LuaGslbSettingsResult {
  const ttl = request.ttl ?? LUA_GSLB_DEFAULT_TTL;
  const errors: LuaGslbError[] = [];
  if (!Number.isInteger(ttl) || ttl < LUA_GSLB_MIN_TTL || ttl > LUA_GSLB_MAX_TTL) {
    errors.push({
      path: "ttl",
      code: "out_of_range",
      message: `TTL must be ${LUA_GSLB_MIN_TTL}-${LUA_GSLB_MAX_TTL} seconds.`,
    });
  }

  const { config, defaultedHost } = withDefaultHost(request.config, request.name);
  const result = validateLuaGslbConfig(config);
  if (!result.ok) {
    errors.push(
      ...result.errors.map((error) =>
        defaultedHost && error.path === PATH_HOST
          ? { ...error, message: "The record name can't be used as the HTTP host; give one." }
          : error,
      ),
    );
  }
  return result.ok && errors.length === 0
    ? { ok: true, settings: { ttl, config: result.config } }
    : { ok: false, errors };
}

/**
 * Like {@link checkLuaGslbSettings}, for the server.
 *
 * @throws {LuaGslbSwitchError} `invalid_config` with the validation errors.
 */
export function prepareLuaGslbSettings(request: LuaGslbSettingsRequest): LuaGslbSettings {
  const result = checkLuaGslbSettings(request);
  if (!result.ok) {
    // A bad TTL is reported on its own, before the settings are judged.
    const ttl = result.errors.filter((error) => error.path === "ttl");
    throw new LuaGslbSwitchError("invalid_config", 400, "Invalid GSLB settings.", {
      errors: ttl.length > 0 ? ttl : result.errors,
    });
  }
  return result.settings;
}

function withDefaultHost(
  config: unknown,
  name: string,
): { config: unknown; defaultedHost: boolean } {
  if (typeof config !== "object" || config === null || !("check" in config)) {
    return { config, defaultedHost: false };
  }
  const check = config.check;
  if (typeof check !== "object" || check === null || !("type" in check) || check.type !== "http") {
    return { config, defaultedHost: false };
  }
  const host = "host" in check ? check.host : undefined;
  if (host !== undefined && host !== "") return { config, defaultedHost: false };
  return {
    config: { ...config, check: { ...check, host: defaultHttpHost(name) } },
    defaultedHost: true,
  };
}
