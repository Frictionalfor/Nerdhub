# NerdHub MVP — Production Deployment & Operations Plan

> **Status:** Active Operational Architecture Blueprint (2026-11-11)  
> **Author:** Antigravity (Agy) — Principal Software Architect  
> **Target Audience:** DevOps, Backend Engineers, Operations, Maintainers  
> **Repository:** `Frictionalfor/Nerdhub`

---

## 1. Executive Deployment Strategy

The deployment architecture is engineered for **low operational cost, high reliability, zero-downtime deployments, and minimal maintenance overhead**.

It leverages managed cloud services with generous free tiers for initial demonstration and early adoption, while adhering strictly to open standards (PostgreSQL, Redis, S3 API, Docker) so the platform can be effortlessly migrated to bare-metal servers or private clouds without code rewrites.

```mermaid
flowchart TD
    subgraph Users["End Users"]
        WebBrowser["Web Browser<br/>(Chrome, Firefox, Safari)"]
        DesktopApp["Desktop App<br/>(Linux / macOS / Windows)"]
    end

    subgraph StaticEdge["Static Web & CDN Layer"]
        CFPages["Cloudflare Pages<br/>(Hosted SPA: dist/)<br/>Free Tier: Unlimited Bandwidth"]
        CFR2["Cloudflare R2 Object Storage<br/>(Avatars & Attachments)<br/>Free Tier: 10GB, Zero Egress"]
    end

    subgraph ComputeLayer["Containerized Compute Layer (Render / Fly.io / Railway)"]
        ApiContainer["API Container (NestJS)<br/>PORT 4000<br/>Public HTTPS /api/v1"]
        WorkerContainer["Worker Container (BullMQ)<br/>Separately Runnable<br/>Background Outbox & Email"]
    end

    subgraph DataLayer["Managed Data & Persistence Layer"]
        ManagedDB[(PostgreSQL 16+<br/>Neon / Supabase<br/>SSL + Connection Pooling)]
        ManagedRedis[(Redis 7+<br/>Upstash Redis<br/>TLS + Invalidation Cache)]
        EmailService["Transactional Email<br/>Resend API<br/>Free Tier: 3,000 emails/mo"]
    end

    WebBrowser -->|HTTPS /| CFPages
    WebBrowser -->|HTTPS /api/v1| ApiContainer
    DesktopApp -->|HTTPS /api/v1| ApiContainer

    WebBrowser -->|Direct Upload (Presigned)| CFR2
    DesktopApp -->|Direct Upload (Presigned)| CFR2

    ApiContainer -->|Prisma Pool / SSL| ManagedDB
    ApiContainer -->|ioredis / TLS| ManagedRedis
    ApiContainer -->|S3 Presigned URL Gen| CFR2

    WorkerContainer -->|Prisma Client / SSL| ManagedDB
    WorkerContainer -->|BullMQ / TLS| ManagedRedis
    WorkerContainer -->|HTTPS REST| EmailService
```

---

## 2. Infrastructure Services & Free-Tier Cost Breakdown

| Component                          | Provider & Tier      | Specifications & Limits                                                                            | Est. Monthly Cost                            |
| :--------------------------------- | :------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| **Hosted Web Client**              | **Cloudflare Pages** | Unlimited static bandwidth, global edge CDN, automatic preview and production deployments via Git. | **$0.00**                                    |
| **Backend API**                    | **Render / Fly.io**  | 512 MB RAM, 0.5 CPU, automatic HTTPS, health checks.                                               | **$0.00 – $7.00** (Free hobby or $7 starter) |
| **Background Worker**              | **Render / Fly.io**  | 512 MB RAM, 0.5 CPU, background worker process.                                                    | **$0.00 – $7.00**                            |
| **Database**                       | **Neon / Supabase**  | PostgreSQL 16+, 0.5 GB storage, connection pooling, SSL, automated daily backups.                  | **$0.00**                                    |
| **Cache & Queue**                  | **Upstash Redis**    | Serverless Redis, TLS encryption, 10,000 commands/day, automatic eviction.                         | **$0.00**                                    |
| **Object Storage**                 | **Cloudflare R2**    | 10 GB storage, 1,000,000 Class A ops, 10,000,000 Class B ops, **$0.00 egress fees**.               | **$0.00**                                    |
| **Transactional Email**            | **Resend**           | 3,000 emails/month, 100 emails/day, verified domain DKIM/SPF.                                      | **$0.00**                                    |
| **Desktop Distribution**           | **GitHub Releases**  | Unlimited releases, hosting `.deb`, `.AppImage`, `.dmg`, `.msi` installers.                        | **$0.00**                                    |
| **Total Estimated Operating Cost** |                      |                                                                                                    | **$0.00 – $14.00 / month**                   |

