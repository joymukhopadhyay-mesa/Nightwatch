/** Public health, machine-readable. Reads Postgres only -- never calls the broker or the model. The /health page shows the same data. */
import { json } from "@/lib/http/auth";
import { getHealth } from "@/lib/services/health";

export const dynamic = "force-dynamic";

export async function GET() {
  return json(await getHealth());
}
