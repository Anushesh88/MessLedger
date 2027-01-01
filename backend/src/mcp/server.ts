import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { isDay, today } from "../domain/dates.js";
import { DomainError } from "../domain/errors.js";
import { applyRebate, createSubscriber, cycleSummary, getLedger, logMeal, type SubscriberView } from "../domain/ledger.js";

/* ---------- Schemas ---------- */

const day = (what: string) => z.string().refine(isDay, "Use a real date as YYYY-MM-DD").describe(what);
const ref = z.string().trim().min(2).max(80).describe("Phone number, handle or subscriber id. A name alone is not accepted.");
const idempotencyKey = z.string().trim().min(8).max(120)
  .describe("Unique per real-world event, e.g. 'meal-9000000001-2026-12-30-lunch'. Reuse the SAME key when retrying; a retry never charges twice.");

const Cycle = z.object({
  id: z.string(), label: z.string(), start_date: z.string(), end_date: z.string(),
  status: z.enum(["UPCOMING", "RUNNING", "ENDED"]), days_left: z.number(),
  amount_due_inr: z.number(), amount_paid_inr: z.number(),
});
const SubscriberOut = z.object({
  id: z.string(), name: z.string(), handle: z.string(), plan_name: z.string(), meals_per_day: z.number(),
  status: z.string(), source: z.string(), balance_credits: z.number(), low_balance: z.boolean(),
  cycle: Cycle, pass_url: z.string(),
});
const EntryOut = z.object({
  id: z.string(), type: z.string(), meal_type: z.string().nullable(), delta_credits: z.number(), note: z.string(),
  source: z.string(), occurred_at: z.string(), created_at: z.string(), voided: z.boolean(), reverses_entry_id: z.string().nullable(),
});
const MutationOut = z.object({ subscriber: SubscriberOut, entry: EntryOut, warnings: z.array(z.string()), replayed: z.boolean() });

/* ---------- Results ---------- */

type Json = Record<string, unknown>;

/** A sentence for people, the same data as JSON text, and structuredContent for clients that read it. */
const ok = <T extends Json>(text: string, data: T) => ({
  content: [{ type: "text" as const, text }, { type: "text" as const, text: JSON.stringify(data) }],
  structuredContent: data,
});

/** Domain errors explain how to recover. Anything else is logged and kept generic. */
async function run<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (e) {
    if (!(e instanceof DomainError)) console.error("[mcp]", e);
    const text = e instanceof DomainError ? e.message : "MessLedger hit an unexpected error. It is safe to retry with the same idempotency_key.";
    return { isError: true as const, content: [{ type: "text" as const, text }] };
  }
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const balanceLine = (s: SubscriberView) =>
  `${s.name} has ${s.balance_credits} meal credits. Cycle ${s.cycle.start_date} to ${s.cycle.end_date}. Live pass: ${s.pass_url}`;
const replayLine = (r: boolean) => (r ? "Already recorded earlier with this key, so nothing was added again. The figures below are from that first call.\n" : "");

/* ---------- Server ---------- */