---

## 3. Containerization Architecture (Multi-Stage Dockerfile)

A production-grade multi-stage `Dockerfile` placed at the monorepo root produces lean, secure containers for `api` and `worker`:

```dockerfile
# syntax=docker/dockerfile:1.4
FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
RUN corepack enable && corepack prepare pnpm@10.5.2 --activate

# Stage 1: Prune monorepo for targeted build
FROM base AS pruner
RUN pnpm add -g turbo@^2.4.4
COPY . .
RUN turbo prune --scope=@nerdhub/api --scope=@nerdhub/worker --docker

# Stage 2: Install dependencies and build packages
FROM base AS builder
COPY --from=pruner /app/out/json/ .
COPY --from=pruner /app/out/pnpm-lock.yaml ./pnpm-lock.yaml
RUN pnpm install --frozen-lockfile

COPY --from=pruner /app/out/full/ .
COPY prisma ./prisma
RUN pnpm prisma generate
RUN pnpm turbo run build --filter=@nerdhub/api... --filter=@nerdhub/worker...

# Stage 3: Production API runner
FROM node:22-alpine AS api
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl dumb-init
ENV NODE_ENV=production
USER node

COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/apps/api/dist ./apps/api/dist
COPY --chown=node:node --from=builder /app/packages ./packages
COPY --chown=node:node --from=builder /app/prisma ./prisma

EXPOSE 4000
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "apps/api/dist/main.js"]

# Stage 4: Production Worker runner
FROM node:22-alpine AS worker
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl dumb-init
ENV NODE_ENV=production
USER node

COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/apps/worker/dist ./apps/worker/dist
COPY --chown=node:node --from=builder /app/packages ./packages
COPY --chown=node:node --from=builder /app/prisma ./prisma

ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "apps/worker/dist/main.js"]
```

---

## 4. Production Environment Configuration

All production configuration is supplied through environment variables. Secrets must **never** be checked into Git.

### `.env.production.example` Reference Matrix

```bash
# ==============================================================================
# NerdHub Production Environment Configuration
# ==============================================================================

# Core Application Settings
NODE_ENV=production
PORT=4000
API_PUBLIC_URL=https://api.nerdhub.example.com
WEB_PUBLIC_URL=https://nerdhub.example.com
CORS_ORIGINS=https://nerdhub.example.com,tauri://localhost,http://localhost:5173

# Authoritative Database (PostgreSQL with SSL & Connection Pooling)
DATABASE_URL=postgresql://user:secret@ep-cool-db.us-east-1.neon.tech/nerdhub?sslmode=require&pgbouncer=true
DIRECT_DATABASE_URL=postgresql://user:secret@ep-cool-db.us-east-1.neon.tech/nerdhub?sslmode=require

# In-Memory Cache & Message Broker (Redis with TLS)
REDIS_URL=rediss://default:supersecret@us1-cool-redis.upstash.io:6379

# Cryptography & Token Secrets
# Generate using: openssl rand -base64 48
JWT_ACCESS_SECRET=c29tZS1zdXBlci1zZWNyZXQtbG9uZy1rZXktZm9yLWp3dC1zaWduaW5nLTQ4LWNoYXJz
# AES-256-GCM encryption key for refresh-token idempotency cache
# Generate using: openssl rand -hex 32
REFRESH_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef

# Federated Identity Providers (OAuth / OIDC)
GITHUB_CLIENT_ID=ov23li...
GITHUB_CLIENT_SECRET=github_sec_...
GITHUB_CALLBACK_URL=https://api.nerdhub.example.com/api/v1/auth/oauth/github/callback

GOOGLE_CLIENT_ID=123456789-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-...
GOOGLE_CALLBACK_URL=https://api.nerdhub.example.com/api/v1/auth/oauth/google/callback

# Transactional Email (Resend)
RESEND_API_KEY=re_123456789...
EMAIL_FROM="NerdHub <no-reply@nerdhub.example.com>"

# S3-Compatible Object Storage (Cloudflare R2)
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET_NAME=nerdhub-media
S3_ACCESS_KEY_ID=r2_access_key_...
S3_SECRET_ACCESS_KEY=r2_secret_key_...
S3_PUBLIC_DOMAIN=https://media.nerdhub.example.com

# Desktop URI Transport
DESKTOP_REDIRECT_SCHEME=nerdhub://auth/callback
```

---

## 5. Zero-Downtime Database Migration Protocol

Database migrations are managed strictly through Prisma and applied during a dedicated **pre-deployment release step** before application containers are replaced:

