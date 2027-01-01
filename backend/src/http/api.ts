import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as z from "zod/v4";
import { config, isHttps } from "../config.js";
import { prisma } from "../db.js";
import { isDay } from "../domain/dates.js";
import * as ledger from "../domain/ledger.js";
import * as operators from "../domain/operators.js";
import type { MessOperator } from "../generated/prisma/client.js";

const COOKIE = "ml_session";
const day = z.string().refine(isDay, "Use a real date as YYYY-MM-DD");
const inr = z.number().min(0).max(1_000_000);
const reason = z.string().trim().min(3).max(200);
const nonZero = z.number().int().min(-1000).max(1000).refine((n) => n !== 0, "Can't be zero");

const NewSubscriber = z.strictObject({
  name: z.string().trim().min(2).max(80),
  phone_or_handle: z.string().trim().min(3).max(60),
  plan_name: z.string().trim().min(2).max(60),
  opening_credits: z.number().int().min(0).max(1000),
  cycle_start: day,
  cycle_end: day,
  meals_per_day: z.number().int().min(1).max(3).default(2),
  amount_due_inr: inr.default(0),
});
const SubscriberPatch = z.strictObject({
  name: z.string().trim().min(2).max(80),
  phone_or_handle: z.string().trim().min(3).max(60),
  plan_name: z.string().trim().min(2).max(60),
  meals_per_day: z.number().int().min(1).max(3),
  status: z.enum(["ACTIVE", "PAUSED", "ENDED"]),
  notes: z.string().max(2000),
}).partial();
const Adjustment = z.union([
  z.strictObject({ delta_credits: nonZero, reason }),
  z.strictObject({ target_balance: z.number().int().min(-1000).max(2000), reason }),
]);
const Meal = z.strictObject({
  meal_type: z.enum(["BREAKFAST", "LUNCH", "DINNER"]),
  occurred_at: z.string().trim().min(10).max(40),
  source_note: z.string().trim().max(200).default(""),
  idempotency_key: z.string().trim().min(8).max(120),
});

type Authed = FastifyRequest & { operator: MessOperator };
type IdParams = { id: string };