export function buildMcpServer(operatorId: string): McpServer {
  const server = new McpServer(
    { name: "messledger", version: "0.1.0" },
    {
      instructions: `MessLedger keeps meal credits for one mess operator in India. Times without an offset are India time; today is ${today()}. One meal eaten is delta_credits -1. Balances come from the server: report the returned number and never work it out yourself. If a subscriber is not found, use a candidate handle from the error or ask the user.`,
    },
  );
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool("create_subscriber", {
    title: "Create subscriber",
    description: "Add a student or tiffin customer with a meal plan, a billing cycle and opening credits. Returns the subscriber and a live pass link to share. Fails if the phone or handle is already in use.",
    inputSchema: z.strictObject({
      name: z.string().trim().min(2).max(80).describe("Full name"),
      phone_or_handle: z.string().trim().min(3).max(60).describe("Indian mobile number or a short handle such as 'rohan-b204'"),
      plan_name: z.string().trim().min(2).max(60).describe("e.g. 'Monthly 2-meal veg'"),
      opening_credits: z.number().int().min(0).max(1000).describe("Meals prepaid for this cycle, e.g. 60"),
      cycle_start: day("First day of the cycle, YYYY-MM-DD"),
      cycle_end: day("Last day of the cycle, inclusive, YYYY-MM-DD"),
      meals_per_day: z.number().int().min(1).max(3).default(2).describe("Meals the plan covers per day. Sets how many credits one rebate day returns."),
      amount_due_inr: z.number().min(0).max(1_000_000).default(0).describe("Cycle fee in rupees, if known"),
      idempotency_key: idempotencyKey.optional(),
    }),
    outputSchema: z.object({ subscriber: SubscriberOut, replayed: z.boolean() }),
    annotations: write,
  }, (a) => run(async () => {
    const r = await createSubscriber(operatorId, {
      name: a.name, handle: a.phone_or_handle, planName: a.plan_name, openingCredits: a.opening_credits,
      cycleStart: a.cycle_start, cycleEnd: a.cycle_end, mealsPerDay: a.meals_per_day, amountDueInr: a.amount_due_inr,
    }, "MCP", a.idempotency_key);
    return ok(`${replayLine(r.replayed)}Created ${r.subscriber.name} (${r.subscriber.handle}) on ${r.subscriber.plan_name}.\n${balanceLine(r.subscriber)}`, r);
  }));

  server.registerTool("log_meal_event", {
    title: "Log meal",
    description: "Record a meal that was served. Uses credits, so delta_credits is negative: -1 for one meal, -2 if the subscriber brought a guest. Call once per meal. Do not use it to give credits back; use apply_rebate.",
    inputSchema: z.strictObject({
      subscriber_id_or_handle: ref,
      meal_type: z.enum(["BREAKFAST", "LUNCH", "DINNER"]),
      delta_credits: z.number().int().min(-10).max(10).describe("Negative whole number. -1 is one meal."),
      occurred_at: z.string().min(10).max(40).describe("When it was served, e.g. 2026-12-30T13:15:00+05:30. A bare date is fine."),
      source_note: z.string().trim().max(200).default("").describe("Where this came from, e.g. 'lunch register photo'"),
      idempotency_key: idempotencyKey,
    }),
    outputSchema: MutationOut,
    annotations: write,
  }, (a) => run(async () => {
    const r = await logMeal(operatorId, {
      ref: a.subscriber_id_or_handle, mealType: a.meal_type, deltaCredits: a.delta_credits, occurredAt: a.occurred_at, note: a.source_note,
    }, "MCP", a.idempotency_key);
    const warn = r.warnings.map((w) => `\nNote: ${w}`).join("");
    return ok(`${replayLine(r.replayed)}${a.meal_type} logged (${signed(r.entry.delta_credits)}).\n${balanceLine(r.subscriber)}${warn}`, r);
  }));

  server.registerTool("apply_rebate", {
    title: "Apply rebate",
    description: "Return credits for days away or mess holidays. Credits returned = days_count x the plan's meals per day, worked out by the server. Applies to the current cycle.",
    inputSchema: z.strictObject({
      subscriber_id_or_handle: ref,
      days_count: z.number().int().min(1).max(31).describe("Whole days to rebate"),
      reason: z.string().trim().min(3).max(200).describe("e.g. 'home for Diwali, 3 days'"),
      idempotency_key: idempotencyKey,
    }),
    outputSchema: MutationOut,
    annotations: write,
  }, (a) => run(async () => {
    const r = await applyRebate(operatorId, { ref: a.subscriber_id_or_handle, days: a.days_count, reason: a.reason }, "MCP", a.idempotency_key);
    return ok(`${replayLine(r.replayed)}Rebate applied (${signed(r.entry.delta_credits)}).\n${balanceLine(r.subscriber)}`, r);
  }));

  server.registerTool("get_subscriber_ledger", {
    title: "Get subscriber ledger",
    description: "Current balance, cycle and the 50 most recent ledger entries for one subscriber, newest first.",
    inputSchema: z.strictObject({ subscriber_id_or_handle: ref }),
    outputSchema: z.object({ subscriber: SubscriberOut, entries: z.array(EntryOut), total_entries: z.number(), truncated: z.boolean() }),
    annotations: read,
  }, (a) => run(async () => {
    const r = await getLedger(operatorId, a.subscriber_id_or_handle);
    const lines = r.entries.slice(0, 15).map((e) =>
      `${e.occurred_at.slice(0, 10)}  ${signed(e.delta_credits).padStart(4)}  ${e.type}${e.meal_type ? ` ${e.meal_type}` : ""}${e.voided ? " (voided)" : ""}${e.note ? `  ${e.note}` : ""}`);
    return ok(`${balanceLine(r.subscriber)}\n${r.total_entries} entries in total. Latest:\n${lines.join("\n")}`, r);
  }));

  const SummaryRow = z.object({
    subscriber_id: z.string(), name: z.string(), handle: z.string(), status: z.string(), start_date: z.string(), end_date: z.string(),
    credits_added: z.number(), meals_used: z.number(), rebate_credits: z.number(), adjustment_credits: z.number(),
    balance_credits: z.number(), amount_due_inr: z.number(), amount_paid_inr: z.number(),
  });
  server.registerTool("list_cycle_summary", {
    title: "List cycle summary",
    description: "Month-end view of every subscriber whose cycle starts in the given month: credits, meals used, rebates, balance, amount due and paid. Also lists the labels that exist.",
    inputSchema: z.strictObject({ cycle_label: z.string().trim().min(6).max(20).describe("Month the cycle starts in: '2026-12' or 'Dec 2026'") }),
    outputSchema: z.object({
      cycle_label: z.string(), subscribers: z.array(SummaryRow),
      totals: z.object({ subscribers: z.number(), meals_used: z.number(), rebate_credits: z.number(), amount_due_inr: z.number(), amount_paid_inr: z.number() }),
      available_labels: z.array(z.string()),
    }),
    annotations: read,
  }, (a) => run(async () => {
    const r = await cycleSummary(operatorId, a.cycle_label);
    if (!r.subscribers.length) return ok(`No cycles start in ${r.cycle_label}. Labels in use: ${r.available_labels.join(", ") || "none yet"}.`, r);
    const lines = r.subscribers.map((s) =>
      `${s.name}: ${s.meals_used} meals used, ${s.rebate_credits} rebated, ${s.balance_credits} left, Rs ${s.amount_paid_inr} of Rs ${s.amount_due_inr} paid`);
    return ok(`Cycle ${r.cycle_label}: ${r.totals.subscribers} subscribers, ${r.totals.meals_used} meals used, Rs ${r.totals.amount_paid_inr} of Rs ${r.totals.amount_due_inr} collected.\n${lines.join("\n")}`, r);
  }));

  return server;
}