```mermaid
sequenceDiagram
    autonumber
    participant CI as CI/CD Pipeline
    participant DB as Managed PostgreSQL
    participant OldAPI as Existing API Containers
    participant NewAPI as New API Containers

    CI->>DB: prisma migrate deploy (Release Phase)
    Note over CI,DB: Executes backward-compatible SQL migrations
    CI->>NewAPI: Deploy new containers & launch health checks
    NewAPI->>NewAPI: GET /api/v1/health (Warm-up & Readiness)
    CI->>OldAPI: Terminate old containers gracefully (SIGTERM, 15s drain)
```

### Migration Rules & Invariants

1. **Backward Compatibility:** All migrations must be backward-compatible with the immediately preceding application version (e.g., adding a new column must be nullable or have a database default).
2. **Never Drop in Step 1:** Dropping columns or renaming fields requires a multi-step release:
   - Step 1: Add new column, write to both, read from old.
   - Step 2: Switch reads to new column.
   - Step 3: Remove old column in a later release.
3. **Execution Command:** Automated in deployment platform: `pnpm prisma migrate deploy`.

---

## 6. Static Web Client Deployment (Cloudflare Pages)

The universal React 19 frontend in [`apps/desktop`](file:///home/frictional/Projects/Nerdhub/apps/desktop) is built statically for web hosting:

### Build Settings

- **Build Command:** `pnpm --filter @nerdhub/desktop build`
- **Build Output Directory:** `apps/desktop/dist`
- **Node Version:** `22`

### Single-Page Application (SPA) Routing Configuration

A `_redirects` file is committed to `apps/desktop/public/_redirects`:

```
/*    /index.html   200
```

This ensures that user refreshes on routes like `/t/astrophysics` or `/p/01j7bc91` route through client-side React Router rather than returning 404s.

---

## 7. Desktop Native Distribution (Tauri 2 Packaging)

The desktop binary is compiled from the same codebase using the Tauri CLI:

### Build Pipeline (Linux / Arch Linux baseline)

```bash
# Install system build dependencies (WebKitGTK, OpenSSL)
sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget openssl

# Package desktop application
cd apps/desktop
pnpm tauri build
```

### Generated Artifacts

- **Debian / Ubuntu:** `src-tauri/target/release/bundle/deb/nerdhub_0.1.0_amd64.deb`
- **AppImage (Universal Linux):** `src-tauri/target/release/bundle/appimage/nerdhub_0.1.0_amd64.AppImage`
- **Tarball:** `src-tauri/target/release/bundle/tar/nerdhub-0.1.0-x86_64.tar.gz`

### Distribution

Binaries are uploaded to GitHub Releases under version tags (e.g., `v0.1.0-mvp`). The client includes an automatic update checker pointing to the GitHub Release manifest.

---

## 8. Monitoring, Health Checks & Operational Runbooks

### 8.1 Production Health Endpoints

- **Liveness Probe:** `GET /api/v1/health`
  - Returns `200 OK` if the Node.js event loop is responsive.
  - Used by container orchestrators to decide whether to restart a frozen container.
- **Readiness Probe:** `GET /api/v1/health/readiness`
  - Checks active connectivity to PostgreSQL and Redis.
  - Returns `200 OK` if both are healthy; returns `503 SERVICE_UNAVAILABLE` if database connection pool is exhausted or disconnected.

### 8.2 Operational Incident Runbooks

#### Runbook 1: Redis Outage / Session Invalidation Failure

- **Symptom:** API logs show `REDIS_UNAVAILABLE`; write endpoints return `503 SERVICE_UNAVAILABLE`.
- **System Behavior:** Automatic fail-closed protection prevents unauthorized writes. Read-only browsing continues on explicit endpoints using unexpired JWT signatures.
- **Action:** Check Upstash dashboard or restart Redis container. Once Redis recovers, the API automatically reconnects within 5 seconds without requiring container restarts.

#### Runbook 2: Database Connection Pool Exhaustion

- **Symptom:** Health check returns `503`; API response latency spikes; log displays `Timed out fetching connection from pool`.
- **Action:** Ensure `pgbouncer=true` is appended to `DATABASE_URL` in managed PostgreSQL. Scale the API pool size (`connection_limit=10` per container).

#### Runbook 3: Emergency Rollback

- **Web App Rollback:** In Cloudflare Pages dashboard, click "Rollback" on the previous green deployment (instantaneous, 0-second rollback).
- **API Rollback:** In Render/Fly.io, redeploy the previous successful Docker image tag. If a database migration was applied, execute the corresponding down-migration script.
