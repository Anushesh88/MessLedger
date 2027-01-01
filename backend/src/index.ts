import { config } from "./config.js";
import { migrate, prisma } from "./db.js";
import { buildApp } from "./http/app.js";
import { seedDemo } from "./seed-data.js";

const applied = migrate();
const app = await buildApp();
if (applied.length) app.log.info({ applied }, "migrations applied");
if (config.seedDemo && (await seedDemo())) app.log.info("demo data created");
await app.listen({ port: config.port, host: config.host });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  });
}
