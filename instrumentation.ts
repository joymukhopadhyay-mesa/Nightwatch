/**
 * Boot assertions (Next.js instrumentation hook, runs once per server instance before any request).
 * INV-1 is the single env problem that is fatal: a non-paper ALPACA_BASE_URL refuses to start.
 * Everything else degrades with a banner (see lib/env.ts degradations()).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "edge") return;
  const { loadEnv, PaperHostViolation, degradations } = await import("@/lib/env");
  try {
    const e = loadEnv();
    const d = degradations(e);
    console.log(JSON.stringify({ level: "info", event: "boot", fakes: e.useFakes, modes: e.modes, degraded: d.map((x) => x.key) }));
  } catch (err) {
    if (err instanceof PaperHostViolation) {
      console.error(JSON.stringify({ level: "fatal", event: "boot.refused", invariant: "INV-1", message: err.message }));
      // Refuse to start: no request may ever be served by a process pointed at a live brokerage host.
      process.exit(1);
    }
    throw err;
  }
}
