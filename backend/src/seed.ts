/** npm run seed            creates the demo data if it is missing
 *  npm run seed -- --reset DELETES the database file first, every operator included */
import { rmSync } from "node:fs";
import { config } from "./config.js";
import { dbFile, migrate, prisma } from "./db.js";
import { seedDemo } from "./seed-data.js";

if (process.argv.includes("--reset")) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbFile + suffix, { force: true });
  console.log(`Deleted ${dbFile}`);
}
migrate();
console.log((await seedDemo()) ? "Demo data created." : "Demo data already exists.");
console.log(`
Login      ${config.demoEmail} / ${config.demoPassword}
MCP URL    ${config.publicBaseUrl}/mcp/${config.demoMcpToken}
   or      ${config.publicBaseUrl}/mcp  with  Authorization: Bearer ${config.demoMcpToken}`);
await prisma.$disconnect();
