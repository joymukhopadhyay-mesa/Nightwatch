import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // PGlite ships a WASM Postgres; keep it (and the Neon/ws drivers) out of the bundler.
  serverExternalPackages: ["@electric-sql/pglite", "@neondatabase/serverless", "ws"],
  poweredByHeader: false,
  outputFileTracingIncludes: {
    "/**": ["./migrations/**/*.sql"],
  },
};

export default nextConfig;
