# MessLedger

A live meal-credit ledger for hostel messes, PGs and tiffin services. The operator talks to their own Claude or ChatGPT, it calls MessLedger over MCP, and MessLedger keeps the balance, the billing cycle and a live pass link for each subscriber. There is no AI inside the app.

Status: backend, MCP server, starter operator dashboard and subscriber pass page are included. Deployment and a live end-to-end demo setup come next.

## Run it

Needs Node 22 or newer.

```bash
cd backend
npm ci
npm run build
npm start          # http://localhost:8080, creates demo data on first boot
npm test
npm run check:no-ai
```

`npm run seed` prints the login and the MCP link. `npm run seed -- --reset` deletes the whole database first.
Open `http://localhost:8080` for the operator dashboard. Select **Explore with demo data** to sign in, then open a subscriber and choose **Log 1 meal**. The returned pass link opens the subscriber's read-only pass page.

| Demo | Value |
|---|---|
| Login | `demo@messledger.app` / `mess-demo-2026` |
| MCP token | `mlk_demo_sahyadri_7f3a91c25e` |

## Connect Claude

Claude reaches a connector from Anthropic's cloud, so `localhost` won't work there. Use the deployed address.

**claude.ai and Claude Desktop**
1. Open Plugins (Customize > Connectors in some accounts) and choose Add > Add custom connector.
2. Paste `https://messledger-demo.onrender.com/mcp/mlk_demo_sahyadri_7f3a91c25e` and leave the OAuth fields empty.
3. In a new chat, ask: "Log lunch today for 90000 00001 in MessLedger."

The token sits in the link because the header field in that form is still a limited beta. Treat the link like a password. The server keeps it out of its own logs, and it can be revoked. OAuth is the right replacement before real customers.

**Claude Code, or any client that can send headers**
```bash
claude mcp add --transport http messledger https://YOUR-HOST/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

**stdio, for local development against the local database**
```json
{ "mcpServers": { "messledger": {
  "command": "node",
  "args": ["/full/path/messledger/backend/dist/mcp/stdio.js"],
  "env": {
    "MESSLEDGER_MCP_TOKEN": "mlk_demo_sahyadri_7f3a91c25e",
    "DATABASE_URL": "file:/full/path/messledger/backend/data/messledger.db"
  }
} } }
```

## MCP tools

| Tool | What it does |
|---|---|
| `create_subscriber` | Adds a person, plan, cycle and opening credits. Returns the pass link. Optional extras: `meals_per_day`, `amount_due_inr`, `idempotency_key` |
| `log_meal_event` | Uses credits. One meal is `-1`; positive values are refused |
| `apply_rebate` | Returns `days_count` x the plan's meals per day |
| `get_subscriber_ledger` | Balance, cycle and the latest 50 entries |
| `list_cycle_summary` | Month-end totals for cycles that start in that month |

Every result has a plain sentence, the same data as JSON text, and `structuredContent`.

## Repo

```
messledger/
  README.md
  scripts/check-no-ai.mjs      fails on any AI SDK, AI host or *_API_KEY name
  .github/workflows/ci.yml
  backend/
    prisma/schema.prisma       data model
    prisma/migrations/         SQL, applied on boot, includes the immutability triggers
    src/index.ts               entry point
    src/domain/ledger.ts       every business rule
    src/domain/operators.ts    accounts, sessions, MCP tokens
    src/mcp/                   five tools, HTTP and stdio
    src/http/                  REST API for the web UI and public pass
    src/seed-data.ts           demo operator and four subscribers
    tests/app.test.ts
```

## Data model

| Table | Holds | Notes |
|---|---|---|
| `MessOperator` | the business (tenant) | scrypt password hash |
| `Session`, `McpToken` | logins and MCP connections | only SHA-256 hashes stored |
| `Subscriber` | person, plan, status, notes, pass token | phone or handle unique per operator |
| `BillingCycle` | dates, amount due and paid | money in paise; dates can't overlap |
| `MealLedgerEntry` | `CREDIT`, `DEBIT`, `REBATE`, `ADJUSTMENT` | append only |
| `IdempotencyRecord` | key, request hash, stored reply | key unique per operator |

Rules worth knowing:

- **Balance is never stored.** It is a SQL `SUM` over the ledger each time.
- **Entries can't be edited or deleted.** Database triggers refuse it. Void adds a reversal; Correct adds a reversal and a new entry.
- **Retries are safe.** The key and the entry commit together. The same key returns the first answer, and the same key with different details is refused.
- **Unused credits carry over** when a cycle is renewed.
- **Rebates add credits.** That fits a mess that charges for every plan day. If you only log meals actually eaten, a skipped meal already costs nothing, so a rebate on top gives those days back twice.

## REST API

Public: `GET /health`, `GET /api/demo`, `POST /api/auth/{demo,login,register,logout}`, `GET /api/pass/:token`, `GET /api/pass/:token/export.csv`

With a session cookie:

| Route | Use |
|---|---|
| `GET /api/me` | current operator |
| `GET, POST /api/subscribers` | list (`?search=`) and create |
| `GET, PATCH /api/subscribers/:id` | detail with entries and cycles; edit |
| `POST /api/subscribers/:id/meals` | log one meal from the authenticated dashboard |
| `POST /api/subscribers/:id/adjustments` | `{delta_credits, reason}` or `{target_balance, reason}` |
| `POST /api/subscribers/:id/cycles` | renew |
| `PATCH /api/subscribers/:id/cycles/:cycleId` | dates, amount due, amount paid |
| `POST /api/subscribers/:id/pass/rotate` | replace the pass link |
| `POST /api/entries/:id/void`, `/correct` | fix mistakes |
| `GET /api/cycles/:label` | month summary |
| `GET /api/mcp`, `POST /api/mcp/tokens`, `DELETE /api/mcp/tokens/:id` | MCP setup |

## Environment

See `backend/.env.example`. The app reads real environment variables and does not load `.env` by itself.

| Variable | Default | In production |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | set by the host |
| `DATABASE_URL` | `file:./data/messledger.db` | a path on a persistent volume |
| `PUBLIC_BASE_URL` | `http://localhost:8080` | the https address |
| `SEED_DEMO` | `true` | `false` once real operators join |
| `DEMO_EMAIL`, `DEMO_PASSWORD`, `DEMO_MCP_TOKEN` | see above | optional |
| `TRUST_PROXY_HOPS` | `1` | number of proxies in front |
| `MESSLEDGER_MCP_TOKEN` | none | stdio only |

## Render demo deployment

Live dashboard: <https://messledger-demo.onrender.com>. Choose **Explore with demo data** to open the shared sample account.

The root `render.yaml` describes a Node web service with a 1 GB persistent disk for SQLite. It uses Render's assigned public URL for pass and MCP links. The service and disk require a paid Render plan; review the current price in Render before creating the service. This is a shared demo with fictional seed data, not a production setup for real subscriber information.

## Zero-AI checklist

- [x] No AI SDK in `package.json` or anywhere in the locked dependency tree
- [x] No import of an AI SDK in the source
- [x] No AI inference host in the source
- [x] No `*_API_KEY` name in any file
- [x] No embeddings, prompts or model calls: every rule is SQL or TypeScript in `src/domain`
- [x] `@modelcontextprotocol/*` is only the protocol library and makes no model calls
- [x] CI runs the check, and a test proves it catches planted violations

## Known limits

- One server process with SQLite. Move to Postgres before running several copies.
- Anyone with the demo login can edit the demo data.
- `npm audit` flags the Prisma command-line tool's own dependencies. It is used at build time, not to serve requests.
