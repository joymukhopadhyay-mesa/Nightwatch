import { authorise, isJobName, runJob } from "@/lib/jobs/registry";
import { json } from "@/lib/http/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function handle(req: Request, ctx: { params: Promise<{ job: string }> }) {
  const { job } = await ctx.params;
  if (!authorise(req.headers.get("authorization"))) return json({ error: "unauthorised" }, 401);
  if (!isJobName(job)) return json({ error: "unknown job", job }, 404);
  const force = new URL(req.url).searchParams.get("force") === "1";
  return json(await runJob(job, { force }));
}

export const GET = handle;
export const POST = handle;
