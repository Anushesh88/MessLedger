import { config } from "./config.js";
import { prisma } from "./db.js";
import { addDays, today } from "./domain/dates.js";
import { adjust, applyRebate, createSubscriber, logMeal, type MealType, updateCycle, updateSubscriber } from "./domain/ledger.js";
import { hashPassword, sha256 } from "./domain/secrets.js";

interface Person {
  name: string; phone: string; plan: string; credits: number; perDay: number; due: number; paid: number;
  startedDaysAgo: number; length: number; meals: MealType[]; skipEvery: number; notes: string; rebate?: [number, string];
}

// Dates are relative to the day of seeding, so the demo always has running cycles.
const PEOPLE: Person[] = [
  { name: "Aarav Kulkarni", phone: "90000 00001", plan: "Monthly 2-meal veg", credits: 60, perDay: 2, due: 3200, paid: 3200, startedDaysAgo: 12, length: 30, meals: ["LUNCH", "DINNER"], skipEvery: 6, notes: "Hostel block B. No onion on Thursdays.", rebate: [2, "Home for the weekend"] },
  { name: "Sneha Patil", phone: "90000 00002", plan: "Monthly 3-meal", credits: 90, perDay: 3, due: 4500, paid: 2000, startedDaysAgo: 9, length: 30, meals: ["BREAKFAST", "LUNCH", "DINNER"], skipEvery: 5, notes: "Second instalment promised by the 20th." },
  { name: "Rohan Deshmukh", phone: "90000 00003", plan: "Dinner only", credits: 24, perDay: 1, due: 1500, paid: 1500, startedDaysAgo: 21, length: 30, meals: ["DINNER"], skipEvery: 0, notes: "Tiffin drop at the Shivajinagar PG." },
  { name: "Meera Joshi", phone: "90000 00004", plan: "Monthly 2-meal veg", credits: 60, perDay: 2, due: 3200, paid: 0, startedDaysAgo: 34, length: 30, meals: ["LUNCH", "DINNER"], skipEvery: 4, notes: "Cycle over. Ask about renewal." },
];
const HOUR: Record<MealType, string> = { BREAKFAST: "08:30", LUNCH: "13:10", DINNER: "20:20" };

/** Creates the demo operator, its token and four subscribers. Does nothing when a demo operator exists. */
export async function seedDemo(): Promise<boolean> {
  if (await prisma.messOperator.findFirst({ where: { isDemo: true } })) return false;
  const operator = await prisma.messOperator.create({
    data: { name: "Sahyadri Mess, Pune", email: config.demoEmail.toLowerCase(), passwordHash: await hashPassword(config.demoPassword), isDemo: true },
  });
  await prisma.mcpToken.create({ data: { operatorId: operator.id, label: "Shared demo token", tokenHash: sha256(config.demoMcpToken) } });

  const now = today();
  for (const p of PEOPLE) {
    const start = addDays(now, -p.startedDaysAgo);
    const { subscriber } = await createSubscriber(operator.id, {
      name: p.name, handle: p.phone, planName: p.plan, openingCredits: p.credits, mealsPerDay: p.perDay,
      cycleStart: start, cycleEnd: addDays(start, p.length - 1), amountDueInr: p.due,
    }, "SYSTEM");
    let n = 0;
    for (let i = 0; i < Math.min(p.startedDaysAgo, p.length); i++) {
      for (const meal of p.meals) {
        n++;
        if (p.skipEvery && n % p.skipEvery === 0) continue;
        await logMeal(operator.id, { ref: subscriber.id, mealType: meal, deltaCredits: -1, occurredAt: `${addDays(start, i)}T${HOUR[meal]}:00+05:30`, note: "Register" }, "SYSTEM");
      }
    }
    if (p.rebate) await applyRebate(operator.id, { ref: subscriber.id, days: p.rebate[0], reason: p.rebate[1] }, "SYSTEM");
    await updateCycle(operator.id, subscriber.id, subscriber.cycle.id, { amountPaidInr: p.paid });
    await updateSubscriber(operator.id, subscriber.id, { notes: p.notes });
    if (p.name.startsWith("Sneha")) await adjust(operator.id, subscriber.id, { delta: -2, reason: "Two guest plates on Sunday" });
  }
  return true;
}
