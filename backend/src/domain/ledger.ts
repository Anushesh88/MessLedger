import { config } from "../config.js";
import { prisma, type Tx } from "../db.js";
import type { BillingCycle, MealLedgerEntry, Subscriber } from "../generated/prisma/client.js";
import { dayOf, daysBetween, labelFor, parseInstant, parseLabel, today } from "./dates.js";
import { DomainError, isUniqueViolation } from "./errors.js";
import { randomToken, sha256 } from "./secrets.js";

export type Source = "MCP" | "WEB" | "SYSTEM";
export type MealType = "BREAKFAST" | "LUNCH" | "DINNER";
export type SubscriberStatus = "ACTIVE" | "PAUSED" | "ENDED";

const LOW_BALANCE = 5;
const toPaise = (inr: number) => Math.round(inr * 100);
const toInr = (paise: number) => paise / 100;

/* ---------- Idempotency ---------- */

/**
 * Runs a mutation once per (operator, key). The key row and the mutation commit
 * together, so a retry either replays the stored answer or finds nothing done.
 */
export async function once<T extends object>(
  operatorId: string,
  tool: string,
  key: string | undefined,
  request: object,
  work: (tx: Tx) => Promise<T>,
): Promise<T & { replayed: boolean }> {
  if (!key) return { ...(await prisma.$transaction(work)), replayed: false };
  const requestHash = sha256(JSON.stringify([tool, request]));
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.idempotencyRecord.create({ data: { operatorId, key, tool, requestHash } });
      const result = await work(tx);
      await tx.idempotencyRecord.update({
        where: { operatorId_key: { operatorId, key } },
        data: { response: JSON.stringify(result) },
      });
      return { ...result, replayed: false };
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const prior = await prisma.idempotencyRecord.findUnique({ where: { operatorId_key: { operatorId, key } } });
    if (!prior) throw e;
    if (prior.requestHash !== requestHash) {
      throw new DomainError(409, `Idempotency key "${key}" was already used for a different request. Nothing was changed. Use a new key for a new event.`);
    }
    return { ...(JSON.parse(prior.response) as T), replayed: true };
  }
}
/* ---------- Balance: always a SQL SUM, never a stored number ---------- */

export async function balanceOf(tx: Tx, subscriberId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ balance: number | bigint }[]>`
    SELECT COALESCE(SUM("deltaCredits"), 0) AS balance FROM "MealLedgerEntry" WHERE "subscriberId" = ${subscriberId}`;
  return Number(rows[0]!.balance);
}

/* ---------- Lookups ---------- */

/** Indian mobile numbers become +91XXXXXXXXXX. Anything else is a lowercase handle. */
export function normalizeHandle(raw: string): string {
  const value = raw.trim();
  if (/^[+\d][\d\s().-]*$/.test(value)) {
    const digits = value.replace(/\D/g, "").replace(/^0+/, "");
    if (digits.length === 10) return `+91${digits}`;
    return `+${digits}`;
  }
  return value.replace(/^@/, "").toLowerCase();
}

export async function findSubscriber(tx: Tx, operatorId: string, ref: string): Promise<Subscriber> {
  const hit = await tx.subscriber.findFirst({
    where: { operatorId, OR: [{ id: ref.trim() }, { handle: normalizeHandle(ref) }] },
  });
  if (hit) return hit;
  // A name is never enough to write to a ledger. Offer candidates and let the caller pick.
  const near = await tx.subscriber.findMany({ where: { operatorId, name: { contains: ref.trim() } }, take: 5 });
  const hint = near.length
    ? ` Did you mean: ${near.map((s) => `${s.name} (${s.handle})`).join(", ")}? Call again with the handle.`
    : " Use the phone number, handle or subscriber id.";
  throw new DomainError(404, `No subscriber matches "${ref}".${hint}`);
}

