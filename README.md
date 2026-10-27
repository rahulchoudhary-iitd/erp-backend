# Spine Infratech API

Spine Infratech: a multi-tenant, **module-driven** ERP backend. NestJS · MongoDB (Mongoose) · optional Redis · REST only (no sockets, no RPC).

A platform **super admin** creates enterprises and chooses which feature modules each one gets. Inside an enterprise, admins
build roles out of the permissions of the enabled modules. The web app asks `/me/bootstrap` what it may show, so
nothing about menus, roles or features is hard-coded in either codebase.

## Modules

| Key | What it gives an enterprise |
|---|---|
| `core` (always) | people, roles & permissions, departments, notifications, audit log, settings |
| `attendance` | shifts & policies, **eSSL/ZKTeco biometric devices (ADMS push)**, mobile check-in with geofence, regularisation, manual deductions, monthly reports (XLSX/CSV), holidays |
| `leave` | configurable leave types, balances, carry-forward, half days, approvals |
| `projects` | projects, deliverables with dependency graph, custom workflows, templates, discussion threads, checklist tracker |
| `tasks` | Jira-style tasks: assignee, reporter, watchers, estimate vs logged time, configurable statuses and types, subtasks, list / board / workload, optional link to a project and deliverable |
| `timetracking` | start / hold / resume / complete timers, on a task (its deliverable gets the time and labour cost) |
| `inventory` | items, **multiple stock locations** (stores, sites, shop floors), material requests, issue / transfer / local purchase / consumption, returns, adjustments & wastage, BOMs, weighted-average costing ledger |
| `procurement` | vendors, purchase requests, competitive quotes, allocation, purchase orders with approval threshold, goods receipt |
| `labour` | login-less workers (hourly / daily / monthly / piece-rate), labour logs, cost by production stage |
| `billing` | GST invoices (CGST/SGST/IGST, per-line rates), payments, receivables ageing |
| `costing` | deliverable / project cost roll-ups, pending receipts, wastage, purchases, stock valuation |
| `content` | monthly content calendar with a configurable approval pipeline, SLA alerts, asset uploads |

Adding a module = one entry in `src/platform/modules.catalog.ts` (permissions + menu) and a Nest module.

## Run

```bash
cp .env.example .env
docker compose up --build        # Mongo (replica set) + Redis + API on :4000
# or locally:  npm i && npm run start:dev   (needs a MongoDB, ideally a replica set)

# first platform admin (either call the endpoint or use the script)
curl -X POST localhost:4000/api/v1/setup/superadmin -H 'content-type: application/json' \
  -d '{"name":"Root","email":"root@example.com","password":"change-me-please"}'
npm run seed:demo                # optional: a fully populated demo enterprise
npm test                         # unit + end-to-end (spins up an in-memory replica set)
```

Swagger UI: `http://localhost:4000/docs` (disabled when `NODE_ENV=production`).

## Architecture notes

* **Tenancy** – one database, every tenant document carries `enterpriseId` and every query is scoped by it. Controllers receive the
  enterprise only from the verified JWT (`@Eid()`), never from the URL/body. Tests assert cross-tenant isolation.
* **AuthN/Z** – short-lived JWT access tokens + rotating refresh tokens with reuse detection. One global guard checks
  token → tenant context → module switch → permission, so a route is closed unless explicitly `@Public()`.
  Effective permissions = role permissions ∩ permissions of enabled modules (cached ~60 s, invalidated on change).
* **Attendance** – raw punches are an append-only log (device / mobile / manual / import). Daily status is *derived* by a pure
  engine (`hr/attendance/engine.ts`) from punches + shift rules + leave + holidays + regularisations + deductions, so changing a
  rule re-grades history without data migrations. Shifts carry weekly-off rules ("2nd & 4th Saturday"), tolerances, grace budget and
  deduction slabs as data.
* **Inventory** – a single costing engine (`inventory/stock.engine.ts`) is the only code that changes stock; balances use
  compare-and-set versions and an append-only ledger, inside Mongo transactions when available.
* **No sockets** – live-ish screens poll cheap endpoints (`/notifications/unread-count`, `?after=` on comment threads).
  Redis is optional: without `REDIS_URL` an in-process cache/limiter is used (fine for one instance).
* **Files** – `POST /files` (multipart) → local disk or S3-compatible storage; keys are tenant-prefixed and re-checked on download.

## eSSL / ZKTeco biometric devices (ADMS push)

1. In the app: *Attendance setup → Devices → Register device*, enter the device **serial number** (Menu → System Info).
2. On the device: *Menu → Comm. → Cloud Server Setting* → **Server address** = your API host, **port** = API port
   (HTTP, no TLS on most firmware). Endpoint used: `/iclock/cdata`, `/iclock/getrequest` (also the legacy `.aspx` forms).
3. Map people: set a user's *Biometric ID* to their PIN on the device. Punches from unknown PINs are kept and listed under
   *Unmapped PINs* (with the name the device reports) – mapping one back-fills its earlier punches.
4. A device whose serial is not registered receives an error so it **keeps its log and retries** – nothing is lost
   while you register it. It shows up under *Devices → Waiting to be claimed*.

Fallbacks: manual punches, CSV/Excel import, mobile/browser check-in (optionally geofenced).

## Deploy

Any container host. Provide `MONGO_URI` (replica set), strong `JWT_*` secrets, `CORS_ORIGINS`, `APP_URL`, SMTP and (optionally)
`REDIS_URL` / S3 settings. `GET /health` is the health check.

### AWS Lambda

`template.yaml` deploys the API as one Lambda (`src/lambda.ts`) behind a public Function URL, with an S3 bucket for files and an
hourly EventBridge schedule for the content SLA checks. No Redis: the in-memory cache is per Lambda instance, so a role change can
take up to ~60 s to reach every warm instance.

```bash
aws login    # or any credentials for the target account
MONGO_URI='mongodb+srv://...' JWT_ACCESS_SECRET=$(openssl rand -hex 32) JWT_REFRESH_SECRET=$(openssl rand -hex 32) \
  SETUP_TOKEN=$(openssl rand -hex 16) npm run deploy:lambda     # first deploy; prints the API URL
npm run deploy:lambda                                         # later deploys keep the stored parameters
```

Then build the frontend with `VITE_API_URL=<API URL>`. Limits on Lambda: uploads of about 4.5 MB per request (the Function URL payload cap),
requests time out after 30 s, and the Function URL is HTTPS only, so eSSL devices that push plain HTTP need an ALB in front.
MongoDB Atlas must allow connections from Lambda (no fixed egress IP without a VPC + NAT, so usually `0.0.0.0/0` with a strong password).
