import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { DomainError } from "../domain/errors.js";
import { mcpRoutes } from "../mcp/http.js";
import { apiRoutes } from "./api.js";

const dashboardPage = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
const passPage = readFileSync(new URL("../../public/pass.html", import.meta.url), "utf8");
const dashboardScript = readFileSync(new URL("../../public/dashboard.js", import.meta.url), "utf8");
const passScript = readFileSync(new URL("../../public/pass.js", import.meta.url), "utf8");
const styles = readFileSync(new URL("../../public/styles.css", import.meta.url), "utf8");

/** MCP links and pass links are secrets, so they never reach the logs. */
export const redactUrl = (url: string): string => url.replace(/^(\/mcp|\/pass|\/api\/pass)\/[^/?]+/, "$1/[hidden]").split("?")[0]!;

export async function buildApp(options: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: (_address, hop) => hop < config.trustProxyHops,
    bodyLimit: 256 * 1024,
    logger: options.logger === false ? false : {
      serializers: { req: (r) => ({ method: r.method, url: redactUrl(r.url ?? ""), ip: r.ip }) },
    },
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) {
      const issues = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
      return reply.code(400).send({ error: issues.map((i) => (i.field ? `${i.field}: ${i.message}` : i.message)).join("; "), issues });
    }
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    req.log.error(err);
    return reply.code(500).send({ error: "Something went wrong. Please try again." });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "Not found." }));

  app.get("/health", async (_req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: "ok", database: "ok", time: new Date().toISOString() };
    } catch {
      return reply.code(503).send({ status: "down", database: "unreachable" });
    }
  });
  app.get("/", async (_req, reply) =>
    reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(dashboardPage));
  app.get("/pass/:token", async (_req, reply) =>
    reply
      .header("cache-control", "no-store")
      .header("x-robots-tag", "noindex")
      .header("referrer-policy", "no-referrer")
      .type("text/html; charset=utf-8")
      .send(passPage));
  app.get("/assets/dashboard.js", async (_req, reply) =>
    reply.type("text/javascript; charset=utf-8").header("cache-control", "no-cache").send(dashboardScript));
  app.get("/assets/pass.js", async (_req, reply) =>
    reply.type("text/javascript; charset=utf-8").header("cache-control", "no-cache").send(passScript));
  app.get("/assets/styles.css", async (_req, reply) =>
    reply.type("text/css; charset=utf-8").header("cache-control", "no-cache").send(styles));
  apiRoutes(app);
  mcpRoutes(app);
  return app;
}
