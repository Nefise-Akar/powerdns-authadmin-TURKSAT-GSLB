/**
 * lib/lua-gslb/zod-jitless.ts
 *
 * Zod probes for `new Function` while it builds an object schema. The panel's
 * CSP forbids eval, so in a browser that probe is reported as a violation even
 * though Zod catches the throw. This turns the probe off before `validate.ts`
 * builds its schemas, and only in a browser: the server is unaffected.
 *
 * Import it for its side effect, ahead of anything that builds a schema.
 */

import { z } from "zod";

if (typeof window !== "undefined") z.config({ jitless: true });
