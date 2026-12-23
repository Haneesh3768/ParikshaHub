# ParikshaHub — Distributed Examination Management Platform

ParikshaHub is a fault-tolerant distributed examination management platform designed for a government recruitment board conducting examinations for **900,000 candidates**, **450 centres**, **30 districts**, **3 shifts**, **150 questions per shift**, and **40 recruiting departments**.

> **Status:** All 18 distributed-system reliability scenarios are implemented across 8 isolated PostgreSQL schemas (`application`, `payment`, `examination`, `admit_card`, `scanning`, `scoring`, `result`, `notification`). k6 load-test script is ready in `tests/load/result-lookups.k6.js`.

## Quick Start (Fresh Clone)

### Prerequisites

- Node.js `>= 22`
- pnpm `>= 10` (`12.26.0` verified)
- Docker Desktop / Docker Engine with Docker Compose v2

### 1. Configure Environment & Install Dependencies

```powershell
Copy-Item .env.example .env
pnpm install
```

### 2. Start Core Infrastructure & Deploy Database Migrations

```powershell
docker compose up -d
pnpm db:generate
pnpm db:migrate
```

Wait for PostgreSQL (`localhost:5433` -> container `5432` to avoid host port conflicts), Redis (`6379`), RabbitMQ (`5672` / `15672`), MinIO (`cgr.dev/chainguard/minio:latest` on `9000` / `9001`), Prometheus (`9090`), and Grafana (`3001`) to become healthy (`docker compose ps`).

### 3. Build & Start Frontend + Backend

```powershell
pnpm build
pnpm dev
```

You can also start them independently:

```powershell
pnpm dev:backend
pnpm dev:frontend
```

- **Web Console (`frontend/`):** http://localhost:5173
- **API Gateway:** http://localhost:4000 (`/healthz`, `/readyz`, `/metrics`, `/.well-known/jwks.json`)
- **Candidate & Exam Service:** http://localhost:4001 (`/healthz`, `/readyz`, `/metrics`)
- **Payment Service:** http://localhost:4002 (`/healthz`, `/readyz`, `/metrics`)
- **Evaluation Service:** http://localhost:4003 (`/healthz`, `/readyz`, `/metrics`)
- **Result Service:** http://localhost:4004 (`/healthz`, `/readyz`, `/metrics`)
- **Notification Service:** http://localhost:4005 (`/healthz`, `/readyz`)
- **Payment Gateway Simulator:** http://localhost:4101 (`/healthz`, `/admin/failures`, `/admin/orders`)
- **Scanning Hub Simulator:** http://localhost:4102 (`/healthz`, `/admin/failures`, `/admin/sample-payloads`)
- **Notification Simulator:** http://localhost:4103 (`/healthz`, `/admin/failures`)
- **RabbitMQ Management:** http://localhost:15672 (`pariksha` / see `.env`)
- **MinIO Console:** http://localhost:9001 (`pariksha_minio` / see `.env`)
- **Prometheus:** http://localhost:9090
- **Grafana:** http://localhost:3001 (`admin` / see `.env`)

### 4. Run Tests

```powershell
pnpm test:unit
pnpm test:integration
pnpm test:scenarios
```

## Production Monorepo Layout

```text
pariksha-hub/
├── frontend/                   # React + Vite + TypeScript + Ant Design Web Portal
│   └── src/
│       ├── app/                # Root shell & navigation
│       ├── features/           # candidate, examination, admit-card, scanning, scoring, results, notifications, operations
│       └── types/              # Shared frontend TypeScript models
├── backend/                    # Distributed Backend Platform
│   ├── services/               # api-gateway, candidate-exam-service, payment-service, evaluation-service, result-service, notification-service
│   ├── workers/                # allocation-worker, admit-card-worker, scanning-worker, scoring-worker
│   ├── simulators/             # payment-gateway, scanning-hub, notification-sim
│   └── packages/               # contracts, database, event-utils, observability, shared-config
├── infrastructure/             # Postgres 8-schema init SQL, Prometheus & Grafana provisioning
├── scripts/                    # Monorepo Prisma environment runner
├── tests/                      # unit/, integration/, scenarios/ (1-18), load/ (k6)
└── docs/                       # Architecture, DB design, OpenAPI, events, operations, ADRs, guides/, verification/
```

See [exploration-guide.md](file:///d:/Projects/Pariksha-Hub/docs/exploration-guide.md) for a step-by-step tour of every dashboard and scenario.
