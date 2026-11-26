// @vitest-environment jsdom

/**
 * In a browser, building the GSLB schemas must not probe for `new Function`:
 * the CSP reports it.
 */

import { z } from "zod";
import { describe, expect, it } from "vitest";
import { validateLuaGslbConfig } from "./validate";

describe("zod in the browser", () => {
  it("is jitless before the GSLB schemas are built", () => {
    expect(z.config().jitless).toBe(true);
    expect(
      validateLuaGslbConfig({
        check: { type: "tcp", port: 443 },
        groups: [["10.0.0.1"]],
        selector: "all",
        backupSelector: "all",
      }).ok,
    ).toBe(true);
  });
});
