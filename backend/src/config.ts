const env = process.env;
const port = Number(env.PORT ?? 8080);

export const config = {
  port,
  host: env.HOST ?? "0.0.0.0",
  databaseUrl: env.DATABASE_URL ?? "file:./data/messledger.db",
  /** Public origin, used for pass links and the MCP URL. No trailing slash. */
  publicBaseUrl: (env.PUBLIC_BASE_URL ?? env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`).replace(/\/+$/, ""),
  seedDemo: (env.SEED_DEMO ?? "true") === "true",
  demoEmail: env.DEMO_EMAIL ?? "demo@messledger.app",
  demoPassword: env.DEMO_PASSWORD ?? "mess-demo-2026",
  demoMcpToken: env.DEMO_MCP_TOKEN ?? "mlk_demo_sahyadri_7f3a91c25e",
  trustProxyHops: Number(env.TRUST_PROXY_HOPS ?? 1),
  timeZone: "Asia/Kolkata",
  sessionDays: 7,
};

export const isHttps = config.publicBaseUrl.startsWith("https://");