/** The cycle running today, otherwise the most recent one. */
async function currentCycle(tx: Tx, subscriberId: string): Promise<BillingCycle> {
  const cycles = await tx.billingCycle.findMany({ where: { subscriberId }, orderBy: { startDate: "desc" } });
  const now = today();
  const cycle = cycles.find((c) => c.startDate <= now && now <= c.endDate) ?? cycles[0];
  if (!cycle) throw new DomainError(409, "This subscriber has no billing cycle.");
  return cycle;
}

async function cycleFor(tx: Tx, subscriberId: string, day: string): Promise<BillingCycle> {
  const cycle = await tx.billingCycle.findFirst({
    where: { subscriberId, startDate: { lte: day }, endDate: { gte: day } },
  });
  if (cycle) return cycle;
  const now = await currentCycle(tx, subscriberId);
  throw new DomainError(409, `${day} is outside every billing cycle. The latest cycle runs ${now.startDate} to ${now.endDate}. Start or extend a cycle in the MessLedger app first.`);
}

function requireActive(s: Subscriber): void {
  if (s.status !== "ACTIVE") {
    throw new DomainError(409, `${s.name} is ${s.status.toLowerCase()}. Set the status back to active in the MessLedger app before adding entries.`);
  }
}

async function checkCycle(tx: Tx, subscriberId: string, start: string, end: string, exceptId?: string): Promise<void> {
  if (end < start) throw new DomainError(400, "The cycle must end on or after its start date.");
  if (daysBetween(start, end) > 366) throw new DomainError(400, "A cycle can't be longer than a year.");
  const clash = await tx.billingCycle.findFirst({
    where: { subscriberId, startDate: { lte: end }, endDate: { gte: start }, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (clash) throw new DomainError(409, `These dates overlap the cycle ${clash.startDate} to ${clash.endDate}.`);
}

/* ---------- Views ---------- */

type EntryRow = MealLedgerEntry & { reversedBy: { id: string } | null };

const entryView = (e: EntryRow) => ({
  id: e.id,
  type: e.type,
  meal_type: e.mealType,
  delta_credits: e.deltaCredits,
  note: e.note,
  source: e.source,
  occurred_at: e.occurredAt.toISOString(),
  created_at: e.createdAt.toISOString(),
  voided: e.reversedBy !== null,
  reverses_entry_id: e.reversesEntryId,
});
export type EntryView = ReturnType<typeof entryView>;

function cycleStatus(c: BillingCycle): "UPCOMING" | "RUNNING" | "ENDED" {
  const now = today();
  return now < c.startDate ? "UPCOMING" : now > c.endDate ? "ENDED" : "RUNNING";
}

const cycleView = (c: BillingCycle) => ({
  id: c.id,
  label: c.label,
  start_date: c.startDate,
  end_date: c.endDate,
  status: cycleStatus(c),
  days_left: Math.max(0, daysBetween(today(), c.endDate)),
  amount_due_inr: toInr(c.amountDuePaise),
  amount_paid_inr: toInr(c.amountPaidPaise),
});

export const passUrl = (token: string) => `${config.publicBaseUrl}/pass/${token}`;

async function subscriberView(tx: Tx, s: Subscriber) {
  const balance = await balanceOf(tx, s.id);
  return {
    id: s.id,
    name: s.name,
    handle: s.handle,
    plan_name: s.planName,
    meals_per_day: s.mealsPerDay,
    status: s.status,
    source: s.source,
    balance_credits: balance,
    low_balance: balance <= LOW_BALANCE,
    cycle: cycleView(await currentCycle(tx, s.id)),
    pass_url: passUrl(s.passToken),
  };
}
export type SubscriberView = Awaited<ReturnType<typeof subscriberView>>;

async function mutationView(tx: Tx, s: Subscriber, entryId: string, warnings: string[] = []) {
  const entry = await tx.mealLedgerEntry.findUniqueOrThrow({
    where: { id: entryId },
    include: { reversedBy: { select: { id: true } } },
  });
  return { subscriber: await subscriberView(tx, s), entry: entryView(entry), warnings };
}

/* ---------- Mutations shared by MCP and web ---------- */

export interface NewSubscriber {
  name: string;
  handle: string;
  planName: string;
  openingCredits: number;
  cycleStart: string;
  cycleEnd: string;
  mealsPerDay: number;
  amountDueInr: number;
}

export function createSubscriber(operatorId: string, input: NewSubscriber, source: Source, key?: string) {
  const handle = normalizeHandle(input.handle);
  return once(operatorId, "create_subscriber", key, input, async (tx) => {
    const existing = await tx.subscriber.findUnique({ where: { operatorId_handle: { operatorId, handle } } });
    if (existing) {
      throw new DomainError(409, `${handle} already belongs to ${existing.name} (id ${existing.id}). Nothing was created.`);
    }
    const s = await tx.subscriber.create({
      data: {
        operatorId, handle, source,
        name: input.name.trim(),
        planName: input.planName.trim(),
        mealsPerDay: input.mealsPerDay,
        passToken: randomToken(),
      },
    });
    await addCycle(tx, s, input.cycleStart, input.cycleEnd, input.openingCredits, input.amountDueInr, "Opening credits", source);
    return { subscriber: await subscriberView(tx, s) };
  });
}

async function addCycle(tx: Tx, s: Subscriber, start: string, end: string, credits: number, dueInr: number, note: string, source: Source) {
  await checkCycle(tx, s.id, start, end);
  const cycle = await tx.billingCycle.create({
    data: { subscriberId: s.id, label: labelFor(start), startDate: start, endDate: end, amountDuePaise: toPaise(dueInr) },
  });
  if (credits > 0) {
    await tx.mealLedgerEntry.create({
      data: {
        operatorId: s.operatorId, subscriberId: s.id, cycleId: cycle.id,
        type: "CREDIT", deltaCredits: credits, note, source, occurredAt: parseInstant(start),
      },
    });
  }
}

export interface MealEvent {
  ref: string;
  mealType: MealType;
  deltaCredits: number;
  occurredAt: string;
  note: string;
}

export function logMeal(operatorId: string, input: MealEvent, source: Source, key?: string) {
  return once(operatorId, "log_meal_event", key, input, async (tx) => {
    if (input.deltaCredits >= 0) {
      throw new DomainError(400, "delta_credits must be negative: a meal eaten uses credits, so one meal is -1. To give credits back, use apply_rebate or an adjustment in the app.");
    }
    const s = await findSubscriber(tx, operatorId, input.ref);
    requireActive(s);
    const at = parseInstant(input.occurredAt);
    const day = dayOf(at);
    if (day > today()) throw new DomainError(400, `${day} is in the future. Log a meal once it has been served.`);
    const cycle = await cycleFor(tx, s.id, day);

    const sameMeal = await tx.mealLedgerEntry.findMany({
      where: { subscriberId: s.id, cycleId: cycle.id, type: "DEBIT", mealType: input.mealType, reversedBy: null },
      select: { occurredAt: true },
    });
    const warnings: string[] = [];
    if (sameMeal.some((e) => dayOf(e.occurredAt) === day)) {
      warnings.push(`${s.name} already had ${input.mealType.toLowerCase()} logged on ${day}. This one was added too. Void it in the app if it is a duplicate.`);
    }
    const entry = await tx.mealLedgerEntry.create({
      data: {
        operatorId, subscriberId: s.id, cycleId: cycle.id, type: "DEBIT", mealType: input.mealType,
        deltaCredits: input.deltaCredits, note: input.note.trim(), source, occurredAt: at,
      },
    });
    const view = await mutationView(tx, s, entry.id, warnings);
    if (view.subscriber.balance_credits < 0) warnings.push(`${s.name} is now below zero credits.`);
    return view;
  });
}

export function applyRebate(operatorId: string, input: { ref: string; days: number; reason: string }, source: Source, key?: string) {
  return once(operatorId, "apply_rebate", key, input, async (tx) => {
    const s = await findSubscriber(tx, operatorId, input.ref);
    requireActive(s);
    const cycle = await currentCycle(tx, s.id);
    const length = daysBetween(cycle.startDate, cycle.endDate);
    if (input.days > length) throw new DomainError(400, `The current cycle is only ${length} days long, so ${input.days} days can't be rebated.`);
    const entry = await tx.mealLedgerEntry.create({
      data: {
        operatorId, subscriberId: s.id, cycleId: cycle.id, type: "REBATE",
        deltaCredits: input.days * s.mealsPerDay,
        note: `${input.days} day${input.days === 1 ? "" : "s"} x ${s.mealsPerDay} meals: ${input.reason.trim()}`,
        source, occurredAt: new Date(),
      },
    });
    return mutationView(tx, s, entry.id);
  });
}

/* ---------- Web-only edits ---------- */

/** Either move the balance by delta, or say what it should be and let the server work out the delta. */
export function adjust(operatorId: string, id: string, input: { delta?: number; target?: number; reason: string }) {
  return prisma.$transaction(async (tx) => {
    const s = await findSubscriber(tx, operatorId, id);
    const delta = input.target !== undefined ? input.target - (await balanceOf(tx, s.id)) : input.delta!;
    if (delta === 0) throw new DomainError(400, "The balance is already at that value.");
    const cycle = await currentCycle(tx, s.id);
    const entry = await tx.mealLedgerEntry.create({
      data: {
        operatorId, subscriberId: s.id, cycleId: cycle.id, type: "ADJUSTMENT",
        deltaCredits: delta, note: input.reason.trim(), source: "WEB", occurredAt: new Date(),
      },
    });
    return mutationView(tx, s, entry.id);
  });
}

/** Voids an entry with a reversal row. With `replacement`, also writes the corrected entry. */
export async function voidEntry(operatorId: string, entryId: string, reason: string, replacement?: { deltaCredits: number }) {
  try {
    return await prisma.$transaction(async (tx) => {
      const original = await tx.mealLedgerEntry.findFirst({ where: { id: entryId, operatorId }, include: { subscriber: true, reversedBy: true } });
      if (!original) throw new DomainError(404, "Entry not found.");
      if (original.reversesEntryId) throw new DomainError(409, "A reversal can't be voided. Add an adjustment instead.");
      if (original.reversedBy) throw new DomainError(409, "This entry is already voided.");
      const base = {
        operatorId, subscriberId: original.subscriberId, cycleId: original.cycleId,
        mealType: original.mealType, source: "WEB", occurredAt: original.occurredAt,
      };
      const reversal = await tx.mealLedgerEntry.create({
        data: { ...base, type: "ADJUSTMENT", deltaCredits: -original.deltaCredits, note: `Void: ${reason.trim()}`, reversesEntryId: original.id },
      });
      if (!replacement) return mutationView(tx, original.subscriber, reversal.id);

      const n = replacement.deltaCredits;
      if (original.type !== "ADJUSTMENT" && Math.sign(n) !== Math.sign(original.deltaCredits)) {
        throw new DomainError(400, `A ${original.type.toLowerCase()} must stay ${original.deltaCredits < 0 ? "negative" : "positive"}.`);
      }
      const fixed = await tx.mealLedgerEntry.create({
        data: { ...base, type: original.type, deltaCredits: n, note: `Corrected: ${reason.trim()}` },
      });
      return mutationView(tx, original.subscriber, fixed.id);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError(409, "This entry is already voided.");
    throw e;
  }
}

export interface SubscriberPatch {
  name?: string;
  handle?: string;
  planName?: string;
  mealsPerDay?: number;
  status?: SubscriberStatus;
  notes?: string;
}

export async function updateSubscriber(operatorId: string, id: string, patch: SubscriberPatch) {
  const s = await findSubscriber(prisma, operatorId, id);
  try {
    await prisma.subscriber.update({
      where: { id: s.id },
      data: { ...patch, ...(patch.handle !== undefined ? { handle: normalizeHandle(patch.handle) } : {}) },
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DomainError(409, "Another subscriber already uses that phone or handle.");
    throw e;
  }
  return subscriberDetail(operatorId, s.id);
}

export interface CyclePatch {
  startDate?: string;
  endDate?: string;
  amountDueInr?: number;
  amountPaidInr?: number;
}

export async function updateCycle(operatorId: string, subscriberId: string, cycleId: string, patch: CyclePatch) {
  await prisma.$transaction(async (tx) => {
    const cycle = await tx.billingCycle.findFirst({ where: { id: cycleId, subscriberId, subscriber: { operatorId } } });
    if (!cycle) throw new DomainError(404, "Cycle not found.");
    const start = patch.startDate ?? cycle.startDate;
    const end = patch.endDate ?? cycle.endDate;
    await checkCycle(tx, subscriberId, start, end, cycleId);
    await tx.billingCycle.update({
      where: { id: cycleId },
      data: {
        startDate: start, endDate: end, label: labelFor(start),
        ...(patch.amountDueInr !== undefined ? { amountDuePaise: toPaise(patch.amountDueInr) } : {}),
        ...(patch.amountPaidInr !== undefined ? { amountPaidPaise: toPaise(patch.amountPaidInr) } : {}),
      },
    });
  });
  return subscriberDetail(operatorId, subscriberId);
}

/** Renewal. Unused credits carry over because the balance spans all cycles. */
export async function startCycle(operatorId: string, subscriberId: string, input: { startDate: string; endDate: string; credits: number; amountDueInr: number }) {
  await prisma.$transaction(async (tx) => {
    const s = await findSubscriber(tx, operatorId, subscriberId);
    await addCycle(tx, s, input.startDate, input.endDate, input.credits, input.amountDueInr, "Cycle renewal", "WEB");
  });
  return subscriberDetail(operatorId, subscriberId);
}

export async function rotatePass(operatorId: string, id: string) {
  const s = await findSubscriber(prisma, operatorId, id);
  await prisma.subscriber.update({ where: { id: s.id }, data: { passToken: randomToken() } });
  return subscriberDetail(operatorId, s.id);
}

/* ---------- Reads ---------- */

const recentEntries = (tx: Tx, subscriberId: string, take: number) =>
  tx.mealLedgerEntry.findMany({
    where: { subscriberId },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take,
    include: { reversedBy: { select: { id: true } } },
  });

export async function getLedger(operatorId: string, ref: string, take = 50) {
  const s = await findSubscriber(prisma, operatorId, ref);
  const [subscriber, entries, total] = await Promise.all([
    subscriberView(prisma, s),
    recentEntries(prisma, s.id, take),
    prisma.mealLedgerEntry.count({ where: { subscriberId: s.id } }),
  ]);
  return { subscriber, entries: entries.map(entryView), total_entries: total, truncated: total > entries.length };
}

export async function subscriberDetail(operatorId: string, id: string) {
  const s = await findSubscriber(prisma, operatorId, id);
  const [ledger, cycles] = await Promise.all([
    getLedger(operatorId, s.id, 500),
    prisma.billingCycle.findMany({ where: { subscriberId: s.id }, orderBy: { startDate: "desc" } }),
  ]);
  return { ...ledger, notes: s.notes, cycles: cycles.map(cycleView) };
}

export async function listSubscribers(operatorId: string, search = "") {
  const q = search.trim();
  const rows = await prisma.subscriber.findMany({
    where: { operatorId, ...(q ? { OR: [{ name: { contains: q } }, { handle: { contains: q.toLowerCase() } }, { planName: { contains: q } }] } : {}) },
    orderBy: { name: "asc" },
  });
  return Promise.all(rows.map((s) => subscriberView(prisma, s)));
}

/** A reversal counts against the type it reverses, so a voided meal leaves meals_used. */
export async function cycleSummary(operatorId: string, label: string) {
  const wanted = parseLabel(label);
  const rows = await prisma.$queryRaw<Record<string, string | number | bigint>[]>`
    SELECT s."id", s."name", s."handle", s."status", c."startDate", c."endDate", c."amountDuePaise", c."amountPaidPaise",
      COALESCE(SUM(CASE WHEN COALESCE(o."type", e."type") = 'CREDIT' THEN e."deltaCredits" END), 0) AS credits,
      COALESCE(-SUM(CASE WHEN COALESCE(o."type", e."type") = 'DEBIT' THEN e."deltaCredits" END), 0) AS used,
      COALESCE(SUM(CASE WHEN COALESCE(o."type", e."type") = 'REBATE' THEN e."deltaCredits" END), 0) AS rebates,
      COALESCE(SUM(CASE WHEN COALESCE(o."type", e."type") = 'ADJUSTMENT' THEN e."deltaCredits" END), 0) AS adjustments,
      (SELECT COALESCE(SUM(b."deltaCredits"), 0) FROM "MealLedgerEntry" b WHERE b."subscriberId" = s."id") AS balance
    FROM "BillingCycle" c
    JOIN "Subscriber" s ON s."id" = c."subscriberId"
    LEFT JOIN "MealLedgerEntry" e ON e."cycleId" = c."id"
    LEFT JOIN "MealLedgerEntry" o ON o."id" = e."reversesEntryId"
    WHERE s."operatorId" = ${operatorId} AND c."label" = ${wanted}
    GROUP BY c."id" ORDER BY s."name"`;
  const subscribers = rows.map((r) => ({
    subscriber_id: String(r.id),
    name: String(r.name),
    handle: String(r.handle),
    status: String(r.status),
    start_date: String(r.startDate),
    end_date: String(r.endDate),
    credits_added: Number(r.credits),
    meals_used: Number(r.used),
    rebate_credits: Number(r.rebates),
    adjustment_credits: Number(r.adjustments),
    balance_credits: Number(r.balance),
    amount_due_inr: toInr(Number(r.amountDuePaise)),
    amount_paid_inr: toInr(Number(r.amountPaidPaise)),
  }));
  const paise = (k: string) => rows.reduce((t, r) => t + Number(r[k]), 0);
  const labels = await prisma.billingCycle.findMany({
    where: { subscriber: { operatorId } }, distinct: ["label"], select: { label: true }, orderBy: { label: "desc" },
  });
  return {
    cycle_label: wanted,
    subscribers,
    totals: {
      subscribers: subscribers.length,
      meals_used: subscribers.reduce((t, r) => t + r.meals_used, 0),
      rebate_credits: subscribers.reduce((t, r) => t + r.rebate_credits, 0),
      amount_due_inr: toInr(paise("amountDuePaise")),
      amount_paid_inr: toInr(paise("amountPaidPaise")),
    },
    available_labels: labels.map((l) => l.label),
  };
}

/** Public. Leaves out phone, internal notes and free-text entry notes. */
export async function publicPass(token: string) {
  const s = await prisma.subscriber.findUnique({ where: { passToken: token }, include: { operator: true } });
  if (!s) throw new DomainError(404, "This pass link is not valid. Ask your mess for a new one.");
  const [view, entries] = await Promise.all([subscriberView(prisma, s), recentEntries(prisma, s.id, 500)]);
  return {
    operator_name: s.operator.name,
    name: s.name,
    plan_name: s.planName,
    status: s.status,
    balance_credits: view.balance_credits,
    low_balance: view.low_balance,
    cycle: view.cycle,
    amount_pending_inr: Math.max(0, toPaise(view.cycle.amount_due_inr) - toPaise(view.cycle.amount_paid_inr)) / 100,
    activity: entries
      .filter((e) => !e.reversesEntryId && !e.reversedBy)
      .map((e) => ({ type: e.type, meal_type: e.mealType, delta_credits: e.deltaCredits, date: dayOf(e.occurredAt) })),
    updated_at: new Date().toISOString(),
  };
}

