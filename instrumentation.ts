/**
 * Boot assertions (Next.js instrumentation hook, runs once per server instance before any request).
 * INV-1 is the single env problem that is fatal: a non-paper ALPACA_BASE_URL refuses to start.
 * Everything else degrades with a banner (see lib/env.ts degradations()).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { bootAssertions } = await import("./lib/boot");
  bootAssertions();
}
