/** Local MCP over stdio against the local database. Never write to stdout here: it carries the protocol. */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { migrate } from "../db.js";
import { operatorIdForMcpToken } from "../domain/operators.js";
import { buildMcpServer } from "./server.js";

migrate();
const operatorId = await operatorIdForMcpToken(process.env.MESSLEDGER_MCP_TOKEN ?? "");
if (!operatorId) {
  console.error("Set MESSLEDGER_MCP_TOKEN to a valid token. The seed script prints one.");
  process.exit(1);
}
serveStdio(() => buildMcpServer(operatorId));
console.error("MessLedger MCP running on stdio");