export function apiRoutes(app: FastifyInstance): void {
  const signIn = async (reply: FastifyReply, operator: MessOperator) => {
    const { token, expiresAt } = await operators.startSession(operator.id);
    reply.setCookie(COOKIE, token, { path: "/", httpOnly: true, sameSite: "lax", secure: isHttps, expires: expiresAt });
    return me(operator);
  };
  const me = (o: MessOperator) => ({ id: o.id, name: o.name, email: o.email, is_demo: o.isDemo });
  const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  /* Public */
  app.get("/api/demo", async () => ({
    enabled: config.seedDemo,
    ...(config.seedDemo ? { email: config.demoEmail, password: config.demoPassword } : {}),
  }));
  app.post("/api/auth/demo", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (_req, reply) =>
    signIn(reply, await operators.demoOperator()));
  app.post("/api/auth/login", strict, async (req, reply) => {
    const b = z.strictObject({ email: z.email(), password: z.string().min(1).max(200) }).parse(req.body);
    return signIn(reply, await operators.login(b.email, b.password));
  });
  app.post("/api/auth/register", strict, async (req, reply) => {
    const b = z.strictObject({ name: z.string().trim().min(2).max(80), email: z.email(), password: z.string().min(10).max(200) }).parse(req.body);
    return signIn(reply, await operators.register(b.name, b.email, b.password));
  });
  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await operators.endSession(token);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get<{ Params: { token: string } }>("/api/pass/:token", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-robots-tag", "noindex");
    return ledger.publicPass(req.params.token);
  });
  app.get<{ Params: { token: string } }>("/api/pass/:token/export.csv", async (req, reply) => {
    const pass = await ledger.publicPass(req.params.token);
    const rows = pass.activity.map((a) => [a.date, a.type, a.meal_type ?? "", a.delta_credits].join(","));
    reply.type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="mess-ledger.csv"')
      .header("cache-control", "no-store");
    return ["date,type,meal,credits", ...rows].join("\n") + "\n";
  });

  /* Logged in: every handler below only ever passes the session's own operator id */
  app.register(async (priv) => {
    priv.addHook("onRequest", async (req) => {
      (req as Authed).operator = await operators.operatorForSession(req.cookies[COOKIE]);
    });
    const op = (req: FastifyRequest) => (req as Authed).operator.id;

    priv.get("/api/me", async (req) => me((req as Authed).operator));

    priv.get<{ Querystring: { search?: string } }>("/api/subscribers", async (req) => ({
      subscribers: await ledger.listSubscribers(op(req), String(req.query.search ?? "").slice(0, 80)),
    }));
    priv.post("/api/subscribers", async (req, reply) => {
      const b = NewSubscriber.parse(req.body);
      const r = await ledger.createSubscriber(op(req), {
        name: b.name, handle: b.phone_or_handle, planName: b.plan_name, openingCredits: b.opening_credits,
        cycleStart: b.cycle_start, cycleEnd: b.cycle_end, mealsPerDay: b.meals_per_day, amountDueInr: b.amount_due_inr,
      }, "WEB");
      return reply.code(201).send(r);
    });
    priv.get<{ Params: IdParams }>("/api/subscribers/:id", async (req) => ledger.subscriberDetail(op(req), req.params.id));
    priv.post<{ Params: IdParams }>("/api/subscribers/:id/meals", async (req, reply) => {
      const b = Meal.parse(req.body);
      const result = await ledger.logMeal(op(req), {
        ref: req.params.id,
        mealType: b.meal_type,
        deltaCredits: -1,
        occurredAt: b.occurred_at,
        note: b.source_note,
      }, "WEB", b.idempotency_key);
      return reply.code(result.replayed ? 200 : 201).send(result);
    });
    priv.patch<{ Params: IdParams }>("/api/subscribers/:id", async (req) => {
      const { phone_or_handle, plan_name, meals_per_day, ...rest } = SubscriberPatch.parse(req.body);
      return ledger.updateSubscriber(op(req), req.params.id, {
        ...rest,
        ...(phone_or_handle !== undefined ? { handle: phone_or_handle } : {}),
        ...(plan_name !== undefined ? { planName: plan_name } : {}),
        ...(meals_per_day !== undefined ? { mealsPerDay: meals_per_day } : {}),
      });
    });
    priv.post<{ Params: IdParams }>("/api/subscribers/:id/adjustments", async (req, reply) => {
      const b = Adjustment.parse(req.body);
      const input = "target_balance" in b ? { target: b.target_balance, reason: b.reason } : { delta: b.delta_credits, reason: b.reason };
      return reply.code(201).send(await ledger.adjust(op(req), req.params.id, input));
    });
    priv.post<{ Params: IdParams }>("/api/subscribers/:id/pass/rotate", async (req) => ledger.rotatePass(op(req), req.params.id));

    priv.post<{ Params: IdParams }>("/api/subscribers/:id/cycles", async (req, reply) => {
      const b = z.strictObject({ start_date: day, end_date: day, credits: z.number().int().min(0).max(1000), amount_due_inr: inr.default(0) }).parse(req.body);
      return reply.code(201).send(await ledger.startCycle(op(req), req.params.id, {
        startDate: b.start_date, endDate: b.end_date, credits: b.credits, amountDueInr: b.amount_due_inr,
      }));
    });
    priv.patch<{ Params: { id: string; cycleId: string } }>("/api/subscribers/:id/cycles/:cycleId", async (req) => {
      const b = z.strictObject({ start_date: day, end_date: day, amount_due_inr: inr, amount_paid_inr: inr }).partial().parse(req.body);
      return ledger.updateCycle(op(req), req.params.id, req.params.cycleId, {
        ...(b.start_date !== undefined ? { startDate: b.start_date } : {}),
        ...(b.end_date !== undefined ? { endDate: b.end_date } : {}),
        ...(b.amount_due_inr !== undefined ? { amountDueInr: b.amount_due_inr } : {}),
        ...(b.amount_paid_inr !== undefined ? { amountPaidInr: b.amount_paid_inr } : {}),
      });
    });

    priv.post<{ Params: IdParams }>("/api/entries/:id/void", async (req) => {
      const b = z.strictObject({ reason }).parse(req.body);
      return ledger.voidEntry(op(req), req.params.id, b.reason);
    });
    priv.post<{ Params: IdParams }>("/api/entries/:id/correct", async (req) => {
      const b = z.strictObject({ reason, delta_credits: nonZero }).parse(req.body);
      return ledger.voidEntry(op(req), req.params.id, b.reason, { deltaCredits: b.delta_credits });
    });

    priv.get<{ Params: { label: string } }>("/api/cycles/:label", async (req) => ledger.cycleSummary(op(req), req.params.label));

    priv.get("/api/mcp", async (req) => {
      const { operator } = req as Authed;
      const tokens = await prisma.mcpToken.findMany({ where: { operatorId: operator.id, revokedAt: null }, orderBy: { createdAt: "asc" } });
      return {
        mcp_url: `${config.publicBaseUrl}/mcp`,
        // Only hashes are stored, so just the shared demo token can be shown again.
        demo_token: operator.isDemo ? config.demoMcpToken : null,
        tokens: tokens.map((t) => ({ id: t.id, label: t.label, last_used_at: t.lastUsedAt, created_at: t.createdAt })),
      };
    });
    priv.post("/api/mcp/tokens", strict, async (req, reply) => {
      const b = z.strictObject({ label: z.string().trim().min(2).max(60) }).parse(req.body);
      return reply.code(201).send(await operators.createMcpToken(op(req), b.label));
    });
    priv.delete<{ Params: IdParams }>("/api/mcp/tokens/:id", async (req) => {
      await operators.revokeMcpToken(op(req), req.params.id);
      return { ok: true };
    });
  });
}
