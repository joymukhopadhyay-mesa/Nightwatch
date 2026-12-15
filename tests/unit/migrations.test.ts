import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderMigrationsModule } from "../../scripts/gen-migrations";

describe("embedded migrations", () => {
  it("lib/db/migrations.generated.ts matches migrations/*.sql (run npm run gen:migrations)", () => {
    const onDisk = readFileSync(path.join(process.cwd(), "lib/db/migrations.generated.ts"), "utf8");
    expect(onDisk).toBe(renderMigrationsModule());
  });
});
