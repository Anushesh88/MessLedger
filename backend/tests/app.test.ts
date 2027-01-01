import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { migrate, prisma } from "../src/db.js";
import { addDays, isDay, parseInstant, parseLabel, dayOf, today } from "../src/domain/dates.js";
import { normalizeHandle } from "../src/domain/ledger.js";
import { createMcpToken, register } from "../src/domain/operators.js";
import { buildApp, redactUrl } from "../src/http/app.js";
import { seedDemo } from "../src/seed-data.js";

let app: FastifyInstance;
let base: string;
let mcp: Client;
let cookie: string;
let otherToken: string;

async function connect(url: string, token?: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
  return client;
}
const call = async (name: string, args: Record<string, unknown>, client = mcp) => {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]!.text;
  return { error: r.isError === true, text, data: r.structuredContent as any };
};
const web = async (method: string, path: string, body?: unknown, auth = cookie) => {
  const r = await fetch(base + path, {
    method,
    headers: { ...(auth ? { cookie: auth } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as any, headers: r.headers };
};
const start = addDays(today(), -5);
const newSub = (handle: string, extra = {}) => ({
  name: "Isha Pawar", phone_or_handle: handle, plan_name: "Monthly 2-meal veg", opening_credits: 60,
  cycle_start: start, cycle_end: addDays(start, 29), ...extra,
});

beforeAll(async () => {
  migrate();
  await seedDemo();
  app = await buildApp({ logger: false });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  mcp = await connect(`${base}/mcp`, config.demoMcpToken);
  const other = await register("Other Mess", "other@example.com", "a-long-password");
  otherToken = (await createMcpToken(other.id, "test")).token;
  const r = await web("POST", "/api/auth/demo", undefined, "");
  cookie = r.headers.get("set-cookie")!.split(";")[0]!;
});
afterAll(async () => { await mcp.close(); await app.close(); await prisma.$disconnect(); });

describe("pure helpers", () => {
  it("handles dates in India time", () => {
    expect(isDay("2026-02-30")).toBe(false);
    expect(dayOf(parseInstant("2026-12-30T20:30:00Z"))).toBe("2026-12-31");
    expect(dayOf(parseInstant("2026-12-30T23:30:00"))).toBe("2026-12-30");
    expect(() => parseInstant("yesterday")).toThrow();
    expect(parseLabel("December 2026")).toBe("2026-12");
    expect(() => parseLabel("2026-13")).toThrow();
  });
  it("treats every spelling of an Indian number as one handle", () => {
    for (const s of ["9000000001", "+91 90000 00001", "09000000001", "91-90000-00001"]) expect(normalizeHandle(s), s).toBe("+919000000001");
    expect(normalizeHandle("@Rohan-B204")).toBe("rohan-b204");
  });
  it("hides secret links in logs", () => {
    expect(redactUrl("/mcp/mlk_secret")).toBe("/mcp/[hidden]");
    expect(redactUrl("/api/pass/secret/export.csv")).toBe("/api/pass/[hidden]/export.csv");
  });
});

describe("MCP", () => {
  it("exposes exactly the five tools, also through the link form", async () => {
    const names = ["apply_rebate", "create_subscriber", "get_subscriber_ledger", "list_cycle_summary", "log_meal_event"];
    expect((await mcp.listTools()).tools.map((t) => t.name).sort()).toEqual(names);
    const viaLink = await connect(`${base}/mcp/${config.demoMcpToken}`);
    expect((await viaLink.listTools()).tools).toHaveLength(5);
    await viaLink.close();
  });

  it("rejects missing and unknown tokens", async () => {
    const post = (p: string, h = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: "{}" });
    expect((await post("/mcp")).status).toBe(401);
    expect((await post("/mcp", { authorization: "Bearer nope" })).status).toBe(401);
    expect((await post("/mcp/nope")).status).toBe(404);
  });

  it("runs create, log, rebate and ledger with correct balances", async () => {
    const created = await call("create_subscriber", newSub("isha-1"));
    expect(created.error, created.text).toBe(false);
    expect(created.data.subscriber).toMatchObject({ balance_credits: 60, source: "MCP" });

    const meal = { subscriber_id_or_handle: "isha-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), source_note: "register", idempotency_key: "isha-lunch-1" };
    expect((await call("log_meal_event", meal)).data).toMatchObject({ replayed: false, subscriber: { balance_credits: 59 } });
    expect((await call("log_meal_event", meal)).data).toMatchObject({ replayed: true, subscriber: { balance_credits: 59 } });

    const reused = await call("log_meal_event", { ...meal, meal_type: "DINNER" });
    expect(reused.error).toBe(true);
    expect(reused.text).toContain("different request");

    const again = await call("log_meal_event", { ...meal, idempotency_key: "isha-lunch-2" });
    expect(again.data.warnings[0]).toContain("already had lunch");

    const rebate = { subscriber_id_or_handle: "isha-1", days_count: 3, reason: "home visit", idempotency_key: "isha-rebate-1" };
    expect((await call("apply_rebate", rebate)).data.entry.delta_credits).toBe(6);
    await call("apply_rebate", rebate);
    const ledger = await call("get_subscriber_ledger", { subscriber_id_or_handle: "isha-1" });
    expect(ledger.data.subscriber.balance_credits).toBe(64);
    expect(ledger.data.total_entries).toBe(4);
  });

  it("charges once when 25 identical calls arrive together", async () => {
    await call("create_subscriber", newSub("race-1"));
    const args = { subscriber_id_or_handle: "race-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "race-key-1" };
    const results = await Promise.all(Array.from({ length: 25 }, () => call("log_meal_event", args)));
    expect(results.filter((r) => r.error).map((r) => r.text)).toEqual([]);
    expect(results.filter((r) => !r.data.replayed)).toHaveLength(1);
    expect((await call("get_subscriber_ledger", { subscriber_id_or_handle: "race-1" })).data.subscriber.balance_credits).toBe(59);
  });

  it("keeps every write when 25 different calls arrive together", async () => {
    await call("create_subscriber", newSub("race-2"));
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => call("log_meal_event", {
      subscriber_id_or_handle: "race-2", meal_type: "DINNER", delta_credits: -1, occurred_at: today(), idempotency_key: `race2-key-${i}`,
    })));
    expect(results.filter((r) => r.error).map((r) => r.text)).toEqual([]);
    expect((await call("get_subscriber_ledger", { subscriber_id_or_handle: "race-2" })).data.subscriber.balance_credits).toBe(35);
  });

  it("lets a failed call be retried with the same key", async () => {
    const args = { subscriber_id_or_handle: "late-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "late-key-1" };
    expect((await call("log_meal_event", args)).error).toBe(true);
    await call("create_subscriber", newSub("late-1"));
    expect((await call("log_meal_event", args)).data.replayed).toBe(false);
  });

  it("refuses wrong signs, future meals, out-of-cycle dates, unknown fields and bare names", async () => {
    await call("create_subscriber", newSub("strict-1"));
    const ok = { subscriber_id_or_handle: "strict-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "strict-key-1" };
    expect((await call("log_meal_event", { ...ok, delta_credits: 1 })).text).toContain("must be negative");
    expect((await call("log_meal_event", { ...ok, occurred_at: addDays(today(), 2) })).text).toContain("future");
    expect((await call("log_meal_event", { ...ok, occurred_at: addDays(start, -1) })).text).toContain("outside every billing cycle");
    expect((await call("log_meal_event", { ...ok, surprise: 1 })).error).toBe(true);
    expect((await call("log_meal_event", { ...ok, meal_type: "SNACK" })).error).toBe(true);
    const byName = await call("get_subscriber_ledger", { subscriber_id_or_handle: "Aarav" });
    expect(byName.text).toContain("Aarav Kulkarni (+919000000001)");
    expect((await call("create_subscriber", newSub("strict-1"))).text).toContain("already belongs to");
    expect((await call("create_subscriber", newSub("strict-2", { cycle_end: addDays(start, -1) }))).error).toBe(true);
  });

  it("keeps operators apart", async () => {
    const other = await connect(`${base}/mcp`, otherToken);
    expect((await call("get_subscriber_ledger", { subscriber_id_or_handle: "9000000001" }, other)).error).toBe(true);
    const mine = (await call("get_subscriber_ledger", { subscriber_id_or_handle: "9000000001" })).data.subscriber;
    expect((await call("get_subscriber_ledger", { subscriber_id_or_handle: mine.id }, other)).error).toBe(true);
    // The same phone and the same key in another tenant are independent.
    expect((await call("create_subscriber", newSub("9000000001"), other)).error).toBe(false);
    const meal = { subscriber_id_or_handle: "9000000001", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "isha-lunch-1" };
    expect((await call("log_meal_event", meal, other)).data.subscriber.balance_credits).toBe(59);
    expect((await call("list_cycle_summary", { cycle_label: start.slice(0, 7) }, other)).data.subscribers).toHaveLength(1);
    await other.close();
  });
});

describe("web edits", () => {
  it("serves the dashboard and the subscriber pass page", async () => {
    const dashboard = await fetch(base);
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain("Your subscriber ledger");
    expect((await fetch(`${base}/assets/dashboard.js`)).status).toBe(200);

    const pass = await fetch(`${base}/pass/pass-page-test-token`);
    expect(pass.status).toBe(200);
    expect(pass.headers.get("x-robots-tag")).toBe("noindex");
    expect(pass.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await pass.text()).toContain("MEAL CREDITS REMAINING");
  });

  it("records one meal from the authenticated dashboard and safely replays retries", async () => {
    const { data } = await call("create_subscriber", newSub("dashboard-meal-1"));
    const path = `/api/subscribers/${data.subscriber.id}/meals`;
    const payload = {
      meal_type: "LUNCH",
      occurred_at: `${today()}T13:10:00+05:30`,
      idempotency_key: "dashboard-meal-1",
    };

    expect((await web("POST", path, payload, "")).status).toBe(401);
    const first = await web("POST", path, payload);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ replayed: false, subscriber: { balance_credits: 59 }, entry: { source: "WEB", delta_credits: -1 } });

    const retry = await web("POST", path, payload);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true, subscriber: { balance_credits: 59 } });
  });

  it("edits a Claude-created subscriber and shows it on the public pass", async () => {
    const { data } = await call("create_subscriber", newSub("pass-1", { amount_due_inr: 3200 }));
    const meal = await call("log_meal_event", { subscriber_id_or_handle: "pass-1", meal_type: "LUNCH", delta_credits: -2, occurred_at: today(), source_note: "private note", idempotency_key: "pass-key-1" });
    const id = data.subscriber.id;
    const path = `/api/pass/${data.subscriber.pass_url.split("/").pop()}`;
    const pass = async () => (await web("GET", path, undefined, "")).body;
    expect((await pass()).balance_credits).toBe(58);

    expect((await web("POST", `/api/entries/${meal.data.entry.id}/correct`, { delta_credits: -1, reason: "no guest" })).status).toBe(200);
    expect((await pass()).balance_credits).toBe(59);
    expect((await web("POST", `/api/entries/${meal.data.entry.id}/void`, { reason: "twice" })).status).toBe(409);

    await web("PATCH", `/api/subscribers/${id}`, { name: "Isha P.", notes: "secret note" });
    await web("PATCH", `/api/subscribers/${id}/cycles/${data.subscriber.cycle.id}`, { end_date: addDays(start, 34), amount_paid_inr: 1200.5 });
    expect((await web("POST", `/api/subscribers/${id}/adjustments`, { target_balance: 40, reason: "recount" })).body.entry.delta_credits).toBe(-19);

    const p = await pass();
    expect(p).toMatchObject({ name: "Isha P.", balance_credits: 40, amount_pending_inr: 1999.5, cycle: { end_date: addDays(start, 34) } });
    expect(JSON.stringify(p)).not.toMatch(/secret|private|pass-1/);
    expect(p.activity.reduce((t: number, a: any) => t + a.delta_credits, 0)).toBe(40);
    expect(await (await fetch(`${base}${path}/export.csv`)).text()).toContain("date,type,meal,credits");

    const rotated = await web("POST", `/api/subscribers/${id}/pass/rotate`);
    expect(rotated.status).toBe(200);
    expect((await web("GET", path, undefined, "")).status).toBe(404);
  });

  it("leaves voided meals out of the cycle summary", async () => {
    const { data } = await call("create_subscriber", newSub("sum-1"));
    const m = await call("log_meal_event", { subscriber_id_or_handle: "sum-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "sum-key-1" });
    await web("POST", `/api/entries/${m.data.entry.id}/void`, { reason: "mistake" });
    const s = (await call("list_cycle_summary", { cycle_label: start.slice(0, 7) })).data.subscribers.find((r: any) => r.subscriber_id === data.subscriber.id);
    expect(s).toMatchObject({ meals_used: 0, credits_added: 60, adjustment_credits: 0, balance_credits: 60 });
  });

  it("carries unused credits into a renewed cycle and refuses overlaps", async () => {
    const { data } = await call("create_subscriber", newSub("renew-1"));
    const url = `/api/subscribers/${data.subscriber.id}/cycles`;
    expect((await web("POST", url, { start_date: today(), end_date: addDays(today(), 29), credits: 60 })).status).toBe(409);
    const next = addDays(start, 30);
    expect((await web("POST", url, { start_date: next, end_date: addDays(next, 29), credits: 60 })).body.subscriber.balance_credits).toBe(120);
  });

  it("blocks meals for a paused subscriber", async () => {
    const { data } = await call("create_subscriber", newSub("pause-1"));
    await web("PATCH", `/api/subscribers/${data.subscriber.id}`, { status: "PAUSED" });
    const r = await call("log_meal_event", { subscriber_id_or_handle: "pause-1", meal_type: "LUNCH", delta_credits: -1, occurred_at: today(), idempotency_key: "pause-key-1" });
    expect(r.text).toContain("is paused");
  });

  it("requires a session and stops cross-tenant access", async () => {
    expect((await web("GET", "/api/subscribers", undefined, "")).status).toBe(401);
    const login = await web("POST", "/api/auth/login", { email: "other@example.com", password: "a-long-password" }, "");
    const theirs = login.headers.get("set-cookie")!.split(";")[0]!;
    const id = (await web("GET", "/api/subscribers?search=Aarav")).body.subscribers[0].id;
    const entry = (await web("GET", `/api/subscribers/${id}`)).body.entries[0].id;
    expect((await web("GET", `/api/subscribers/${id}`, undefined, theirs)).status).toBe(404);
    expect((await web("PATCH", `/api/subscribers/${id}`, { name: "Hacked" }, theirs)).status).toBe(404);
    expect((await web("POST", `/api/entries/${entry}/void`, { reason: "hack" }, theirs)).status).toBe(404);
    expect((await web("POST", "/api/auth/login", { email: "other@example.com", password: "wrong" }, "")).status).toBe(401);
  });

  it("revokes tokens but protects the shared demo token", async () => {
    const made = (await web("POST", "/api/mcp/tokens", { label: "Laptop" })).body;
    const c = await connect(`${base}/mcp`, made.token);
    await c.close();
    expect((await web("DELETE", `/api/mcp/tokens/${made.id}`)).status).toBe(200);
    await expect(connect(`${base}/mcp`, made.token)).rejects.toThrow();
    const demo = (await web("GET", "/api/mcp")).body.tokens.find((t: any) => t.label === "Shared demo token");
    expect((await web("DELETE", `/api/mcp/tokens/${demo.id}`)).status).toBe(403);
  });
});

describe("guarantees", () => {
  it("makes ledger rows immutable in the database itself", async () => {
    const e = await prisma.mealLedgerEntry.findFirstOrThrow();
    await expect(prisma.mealLedgerEntry.update({ where: { id: e.id }, data: { deltaCredits: 5 } })).rejects.toThrow();
    await expect(prisma.mealLedgerEntry.delete({ where: { id: e.id } })).rejects.toThrow();
  });
  it("answers /health", async () => {
    expect((await web("GET", "/health", undefined, "")).body).toMatchObject({ status: "ok", database: "ok" });
  });
  it("passes the zero-AI check, and the check does catch violations", () => {
    const script = join(import.meta.dirname, "../../scripts/check-no-ai.mjs");
    expect(execFileSync("node", [script], { encoding: "utf8" })).toContain("PASS");
    const bad = { "a.ts": 'import X from "open' + 'ai";', "b.env": "SOME_VENDOR_" + "API_KEY=1", "package.json": JSON.stringify({ dependencies: { ["@anthropic" + "-ai/sdk"]: "1" } }) };
    for (const [name, text] of Object.entries(bad)) {
      const dir = mkdtempSync(join(tmpdir(), "bad-"));
      writeFileSync(join(dir, name), text);
      expect(() => execFileSync("node", [script, dir], { stdio: "pipe" }), name).toThrow();
    }
  });
});
