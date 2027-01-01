import { config } from "../config.js";
import { prisma } from "../db.js";
import type { MessOperator } from "../generated/prisma/client.js";
import { DomainError, isUniqueViolation } from "./errors.js";
import { hashPassword, randomToken, sha256, verifyPassword } from "./secrets.js";

export async function register(name: string, email: string, password: string): Promise<MessOperator> {
  try {
    return await prisma.messOperator.create({
      data: { name, email: email.toLowerCase(), passwordHash: await hashPassword(password) },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError(409, "An account with that email already exists.");
    throw e;
  }
}

export async function login(email: string, password: string): Promise<MessOperator> {
  const operator = await prisma.messOperator.findUnique({ where: { email: email.toLowerCase() } });
  if (!operator || !(await verifyPassword(password, operator.passwordHash))) {
    throw new DomainError(401, "Wrong email or password.");
  }
  return operator;
}

export async function demoOperator(): Promise<MessOperator> {
  const operator = await prisma.messOperator.findFirst({ where: { isDemo: true } });
  if (!operator) throw new DomainError(404, "The demo account is not enabled on this server.");
  return operator;
}

export async function startSession(operatorId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + config.sessionDays * 86_400_000);
  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.session.create({ data: { tokenHash: sha256(token), operatorId, expiresAt } });
  return { token, expiresAt };
}

export async function operatorForSession(token: string | undefined): Promise<MessOperator> {
  const session = token
    ? await prisma.session.findUnique({ where: { tokenHash: sha256(token) }, include: { operator: true } })
    : null;
  if (!session || session.expiresAt < new Date()) throw new DomainError(401, "Please log in.");
  return session.operator;
}

export const endSession = (token: string) => prisma.session.deleteMany({ where: { tokenHash: sha256(token) } });

/** Resolves an MCP token to its operator id, or null when it is unknown or revoked. */
export async function operatorIdForMcpToken(token: string): Promise<string | null> {
  const row = await prisma.mcpToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.revokedAt) return null;
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.mcpToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
  }
  return row.operatorId;
}

export async function createMcpToken(operatorId: string, label: string) {
  const token = randomToken("mlk_");
  const row = await prisma.mcpToken.create({ data: { operatorId, label, tokenHash: sha256(token) } });
  return { id: row.id, label: row.label, token };
}

export async function revokeMcpToken(operatorId: string, id: string): Promise<void> {
  const row = await prisma.mcpToken.findFirst({ where: { id, operatorId } });
  if (!row) throw new DomainError(404, "Token not found.");
  if (row.tokenHash === sha256(config.demoMcpToken)) {
    throw new DomainError(403, "The shared demo token can't be revoked.");
  }
  await prisma.mcpToken.update({ where: { id }, data: { revokedAt: new Date() } });
}
