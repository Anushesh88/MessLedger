CREATE TABLE "MessOperator" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "isDemo" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "MessOperator_email_key" ON "MessOperator"("email");

CREATE TABLE "Session" (
  "tokenHash" TEXT NOT NULL PRIMARY KEY,
  "operatorId" TEXT NOT NULL,
  "expiresAt" DATETIME NOT NULL,
  CONSTRAINT "Session_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "MessOperator" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "McpToken" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "operatorId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "lastUsedAt" DATETIME,
  "revokedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "McpToken_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "MessOperator" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "McpToken_tokenHash_key" ON "McpToken"("tokenHash");

CREATE TABLE "Subscriber" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "operatorId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "handle" TEXT NOT NULL,
  "planName" TEXT NOT NULL,
  "mealsPerDay" INTEGER NOT NULL DEFAULT 2 CHECK ("mealsPerDay" BETWEEN 1 AND 3),
  "status" TEXT NOT NULL DEFAULT 'ACTIVE' CHECK ("status" IN ('ACTIVE','PAUSED','ENDED')),
  "notes" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL CHECK ("source" IN ('MCP','WEB','SYSTEM')),
  "passToken" TEXT NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "Subscriber_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "MessOperator" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Subscriber_passToken_key" ON "Subscriber"("passToken");
CREATE UNIQUE INDEX "Subscriber_operatorId_handle_key" ON "Subscriber"("operatorId", "handle");

CREATE TABLE "BillingCycle" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriberId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "startDate" TEXT NOT NULL,
  "endDate" TEXT NOT NULL CHECK ("endDate" >= "startDate"),
  "amountDuePaise" INTEGER NOT NULL DEFAULT 0 CHECK ("amountDuePaise" >= 0),
  "amountPaidPaise" INTEGER NOT NULL DEFAULT 0 CHECK ("amountPaidPaise" >= 0),
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BillingCycle_subscriberId_fkey" FOREIGN KEY ("subscriberId") REFERENCES "Subscriber" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BillingCycle_subscriberId_startDate_key" ON "BillingCycle"("subscriberId", "startDate");
CREATE INDEX "BillingCycle_label_idx" ON "BillingCycle"("label");

CREATE TABLE "MealLedgerEntry" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "operatorId" TEXT NOT NULL,
  "subscriberId" TEXT NOT NULL,
  "cycleId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "mealType" TEXT CHECK ("mealType" IN ('BREAKFAST','LUNCH','DINNER')),
  "deltaCredits" INTEGER NOT NULL,
  "note" TEXT NOT NULL DEFAULT '',
  "source" TEXT NOT NULL CHECK ("source" IN ('MCP','WEB','SYSTEM')),
  "occurredAt" DATETIME NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reversesEntryId" TEXT,
  -- The sign is part of the type, so a debit can never add credits.
  CHECK (
    ("type" = 'CREDIT' AND "deltaCredits" > 0) OR
    ("type" = 'REBATE' AND "deltaCredits" > 0) OR
    ("type" = 'DEBIT' AND "deltaCredits" < 0) OR
    ("type" = 'ADJUSTMENT' AND "deltaCredits" <> 0)
  ),
  CONSTRAINT "MealLedgerEntry_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "MessOperator" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MealLedgerEntry_subscriberId_fkey" FOREIGN KEY ("subscriberId") REFERENCES "Subscriber" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MealLedgerEntry_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "BillingCycle" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MealLedgerEntry_reversesEntryId_fkey" FOREIGN KEY ("reversesEntryId") REFERENCES "MealLedgerEntry" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MealLedgerEntry_reversesEntryId_key" ON "MealLedgerEntry"("reversesEntryId");
CREATE INDEX "MealLedgerEntry_subscriberId_occurredAt_idx" ON "MealLedgerEntry"("subscriberId", "occurredAt");
CREATE INDEX "MealLedgerEntry_cycleId_idx" ON "MealLedgerEntry"("cycleId");

CREATE TRIGGER "MealLedgerEntry_no_update" BEFORE UPDATE ON "MealLedgerEntry"
BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable: add a reversal instead'); END;
CREATE TRIGGER "MealLedgerEntry_no_delete" BEFORE DELETE ON "MealLedgerEntry"
BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable: add a reversal instead'); END;

CREATE TABLE "IdempotencyRecord" (
  "operatorId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "tool" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "response" TEXT NOT NULL DEFAULT '',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("operatorId", "key"),
  CONSTRAINT "IdempotencyRecord_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "MessOperator" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
