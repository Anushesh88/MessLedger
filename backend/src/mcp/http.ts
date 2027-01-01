import { type NodeMcpRequestHandler, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { operatorIdForMcpToken } from "../domain/operators.js";
import { buildMcpServer } from "./server.js";

/**
 * Streamable HTTP, stateless. Two ways to authenticate, same token:
 *   POST /mcp            with Authorization: Bearer <token>
 *   POST /mcp/<token>    for clients whose connector form has no header field
 */
export function mcpRoutes(app: FastifyInstance): void {
  const handler: NodeMcpRequestHandler = toNodeHandler(
    createMcpHandler(({ authInfo }) => {
      if (!authInfo) throw new Error("MCP request reached the server without an operator");
      return buildMcpServer(authInfo.clientId);
    }, { onerror: (e) => app.log.warn({ err: e.message }, "mcp") }),
  );

  const serve = async (req: FastifyRequest, reply: FastifyReply, token: string, operatorId: string) => {
    reply.hijack();
    const raw = Object.assign(req.raw, { url: "/mcp", auth: { token, clientId: operatorId, scopes: ["mcp"] } });
    await handler(raw, reply.raw, req.body);
  };

  const limit = { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } };

  app.all("/mcp", limit, async (req, reply) => {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
    const operatorId = token ? await operatorIdForMcpToken(token) : null;
    if (!token || !operatorId) {
      return reply.code(401).header("www-authenticate", "Bearer").send({ error: "Send a valid MessLedger token as Authorization: Bearer <token>." });
    }
    await serve(req, reply, token, operatorId);
  });

  app.all<{ Params: { token: string } }>("/mcp/:token", limit, async (req, reply) => {
    const operatorId = await operatorIdForMcpToken(req.params.token);
    // 404 rather than 401, so clients don't start an OAuth flow that does not exist.
    if (!operatorId) return reply.code(404).send({ error: "This MCP link is not valid or was revoked." });
    await serve(req, reply, req.params.token, operatorId);
  });
}
