# Shipyard 🚢

> A self-hosted mini deployment platform — a simplified Heroku/Vercel built from first principles as a portfolio project for full-stack, cloud, and DevOps engineering roles.

[![Phase](https://img.shields.io/badge/Phase-4%20%E2%80%94%20Blue--Green%20Deployment-blue)](./docs/DECISIONS.md)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.4-blue?logo=typescript)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-green?logo=node.js)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-MIT-lightgrey)](./LICENSE)

---

## Table of Contents

1. [What Shipyard Does](#what-shipyard-does)
2. [Architecture](#architecture)
3. [Repository Structure](#repository-structure)
4. [Deployment State Machine](#deployment-state-machine)
5. [Security Boundary](#security-boundary)
6. [Local Development Setup](#local-development-setup)
7. [Infrastructure Services](#infrastructure-services)
8. [Blue-Green Deployment & Traefik Routing](#blue-green-deployment--traefik-routing)
9. [Design Decisions and Trade-offs](#design-decisions-and-trade-offs)
10. [Implementation Phases](#implementation-phases)
11. [AWS Cloud Infrastructure (Phase 7 — Terraform)](#aws-cloud-infrastructure-phase-7--terraform)
12. [Production Docker Images (Phase 8A)](#production-docker-images-phase-8a)
13. [Known Limitations](#known-limitations)

---

## What Shipyard Does

A user logs in with GitHub, registers one of their own repositories (which contains a `Dockerfile`), and every push to `main` automatically:

1. **Builds** a Docker image in a sandboxed, resource-limited environment.
2. **Streams** live build and deploy logs to the dashboard via Server-Sent Events.
3. **Deploys** the new container alongside the old one (blue-green) and waits for health checks.
4. **Switches** traffic atomically via Traefik dynamic configuration.
5. **Rolls back** automatically if health checks fail; the old version never drops a request.

### Out of Scope
Multi-region, billing, framework auto-detection, custom domains, multi-host clusters, and support for repositories without a `Dockerfile`.

---

## Architecture

```mermaid
flowchart TD
    subgraph Developer
        Push[git push to main]
    end

    subgraph GitHub
        Webhook[GitHub Webhook\nHMAC-SHA256 signed]
    end

    subgraph Shipyard_Dashboard["Dashboard (Next.js / App Router)"]
        UI[Project Dashboard\nDeployment History\nLive Log Terminal\nRollback Controls]
    end

    subgraph Shipyard_API["Control Plane (Express API)"]
        WebhookRoute[POST /webhooks/github\nHMAC Verification]
        CRUD[Projects & Deployments\nCRUD + State Machine]
        SSE[GET /deployments/:id/logs/stream\nServer-Sent Events]
        Metrics[GET /metrics\nPrometheus]
    end

    subgraph Queue["Redis / BullMQ"]
        JobQueue[build-queue\nIdempotent Job IDs\nStall Detection & Retry]
        PubSub[Pub/Sub\nLog Line Channel]
    end

    subgraph Worker["Build & Deploy Worker (Node.js)"]
        Pipeline["1. Git Clone\n2. docker build (CPU/Mem limits)\n3. Start container (blue/green)\n4. Health-check polling\n5. Traefik file swap\n6. Verify route\n7. Drain old container"]
        Reconciler[Startup Reconciliation\nRecovery from worker crash]
    end

    subgraph Runtime["Docker Engine (Single Host)"]
        Blue[App Container — Blue\nshipyard-apps network]
        Green[App Container — Green\nshipyard-apps network]
    end

    subgraph Traefik["Traefik Reverse Proxy"]
        FileProvider[Dynamic File Provider\n/etc/traefik/dynamic/\nHot-reloads via inotify]
        Router[HTTP Router\nsubdomain.shipyard.local]
    end

    subgraph DB["PostgreSQL (Prisma)"]
        Tables["User / Project / Deployment\nProjectEnvVar / LogLine"]
    end

    subgraph Observability
        Prometheus[Prometheus\nScrapes API + Worker + Traefik]
        Grafana[Grafana\nDashboards]
    end

    Push --> Webhook
    Webhook -->|Signed POST| WebhookRoute
    WebhookRoute -->|Verify HMAC\nCheck repo ownership| CRUD
    CRUD -->|Create QUEUED Deployment| DB
    CRUD -->|Enqueue job-id=deploymentId| JobQueue

    UI -->|REST| CRUD
    UI -->|EventSource| SSE
    SSE -->|Subscribe| PubSub

    JobQueue -->|Claim job| Worker
    Pipeline -->|Write log chunks| PubSub
    Pipeline -->|Batch-flush logs| DB
    Pipeline -->|Update status| DB
    Pipeline -->|docker build / run| Runtime
    Pipeline -->|Write app.json.tmp → rename| FileProvider
    FileProvider -->|Hot-reload| Router
    Router -->|Route traffic| Blue
    Router -->|Route traffic| Green

    Prometheus -->|Scrape /metrics| Shipyard_API
    Prometheus -->|Scrape :8080/metrics| Traefik
    Grafana --> Prometheus
```

---

## Repository Structure

```
Shipyard/
├── apps/
│   ├── api/           # Express control plane (Phase 2)
│   ├── worker/        # Build & deploy pipeline (Phases 3-4)
│   └── dashboard/     # Next.js dashboard (Phase 5)
├── packages/
│   └── shared/        # Shared TypeScript types & Zod schemas (Phase 1)
├── monitoring/
│   ├── prometheus/    # Prometheus scrape configuration
│   └── grafana/       # Grafana datasource and dashboard provisioning
├── terraform/         # AWS IaC (Phase 7 — plan/validate only until approved)
├── test-fixtures/     # Minimal Dockerfile app for integration tests
├── docs/
│   ├── DECISIONS.md   # Architecture Decision Records (ADRs)
│   ├── ARCHITECTURE.md
│   └── INTERVIEW_GUIDE.md
├── docker-compose.infra.yml  # Backing services for local dev
├── .env.example              # Secret template — NEVER commit .env
├── Makefile                  # Developer shortcuts
├── package.json              # npm workspaces root
└── tsconfig.base.json        # Shared TypeScript configuration
```

---

## Deployment State Machine

Deployment lifecycle status (`Deployment.status`) is **strictly separated** from which deployment is actively serving traffic (`Project.activeDeploymentId`).

```mermaid
stateDiagram-v2
    [*] --> QUEUED: Webhook received OR manual deploy triggered

    QUEUED --> BUILDING: Worker claims BullMQ job
    QUEUED --> CANCELLED: Job cancelled (newer push supersedes)

    BUILDING --> DEPLOYING: Docker image built successfully
    BUILDING --> FAILED: Build error / timeout (300s) / OOM

    DEPLOYING --> SUCCESS: Health checks pass AND Traefik route verified
    DEPLOYING --> FAILED: Health check timeout / Traefik reload failed\n(old container keeps serving traffic)

    SUCCESS --> [*]
    FAILED --> [*]
    CANCELLED --> [*]

    note right of DEPLOYING
        The old (blue) container is NOT stopped
        until SUCCESS is confirmed.
        Project.activeDeploymentId and activeSlot
        are updated ONLY on SUCCESS.
    end note
```

### Rollback Creates a New Deployment Record
Manual rollback does **not** modify the status of any existing deployment. Instead:
1. A **new** `Deployment` record is created with `imageTag` pointing to the target's immutable image.
2. The new record progresses through `QUEUED → DEPLOYING → SUCCESS` (no build step — image already exists).
3. Only after the rollback target passes health checks does `Project.activeDeploymentId` update.

This preserves the complete, auditable deployment history.

---

## Security Boundary

> **Shipyard is a single-owner platform.** It is designed to deploy repositories owned by the platform operator. Running untrusted third-party code is explicitly out of scope.

### Network Isolation

| Network | Services Attached | Purpose |
|---|---|---|
| `shipyard-infra` | PostgreSQL, Redis, API, Worker, Prometheus, Grafana | Platform internals — isolated from user apps |
| `shipyard-apps` | Traefik, Application Containers | User-facing traffic routing only |

**Application containers cannot reach PostgreSQL or Redis.** They are only on `shipyard-apps`.

### Secret Isolation
- Platform secrets (`DATABASE_URL`, `REDIS_URL`, `GITHUB_WEBHOOK_SECRET`) are only injected into the API and Worker.
- When the Worker starts a user application container, it injects **only** the project's own environment variables from `ProjectEnvVar` — never platform credentials.
- Application containers are **never** given access to `/var/run/docker.sock`.

### Container Hardening
- `--memory=1024m --memory-swap=1024m` — hard memory cap, no unlimited swap
- `--cpus=1.0` — CPU quota
- `--security-opt=no-new-privileges` — prevents privilege escalation inside container
- Build timeout: 300 seconds (killed with SIGKILL if exceeded)

---

## Local Development Setup

### GitHub sign-in
The API uses a GitHub OAuth App and stores only a SHA-256 hash of each random session token in PostgreSQL. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL`, `SESSION_SECRET` (32+ random characters), `DASHBOARD_URL`, and `CORS_ORIGIN` in `.env`. Configure the OAuth App callback URL to exactly match `GITHUB_CALLBACK_URL`; for local development this is `http://localhost:3001/api/auth/github/callback`. Open the dashboard and choose **Continue with GitHub**. Sessions expire after seven days and are revoked on sign out.

In production, set `CORS_ORIGIN` to the exact dashboard origin (no wildcard), `DASHBOARD_URL` to that origin, and the callback URL to the externally reachable API callback. The production Compose build requires `NEXT_PUBLIC_API_URL` to be the API's public origin at image build time. Production session cookies use `Secure` and `SameSite=None` to support a dashboard/API on different origins; unsafe authenticated requests with a mismatched `Origin` are rejected.

### Prerequisites
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or Docker Engine + Compose plugin)
- Node.js ≥ 20 (`node --version`)
- npm ≥ 10 (`npm --version`)

### 1. Clone and configure

```bash
git clone https://github.com/you/shipyard.git
cd shipyard

# Create your local .env from the template
cp .env.example .env

# Edit .env — at minimum set POSTGRES_PASSWORD and a random GITHUB_WEBHOOK_SECRET
# openssl rand -hex 32   ← use this to generate secrets
```

### 2. Start backing infrastructure

```bash
make infra-up

# Wait for all services to become healthy
make wait-infra
```

### 3. Verify all services are healthy

```bash
make verify-infra
```

Expected output:
```
✅  Postgres healthy
✅  Redis healthy
✅  Traefik healthy
All infrastructure services are healthy.
```

### 4. Install npm dependencies

```bash
make install
```

### 5. Run TypeScript type-check

```bash
make typecheck
```

### 6. Local DNS for wildcard subdomains (macOS)

Traefik routes traffic to `<appname>.shipyard.local`. To resolve this in your browser:

```bash
# Option A: Single entry in /etc/hosts
echo "127.0.0.1  shipyard.local" | sudo tee -a /etc/hosts

# Option B: Wildcard (recommended) using dnsmasq
brew install dnsmasq
echo 'address=/.shipyard.local/127.0.0.1' | tee -a $(brew --prefix)/etc/dnsmasq.conf
sudo brew services start dnsmasq

# Verify
make local-dns-check
```

---

## Infrastructure Services

| Service | URL (local) | Purpose |
|---|---|---|
| PostgreSQL | `localhost:5432` | Relational database (connect with `psql` or Prisma Studio) |
| Redis | `localhost:6379` | BullMQ job queue + Pub/Sub log streaming |
| Traefik Dashboard | http://localhost:8080 | Routing rules, service health |
| Prometheus | http://localhost:9090 | Metrics — query with PromQL |
| Grafana | http://localhost:3100 | Dashboards — login: `admin` / `admin` |

---

## Blue-Green Deployment & Traefik Routing

Traefik routes traffic using its **dynamic file provider** — not Docker labels. This is a key design decision (see [ADR-004 in DECISIONS.md](./docs/DECISIONS.md)).

The worker switches traffic by doing an **atomic file rename**:

```
Write routing config → /etc/traefik/dynamic/${projectId}.tmp.yml
fs.rename(tmp, final)   ← POSIX-atomic, Traefik detects via inotify
```

After the rename, the worker **verifies** the switch before marking deployment `SUCCESS`:

```
1. Poll Traefik API /api/http/services → confirm service URL updated
2. Poll app health endpoint via Traefik ingress (not direct container)
3. Both checks must pass within timeout → mark SUCCESS, drain old container
4. If either check times out → mark FAILED, restore config, leave old container live
```

---

## Design Decisions and Trade-offs

See [`docs/DECISIONS.md`](./docs/DECISIONS.md) for complete Architecture Decision Records.

| Decision | Choice | Key Trade-off |
|---|---|---|
| State separation | Deployment lifecycle vs. active routing pointer | Prevents ambiguous superseded-vs-failed states |
| Traefik routing | Dynamic file provider | Atomic cutover vs. more complex than Docker labels |
| Queue | BullMQ (Redis) | Persistent, stall-aware; Redis is already in stack |
| ORM | Prisma | Explicit migrations, good TypeScript types; slightly verbose |
| Testing | Vitest | Fast native TS runner; same API as Jest |
| Secrets | `.env` locally, AWS SSM in prod | Never in code or logs |

---

## Implementation Phases

| Phase | Status | Description |
|---|---|---|
| **Phase 0** | ✅ Complete | Monorepo, TypeScript config, local Docker Compose infra |
| **Phase 1** | ✅ Complete | Domain models (Prisma), deployment state machine, unit tests |
| **Phase 2** | ✅ Complete | Express API, GitHub webhook HMAC verification, BullMQ queue |
| **Phase 3** | ✅ Complete | Build worker, exact commit checkout, CFS quotas, Docker pipeline |
| **Phase 4** | ✅ Complete | Blue-green deployment, health checks, Traefik atomic cutover |
| **Phase 5** | ✅ Complete | SSE log streaming, Next.js dashboard |
| **Phase 6** | ✅ Complete | Prometheus instrumentation, Grafana dashboards |
| **Phase 7** | ✅ Complete | Terraform IaC for AWS (EC2, VPC, IAM/SSM, ECR, validate/plan verified) |
| **Phase 8A** | ✅ Complete | Production multi-stage Dockerfiles for API, Worker, and Next.js Dashboard |

---

## AWS Cloud Infrastructure (Phase 7 — Terraform)

Shipyard includes production-ready Infrastructure as Code (IaC) in `terraform/` to deploy the single-host architecture to AWS while preserving the strict security boundaries defined in [ADR-003](./docs/DECISIONS.md) and [ADR-010](./docs/DECISIONS.md).

### Cloud Architecture Highlights
- **VPC & Subnets:** Isolated VPC (`10.0.0.0/16`) with an Internet Gateway and public subnet (`10.0.1.0/24`).
- **Security Boundary:** Only ports 80 (HTTP) and 443 (HTTPS) are exposed to the internet. Database, cache, metrics, and internal API ports bind strictly to `127.0.0.1` and are blocked at the AWS Security Group firewall.
- **Keyless Management (SSM):** Attached `AmazonSSMManagedInstanceCore` IAM policy allows secure, audited shell access via AWS Systems Manager Session Manager (`aws ssm start-session`) without managing SSH keys.
- **Automated Host Bootstrap:** `user_data.sh` provisions Docker Engine CE with log rotation limits (`max-size: 10m`), Node.js 20 LTS, and system users.
- **Static Public IP:** Dedicated AWS Elastic IP ensures domain DNS records remain stable.
- **Private Container Registry:** Optional Amazon ECR repository with automated image vulnerability scanning.

### Terraform Commands

```bash
# Validate Terraform syntax and configuration
make tf-validate

# Generate offline execution plan (verifies all 17 resources without deploying)
make tf-plan

# Format Terraform HCL files
make tf-fmt
```

---

## Production Docker Images (Phase 8A)

Shipyard provides production-grade multi-stage Dockerfiles for all three monorepo services:
- **API (`apps/api/Dockerfile`)**: Control plane HTTP REST and Server-Sent Events service.
- **Worker (`apps/worker/Dockerfile`)**: Background BullMQ worker, Docker build/deploy engine, and metrics server.
- **Dashboard (`apps/dashboard/Dockerfile`)**: Next.js App Router UI in optimized `standalone` output mode.

All Docker builds must be invoked from the monorepo root to preserve npm workspace resolution (`@shipyard/shared` and shared dependencies).

### Build Commands

```bash
# Build Control Plane API (runs as non-root nodejs:1001)
docker build -f apps/api/Dockerfile -t shipyard-api:latest .

# Build Deploy Worker (runs as non-root nodejs:1001 with tini PID 1)
docker build -f apps/worker/Dockerfile -t shipyard-worker:latest .

# Build Next.js Dashboard (standalone mode, runs as non-root nextjs:1001)
# Optional: pass NEXT_PUBLIC_API_URL build argument if API URL differs from default
docker build -f apps/dashboard/Dockerfile -t shipyard-dashboard:latest .
```

### Key Architectural Assumptions & Runtime Requirements

1. **Monorepo Build Context:**
   - All builds require the root repository context (`.`) so that npm workspaces (`packages/shared`, `apps/api`, etc.) and the root `package-lock.json` are accessible during dependency installation and TypeScript compilation.
   - The root `.dockerignore` excludes `.git`, local `.env` files, build caches (`.next`, `dist`), Terraform state files, and host logs from entering image layers.

2. **Least-Privilege Non-Root Execution:**
   - **API & Worker:** Run as `nodejs:nodejs` (UID 1001, GID 1001).
   - **Dashboard:** Runs as `nextjs:nodejs` (UID 1001, GID 1001).
   - Containers run with standard unprivileged execution and do not require `--privileged` mode.

3. **Worker Host Docker Socket Bind-Mount:**
   - The worker service requires access to the host Docker daemon API (ADR-003) to build user images and manage application containers.
   - At runtime, bind-mount `/var/run/docker.sock:/var/run/docker.sock`.
   - The host Docker socket permissions must allow read/write access by UID 1001 (on the EC2 host, the `shipyard` system user is added to the `docker` group by `user_data.sh`).

4. **Next.js Standalone Build & `NEXT_PUBLIC_API_URL`:**
   - `apps/dashboard/next.config.js` enables `output: 'standalone'`, bundling only referenced node_modules into `.next/standalone` (~226 MB image size).
   - `NEXT_PUBLIC_API_URL` is statically inlined into browser JavaScript bundles at build time. For production deployments with a known domain or path, supply `--build-arg NEXT_PUBLIC_API_URL=https://api.yourdomain.com`. If omitted, client-side fetches default to `http://localhost:3001`.

5. **Built-in Reliable Health Checks:**
   - Containers do not require or bundle `curl`.
   - Health checks use native Node.js HTTP requests (`node -e "const http = require('http'); ..."`) querying `/health` (API on port 3001, Worker metrics server on port 3002) and root path `/` on the Dashboard (port 3000).

---

## Known Limitations

- **Single-host only:** All containers run on one machine. There is no container orchestration or horizontal scaling. This is intentional scope — the architecture explicitly documents where Kubernetes or ECS would replace this single-host setup.
- **Owner's repositories only:** Shipyard is not a multi-tenant public platform. Running repositories owned by others is not supported and is explicitly out of scope. See [ADR-003](./docs/DECISIONS.md).
- **No TLS in local dev:** Traefik listens on HTTP port 80 locally. In production (Phase 7), Traefik handles TLS termination via Let's Encrypt.
- **No framework auto-detection:** Every deployed repository must contain a `Dockerfile`. Buildpacks or Nixpacks are out of scope.
