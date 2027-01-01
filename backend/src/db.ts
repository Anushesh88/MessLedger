import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import Database from "better-sqlite3";
import { config } from "./config.js";
import { type Prisma, PrismaClient } from "./generated/prisma/client.js";

export const dbFile = resolve(config.databaseUrl.replace(/^file:/, ""));
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../prisma/migrations");

/** Applies any migration folder that has not run yet. Safe to call on every boot. */
export function migrate(): string[] {
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new Database(dbFile);
  try {
    db.pragma("journal_mode = WAL");
    db.exec('CREATE TABLE IF NOT EXISTS "_applied_migration" (name TEXT PRIMARY KEY, at TEXT NOT NULL)');
    const done = new Set(db.prepare('SELECT name FROM "_applied_migration"').pluck().all() as string[]);
    const pending = readdirSync(migrationsDir)
      .filter((n) => statSync(join(migrationsDir, n)).isDirectory() && !done.has(n))
      .sort();
    for (const name of pending) {
      const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
      db.transaction(() => {
        db.exec(sql);
        db.prepare('INSERT INTO "_applied_migration" VALUES (?, ?)').run(name, new Date().toISOString());
      })();
    }
    return pending;
  } finally {
    db.close();
  }
}

export const prisma = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }),
  transactionOptions: { maxWait: 10_000, timeout: 10_000 },
});

export type Tx = Prisma.TransactionClient;
