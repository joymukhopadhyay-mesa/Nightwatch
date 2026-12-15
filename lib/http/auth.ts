/** Token checks for the API surface. Constant-time comparison; a missing token config closes the endpoint (except in fake demo mode for ops reads). */
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

function eq(a: string, b: string): boolean {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  const m = h?.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1]!.trim();
  return new URL(req.url).searchParams.get("token");
}

/** ops-level reads (/api/candidates, /api/costs, /api/policies, /ops). */
export function opsAuthorised(req: Request): boolean {
  const e = env();
  const t = bearer(req);
  if (!e.opsToken && !e.adminToken) return e.useFakes;
  return !!t && ((!!e.opsToken && eq(t, e.opsToken)) || (!!e.adminToken && eq(t, e.adminToken)));
}

/** admin actions (kill switch, flatten). Never open without ADMIN_TOKEN, even in fake mode. */
export function adminAuthorised(req: Request): boolean {
  const e = env();
  const t = bearer(req);
  return !!e.adminToken && !!t && eq(t, e.adminToken);
}

export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
