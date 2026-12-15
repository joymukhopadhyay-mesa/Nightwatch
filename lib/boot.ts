/** Node-only boot assertions, loaded from instrumentation.ts. Kept separate so the Edge bundle never sees process.exit. */
import { degradations, loadEnv, PaperHostViolation } from "@/lib/env";

export function bootAssertions(): void {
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
