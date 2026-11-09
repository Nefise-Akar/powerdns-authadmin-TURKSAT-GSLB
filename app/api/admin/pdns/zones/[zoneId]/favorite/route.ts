/**
 * app/api/admin/pdns/zones/[zoneId]/favorite/route.ts
 *
 * PUT { serverSlug?, favorite } - star or unstar a zone for the signed-in user.
 * Stars are personal (the zones list shows the caller's starred zones first),
 * so the only gate is that the caller may see the zone at all: `zone.read` on
 * it, globally or through a grant or zone-scoped role.
 */

import { headers } from "next/headers";
import { z } from "zod";
import { appendAudit } from "@/lib/audit/log";
import { requireCsrf } from "@/lib/auth/csrf";
import { requireUser } from "@/lib/auth/require-user";
import { getRequestContext } from "@/lib/client-ip";
import { findDefaultPdnsServer, findPdnsServerBySlug } from "@/lib/db/repositories/pdns-servers";
import { setZoneFavorite } from "@/lib/db/repositories/zone-favorites";
import { horizonScopeFor } from "@/lib/db/repositories/zone-horizons";
import { canonicalZoneName } from "@/lib/dns/zone-name";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { errorResponse } from "@/lib/http/error-response";
import { canActOnZone } from "@/lib/rbac/zone-permissions";

const putBodySchema = z.object({
  serverSlug: z.string().max(128).optional(),
  favorite: z.boolean(),
});

interface RouteContext {
  params: Promise<{ zoneId: string }>;
}

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  try {
    const auth = await requireUser();
    await requireCsrf(request);
    const { zoneId } = await context.params;
    const parsed = putBodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new ValidationError("Expected { favorite: boolean }.");
    const body = parsed.data;

    const selected = body.serverSlug
      ? await findPdnsServerBySlug(body.serverSlug)
      : await findDefaultPdnsServer();
    if (selected?.disabledAt !== null) {
      throw new NotFoundError("No PDNS backend selected.");
    }
    const zoneName = canonicalZoneName(decodeURIComponent(zoneId));
    if (!canActOnZone(auth, { serverId: selected.id, zoneName, permission: "zone.read" })) {
      throw new ForbiddenError("Missing zone.read for this zone.");
    }

    const changed = await setZoneFavorite({
      userId: auth.user.id,
      scope: horizonScopeFor(selected),
      zoneName,
      favorite: body.favorite,
    });
    if (changed) {
      await appendAudit({
        actor: { type: "user", id: auth.user.id },
        action: "zone.favorite.update",
        // Filed under the user, not the zone: a star is the user's preference
        // and must not show up in the zone's change history.
        resource: { type: "user", id: auth.user.id },
        after: { zone: `${selected.slug}:${zoneName}`, favorite: body.favorite },
        request: getRequestContext(await headers()),
      });
    }
    return Response.json({ ok: true, favorite: body.favorite });
  } catch (err) {
    return errorResponse(err, "zone.favorite.error");
  }
}
