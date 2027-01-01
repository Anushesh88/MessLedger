import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 20_000,
    env: { DATABASE_URL: `file:${join(mkdtempSync(join(tmpdir(), "messledger-")), "test.db")}`, PUBLIC_BASE_URL: "http://localhost:8080" },
  },
});
