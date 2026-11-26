/**
 * app/api/admin/pdns/zones/[zoneId]/gslb/_context.ts
 *
 * Authentication, backend resolution and the permission rule of the GSLB routes.
 *
 * Permission: switching GSLB on, changing it or switching it off rewrites a
 * name's RRsets, so each needs `record.create`, `record.update` AND
 * `record.delete` on the zone (global role, zone grant or zone-scoped role).
 * Reading needs `zone.read` and `record.read`.
 */

import "server-only";
import { requireCsrf } from "@/lib/auth/csrf";
import { requireUser } from "@/lib/auth/require-user";
import { findDefaultPdnsServer, findPdnsServerBySlug } from "@/lib/db/repositories/pdns-servers";
import type { PdnsServer } from "@/lib/db/schema";
import { canonicalZoneName } from "@/lib/dns/zone-name";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { canActOnZone } from "@/lib/rbac/zone-permissions";

const WRITE_PERMISSIONS = ["record.create", "record.update", "record.delete"] as const;
const READ_PERMISSIONS = ["zone.read", "record.read"] as const;

export interface GslbRouteContext {
  user: { id: string; email: string };
  server: PdnsServer;
  /** Canonical, as grants and rows are stored. */
  zoneName: string;
}

/**
 * Authenticate (and check CSRF for writes) before the rest of the request is
 * looked at, so an unauthenticated caller gets 401 rather than a validation
 * error.
 *
 * @param serverSlug untrusted; the default backend when it is not a string.
 * @param allowDisabled for `forget`, which never contacts the backend.
 * @throws {ValidationError} unknown or disabled backend.
 * @throws {ForbiddenError} a missing permission.
 */
export async function resolveGslbContext(
  request: Request,
  zoneParam: string,
  options: {
    access: "read" | "write";
    serverSlug: () => Promise<unknown>;
    allowDisabled?: boolean;
  },
): Promise<GslbRouteContext> {
  const auth = await requireUser();
  if (options.access === "write") await requireCsrf(request);

  const zoneName = canonicalZoneName(decodeURIComponent(zoneParam));
  const slug = await options.serverSlug();
  const server =
    typeof slug === "string" && slug !== ""
      ? await findPdnsServerBySlug(slug)
      : await findDefaultPdnsServer();
  if (!server || (server.disabledAt !== null && !options.allowDisabled)) {
    throw new ValidationError("Unknown or disabled PowerDNS backend.");
  }

  const permissions = options.access === "write" ? WRITE_PERMISSIONS : READ_PERMISSIONS;
  const missing = permissions.filter(
    (permission) => !canActOnZone(auth, { serverId: server.id, zoneName, permission }),
  );
  if (missing.length > 0) {
    throw new ForbiddenError(`Missing ${missing.join(", ")} for this zone.`);
  }
  return { user: { id: auth.user.id, email: auth.user.email }, server, zoneName };
}
