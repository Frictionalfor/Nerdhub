# NerdHub MVP — Full Application Architecture Specification

> **Status:** Baseline Architecture Blueprint (2026-11-11)  
> **Author:** Antigravity (Agy) — Principal Software Architect, Application Security Engineer  
> **Target Audience:** Maintainers, Technical Leads, Implementation Agents (Kilo), Reviewers (Codex, Copilot)  
> **Repository:** `Frictionalfor/Nerdhub`  
> **Applicable Milestones:** M1 (Completion), M2 (Topics & Community), M3 (Publishing Baseline), M5 (Beta Hardening)

---

## 1. System Topology & Architectural Principles

### 1.1 High-Level Topology

NerdHub is designed as an open-core, extensible community and creation platform for curious people across disciplines (computer science, mathematics, natural sciences, engineering, art, philosophy, and hardware). The architecture follows a **backend-authoritative, API-first modular monolith** pattern with a shared, universal frontend client.

```mermaid
flowchart TD
    subgraph Clients["Universal Client Tier (Shared Codebase)"]
        WebClient["Hosted Web SPA<br/>(React 19 + Vite)<br/>Browser DOM"]
        DesktopClient["Native Desktop App<br/>(Tauri 2 Shell)<br/>OS Webview + IPC"]
    end

    subgraph Edge["Edge / CDN Tier"]
        Cloudflare["Cloudflare Edge & CDN<br/>(Static Assets + R2 Storage Proxy)"]
    end

    subgraph CoreBackend["Backend Infrastructure Tier"]
        ApiProcess["NerdHub API Process<br/>(NestJS Modular Monolith)<br/>REST /api/v1 (Fastify/Express)"]
        WorkerProcess["NerdHub Worker Process<br/>(BullMQ Job Processor)<br/>Separately Runnable"]
    end

    subgraph Persistence["Authoritative Persistence Tier"]
        Postgres[(PostgreSQL 16+<br/>Prisma ORM<br/>Relational Data & FTS)]
        RedisCache[(Redis 7+<br/>Session Invalidation<br/>BullMQ Queues<br/>Rate Limiting)]
        ObjectStore[(S3-Compatible Storage<br/>Cloudflare R2 / MinIO<br/>Avatars & Uploads)]
    end

    WebClient -->|HTTPS / REST /api/v1| ApiProcess
    DesktopClient -->|HTTPS / REST /api/v1| ApiProcess
    WebClient -->|Static Assets| Cloudflare
    DesktopClient -->|Signed PUT / GET| ObjectStore
    WebClient -->|Signed PUT / GET| ObjectStore

    ApiProcess -->|Prisma Pool| Postgres
    ApiProcess -->|ioredis / Cache| RedisCache
    ApiProcess -->|BullMQ Enqueue| RedisCache
    ApiProcess -->|S3 Presigned URLs| ObjectStore

    WorkerProcess -->|BullMQ Dequeue| RedisCache
    WorkerProcess -->|Prisma Client| Postgres
    WorkerProcess -->|Transactional Email API| ResendService[Transactional Email / Resend]
```

### 1.2 Architectural Principles & Constraints

1. **Backend Authoritative:** The backend server is strictly authoritative for identity, authorization, permissions, roles, ownership, moderation state, reputation, and transaction ledgers. Clients (both web browsers and desktop webviews) run on untrusted user hardware and must never be trusted for access decisions.
2. **Unified Frontend Engine:** The web and desktop clients share **100% of their UI components, routing structures, validation logic, and API clients**. A lightweight platform abstraction layer isolates runtime-specific concerns (such as Tauri IPC, deep linking, and secure OS credential storage).
3. **Modular Monolith Boundaries:** The backend runs as a single deployable modular monolith in `apps/api`, but internally enforces strict domain module boundaries with private services and public interfaces. No ad-hoc cross-module database queries; inter-module boundaries use typed service injection.
4. **No Premature Distributed Systems:** Microservices, Kubernetes clusters, and Kafka brokers are explicitly rejected for the MVP. PostgreSQL (for ACID data and full-text search) and Redis (for ephemeral cache, sliding-window rate limiting, and BullMQ task queues) satisfy all initial requirements with minimal operational burden.
5. **Fail-Closed Security Posture:** If a critical subsystem (e.g., Redis session version validation) is unavailable, write and sensitive operations fail closed.
6. **Stateless API Scaling:** API nodes maintain no in-memory session state; all authentication state resides in signed access tokens, Redis session cache, and PostgreSQL session family records.

---

## 2. Monorepo Package Topology & Dependency Flow

The NerdHub repository is structured as a Turborepo-driven monorepo using pnpm workspaces. Strict dependency boundaries ensure that low-level contracts and client libraries never import high-level application code.

### 2.1 Workspace Structure

```
nerdhub/
├── apps/
│   ├── api/             # NestJS modular monolith API process
│   ├── worker/          # Separately runnable BullMQ background worker
│   └── desktop/         # Universal React 19 + TypeScript + Vite frontend (Web + Tauri 2)
├── packages/
│   ├── contracts/       # Pure Zod schemas & TypeScript types for DTOs and API envelopes
│   ├── api-client/      # Universal typed HTTP client with token refresh & interceptors
│   └── config/          # Shared ESLint, Prettier, and TypeScript configurations
├── prisma/
│   ├── schema.prisma    # Canonical database schema
│   └── migrations/      # Version-controlled SQL migrations
├── docs/                # Architecture, engineering, and product documentation
└── package.json         # Monorepo root package definition
```

### 2.2 Dependency Direction Graph

```mermaid
graph TD
    subgraph Packages["Shared Packages"]
        Config["@nerdhub/config"]
        Contracts["@nerdhub/contracts<br/>(Zod DTOs & Schemas)"]
        ApiClient["@nerdhub/api-client<br/>(Fetch Client & Mutex)"]
    end

    subgraph Applications["Applications"]
        Api["apps/api<br/>(NestJS)"]
        Worker["apps/worker<br/>(BullMQ Worker)"]
        Desktop["apps/desktop<br/>(React / Web / Tauri)"]
    end

    subgraph Infrastructure["External / Runtime"]
        PrismaClient["@prisma/client<br/>(PostgreSQL)"]
        Redis["ioredis / bullmq"]
        TauriCore["@tauri-apps/api"]
    end

    Config --> Api
    Config --> Worker
    Config --> Desktop
    Config --> Contracts
    Config --> ApiClient

    Contracts --> Api
    Contracts --> Worker
    Contracts --> ApiClient
    Contracts --> Desktop

    ApiClient --> Desktop

    PrismaClient --> Api
    PrismaClient --> Worker

    Redis --> Api
    Redis --> Worker

    TauriCore -.->|Runtime detected| Desktop
```

### 2.3 Dependency Rules & Invariants

- **`packages/contracts`**: Must have zero runtime dependencies beyond `zod`. It must never import from `@prisma/client`, Node.js standard libraries (`fs`, `crypto`, `child_process`), or any application package. It compiles to ESM and CJS for universal consumption.
- **`packages/api-client`**: Depends only on `@nerdhub/contracts`. Uses standard `fetch` (native in Node.js 18+ and modern browsers). Must never import React, Tauri APIs, or backend modules.
- **`apps/desktop`**: Consumes `@nerdhub/contracts` and `@nerdhub/api-client`. Direct imports of backend modules or Prisma are strictly disallowed by build and lint rules.
- **`apps/api` and `apps/worker`**: Consume `@nerdhub/contracts` and `@prisma/client`. They share the database schema but run in separate operating system processes.

---

## 3. Dual-Runtime Frontend Architecture (Web + Native Desktop)

A core requirement is that NerdHub does **not** maintain separate web and desktop frontend codebases. The exact same React 19 single-page application (SPA) in [`apps/desktop`](file:///home/frictional/Projects/Nerdhub/apps/desktop) runs in both standard web browsers and inside the Tauri 2 native desktop webview.

```mermaid
flowchart TD
    subgraph UniversalCode["Universal Frontend Application (apps/desktop/src)"]
        UIComponents["React 19 Views & Components<br/>(Tailwind CSS v4)"]
        StateManagement["Client State & TanStack Query"]
        Routing["Client Router (HTML5 History)"]
    end

    subgraph PlatformAdapterLayer["Platform Abstraction Layer (lib/platform)"]
        PlatformAdapter{"PlatformAdapter Interface"}
        WebAdapter["WebPlatformAdapter<br/>(Browser APIs, localStorage/sessionStorage)"]
        TauriAdapter["TauriPlatformAdapter<br/>(Tauri IPC, Secure Store, OS Shell)"]
    end

    UniversalCode --> PlatformAdapterLayer
    PlatformAdapter -->|Runtime Check: isTauri()| WebAdapter
    PlatformAdapter -->|Runtime Check: isTauri()| TauriAdapter

    subgraph Runtimes["Execution Environments"]
        BrowserEnv["Standard Web Browser<br/>(Chrome, Firefox, Safari)<br/>Hosted via Cloudflare Pages"]
        DesktopEnv["Tauri 2 Native App<br/>(Linux WebKitGTK / macOS WKWebView / Windows WebView2)<br/>Desktop Binary"]
    end

    WebAdapter --> BrowserEnv
    TauriAdapter --> DesktopEnv
```

### 3.1 Runtime Detection & Abstraction Layer

The application detects its hosting environment at runtime without conditional compilation builds:

```typescript
// apps/desktop/src/lib/platform/detection.ts
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
```

The `PlatformAdapter` interface abstracts all environment-specific capabilities:

```typescript
// apps/desktop/src/lib/platform/types.ts
export interface PlatformAdapter {
  isDesktop: boolean;
  getStorageItem(key: string): Promise<string | null>;
  setStorageItem(key: string, value: string): Promise<void>;
  removeStorageItem(key: string): Promise<void>;
  openExternalUrl(url: string): Promise<void>;
  onDeepLink(callback: (url: string) => void): () => void;
  showNotification(title: string, options?: NotificationOptions): Promise<void>;
}
```

### 3.2 Authentication & Token Storage Strategy

| Capability                | Hosted Web Environment                                                                                                 | Tauri 2 Native Desktop                                                                                                                                 |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Access Token**          | In-memory React state / module cache (15-min expiry).                                                                  | In-memory React state / module cache (15-min expiry).                                                                                                  |
| **Refresh Token**         | Secure HttpOnly, SameSite=Lax cookie managed by API domain.                                                            | Secure credential storage via Tauri Store / OS Keyring, or local AES-256-GCM encrypted store.                                                          |
| **OAuth Flow**            | Full-page browser redirect to `/api/v1/auth/{provider}`, returning via `/auth/callback` with PKCE in `sessionStorage`. | System browser opens OAuth URL; desktop registers custom URI scheme `nerdhub://auth/callback` and captures completion code via Tauri Deep Link plugin. |
| **Single-Flight Refresh** | `@nerdhub/api-client` mutex: queued concurrent requests await a single active `/api/v1/auth/refresh` call.             | Same `@nerdhub/api-client` mutex logic.                                                                                                                |

### 3.3 Routing Architecture

- The application uses client-side routing (React Router 7 / browser history router).
- **Web Hosting (Cloudflare Pages):** Configured with SPA rewrite rule (`/* /index.html 200`) so deep links (e.g. `/t/computer-science/p/my-post`) resolve to `index.html`.
- **Tauri Native Webview:** Tauri loads `frontendDist: "../dist"`. Vite builds with relative asset paths (`base: './'`), and the client-side router handles path changes seamlessly in memory and history.

---

## 4. Backend Modular Monolith (NestJS)

The backend is built with NestJS 11+ running on Node.js 22 LTS. It is organized into clear domain modules, each containing controllers, services, repositories, and DTO validations.

### 4.1 Module Hierarchy & Domain Boundaries

```mermaid
graph TD
    AppModule["AppModule<br/>(Root Orchestrator)"]

    subgraph InfrastructureModules["Infrastructure & Platform Modules"]
        ConfigModule["ConfigRootModule<br/>(Zod validated .env)"]
        LoggerModule["LoggerModule<br/>(Pino structured JSON)"]
        PrismaModule["PrismaModule<br/>(Connection Pooling & DB Access)"]
        RedisModule["RedisModule<br/>(ioredis client & Sentinel/Cluster support)"]
        StorageModule["StorageModule<br/>(S3 / R2 Signed URLs)"]
    end

    subgraph DomainModules["Core Product Domain Modules"]
        IdentityModule["IdentityModule<br/>(Auth, Sessions, Crypto, OAuth)"]
        UserModule["UserModule<br/>(Profiles, Handles, Onboarding)"]
        TopicModule["TopicModule<br/>(Taxonomy, Follows, Catalog)"]
        PostModule["PostModule<br/>(Discussions, Ideas, Blogs, Tags)"]
        CommentModule["CommentModule<br/>(Threaded Comments, Moderation)"]
        SocialModule["SocialModule<br/>(Reactions, Bookmarks, Upvotes)"]
        FeedModule["FeedModule<br/>(Discovery, Trending, Chronological)"]
        SearchModule["SearchModule<br/>(PostgreSQL Full-Text Search)"]
        NotificationModule["NotificationModule<br/>(In-App Events, Unread Count)"]
        ModerationModule["ModerationModule<br/>(Reports, Content Hiding, Audit)"]
    end

    AppModule --> InfrastructureModules
    AppModule --> DomainModules

    IdentityModule --> PrismaModule
    IdentityModule --> RedisModule
    UserModule --> PrismaModule
    TopicModule --> PrismaModule
    PostModule --> PrismaModule
    PostModule --> StorageModule
    CommentModule --> PrismaModule
    SocialModule --> PrismaModule
    FeedModule --> PrismaModule
    SearchModule --> PrismaModule
    NotificationModule --> PrismaModule
    ModerationModule --> PrismaModule
```

### 4.2 Standardized Response Envelope & Error Protocol

All `/api/v1` endpoints conform strictly to the standard envelope format defined in [`docs/architecture/API_CONVENTIONS.md`](file:///home/frictional/Projects/Nerdhub/docs/architecture/API_CONVENTIONS.md):

**Success Envelope:**

```json
{
  "data": { ... },
  "meta": {
    "requestId": "req_01j7bc91...",
    "page": 1,
    "limit": 20,
    "total": 142
  }
}
```

**Error Envelope:**

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "The supplied input did not satisfy schema requirements.",
    "details": [{ "field": "email", "message": "Invalid email address format." }],
    "requestId": "req_01j7bc91..."
  }
}
```

Implemented via:

- `ResponseEnvelopeInterceptor`: Wraps all controller responses in `{ data, meta }`.
- `HttpExceptionFilter`: Catches all `HttpException` and unhandled exceptions, maps them to typed codes, scrubs sensitive internal details, and formats `{ error }`.

### 4.3 Authorization & Security Guards

NestJS guards enforce authorization declaratively at the controller and route level:

1. `JwtAuthGuard`: Extracts `Bearer <token>` from the `Authorization` header, verifies signature via RSA/Ed25519 or HMAC secret, checks expiry, and retrieves user context.
2. `SessionVersionGuard`: Injects into `JwtAuthGuard` to verify `session_version` against Redis key `session:{userId}:{familyId}`. Enforces the **Fail-Closed** rule when Redis is down.
3. `EmailVerifiedGuard`: Enforces the **M1-P-01** owner policy: allows unverified users to browse and view their profile, but blocks write actions (posting, commenting, reacting) with `403 EMAIL_NOT_VERIFIED`.
4. `RolesGuard`: Enforces role-based permissions (`MEMBER`, `MODERATOR`, `ADMIN`).

---

## 5. Authoritative Database Architecture (PostgreSQL + Prisma)

The primary datastore is PostgreSQL 16+ using Prisma ORM with versioned SQL migrations.

### 5.1 Entity Relationship Diagram (MVP Scope)

```mermaid
erDiagram
    User ||--o| PasswordCredential : "has"
    User ||--o{ OAuthAccount : "links"
    User ||--o{ Session : "authenticates"
    User ||--o{ AuthToken : "owns"
    User ||--o| Profile : "identifies"
    User ||--o| OnboardingProgress : "tracks"
    User ||--o{ UserInterest : "selects"
    InterestCatalog ||--o{ UserInterest : "categorizes"
    User ||--o{ SecurityEvent : "logs"

    User ||--o{ TopicFollow : "follows"
    Topic ||--o{ TopicFollow : "followed_by"
    Topic ||--o{ Post : "contains"
    User ||--o{ Post : "authors"

    Post ||--o{ PostTag : "tagged_with"
    Post ||--o{ Comment : "has"
    User ||--o{ Comment : "writes"
    Comment ||--o{ Comment : "replies_to"

    User ||--o{ Reaction : "performs"
    User ||--o{ Bookmark : "saves"
    Post ||--o{ Bookmark : "saved_in"

    User ||--o{ Notification : "receives"
    User ||--o{ Report : "reports"
    User ||--o{ ModeratorAction : "moderates"

    User {
        uuid id PK
        citext email UK
        string status
        boolean emailVerified
        timestamptz createdAt
    }

    Profile {
        uuid id PK
        uuid userId FK,UK
        string handle UK
        string displayName
        string bio
        string avatarUrl
    }

    Topic {
        uuid id PK
        citext slug UK
        string name
        string description
        string iconUrl
        string category
        uuid parentTopicId FK
        int followerCount
        int postCount
        boolean isCurated
    }

    Post {
        uuid id PK
        uuid authorId FK
        uuid topicId FK
        string type
        string title
        string slug UK
        string summary
        text content
        string status
        int viewCount
        int upvoteCount
        int commentCount
        timestamptz publishedAt
    }

    Comment {
        uuid id PK
        uuid postId FK
        uuid authorId FK
        uuid parentCommentId FK
        text content
        int depth
        int upvoteCount
        boolean isDeleted
        timestamptz createdAt
    }

    Reaction {
        uuid id PK
        uuid userId FK
        string targetType
        uuid targetId
        string reactionType
    }

    Bookmark {
        uuid id PK
        uuid userId FK
        uuid postId FK
        timestamptz createdAt
    }

    Notification {
        uuid id PK
        uuid recipientId FK
        uuid actorId FK
        string type
        string targetType
        uuid targetId
        boolean isRead
        timestamptz createdAt
    }

    Report {
        uuid id PK
        uuid reporterId FK
        string targetType
        uuid targetId
        string reason
        string status
    }
```

### 5.2 Key Schema Invariants & Conventions

1. **Primary Keys:** Every table uses UUID v4 generated via `dbgenerated("gen_random_uuid()")` in PostgreSQL.
2. **Timestamps:** Persisted exclusively as `TIMESTAMPTZ` in UTC. Formatted as ISO 8601 strings across API boundaries.
3. **Soft vs. Hard Deletions:**
   - User account deletion: Immediate revocation of sessions and anonymization/scrambling of PII.
   - Content deletion: Comments are soft-deleted (`isDeleted = true`, content scrubbed to `"[deleted]"`) to preserve thread tree continuity. Posts can be soft-deleted (`status = "REMOVED"`).
4. **PostgreSQL Full-Text Search:**
   - `Post` and `Topic` tables maintain generated `tsvector` columns or GIN indexes over `title`, `summary`, and `content`.
   - Queries use `websearch_to_tsquery('english', query)` to provide robust, intuitive search syntax without external Elasticsearch or Algolia infrastructure.

---

## 6. Redis & BullMQ Architecture

Redis 7+ serves three specific roles:

```mermaid
flowchart LR
    subgraph RedisInstances["Redis 7+ (Memory Store)"]
        SessionVersionCache["Session Version Cache<br/>Key: session:{userId}:{familyId}<br/>Value: version (int)"]
        IdempotencyStore["Idempotency Cache (30s)<br/>Key: idemp:refresh:{digest}<br/>Value: AES-256-GCM ciphertext"]
        RateLimitCounters["Sliding-Window Counters<br/>Key: rl:{ip|userId}:{action}<br/>Value: count with TTL"]
        BullMQQueues["BullMQ Streams<br/>email-dispatch<br/>outbox-relay"]
    end

    API["NerdHub API"] -->|Check version| SessionVersionCache
    API -->|Store & replay token| IdempotencyStore
    API -->|Increment counter| RateLimitCounters
    API -->|Enqueue job| BullMQQueues

    Worker["NerdHub Worker"] -->|Process job| BullMQQueues
```

### 6.1 Session Revocation & Fail-Closed Protocol

- **Redis Key:** `session:{userId}:{familyId}` holds the active integer `sessionVersion`.
- **Validation:** When `JwtAuthGuard` decodes a token, it checks if `token.session_version === redis.get(key)`. If Redis key has expired from cache, the API re-reads the authoritative version from PostgreSQL and repopulates Redis.
- **Fail-Closed Policy (ADR 0008):** If Redis is unreachable:
  - All write operations (POST, PUT, PATCH, DELETE) and sensitive account operations fail immediately with `503 SERVICE_UNAVAILABLE`.
  - Read-only browsing may temporarily continue on an explicit whitelist using token signature and expiry verification only (bounded to 15-minute token lifespan).

### 6.2 BullMQ Worker Pipelines

The worker process (`apps/worker`) runs separately from `apps/api`:

1. `email-dispatch`: Receives tasks for verification emails, password resets, and security notices. Integrates with Resend API.
2. `outbox-relay`: Scheduled cron worker (every 10 seconds) polling unprocessed entries from `outbox_events` in PostgreSQL, dispatching them to BullMQ queues, and marking them `processed`.

---

## 7. Object Storage Abstraction (S3-Compatible)

To prevent routing heavy multipart binary payloads through the Node.js API process, all file uploads (profile avatars, post banner images, markdown attachments) follow a **pre-signed direct upload pattern**:

```mermaid
sequenceDiagram
    autonumber
    actor Client as Universal Client (Web/Desktop)
    participant API as NerdHub API
    participant S3 as S3-Compatible Store (Cloudflare R2)
    participant DB as PostgreSQL DB

    Client->>API: POST /api/v1/uploads/presign (fileType, size, purpose)
    API->>API: Validate file size (<= 5MB) & MIME type (image/png, image/jpeg, image/webp)
    API->>S3: Generate Pre-signed PUT URL with 5-minute expiry
    API-->>Client: 200 OK { uploadUrl, fileKey, publicUrl }
    Client->>S3: PUT [binary data] to uploadUrl
    S3-->>Client: 200 OK
    Client->>API: PATCH /api/v1/me/profile (avatarUrl: publicUrl)
    API->>DB: Update profile record
    API-->>Client: 200 OK { profile }
```

- **Storage Provider:** Cloudflare R2 (10 GB free storage tier, zero egress fees, full AWS S3 API compatibility).
- **Security:** Pre-signed URLs enforce strict `Content-Type` headers and expiration timestamps. The bucket does not permit public writes; reads are served through a Cloudflare CDN domain with caching.

---

## 8. Security & Trust Boundaries

### 8.1 Threat Model & Mitigations

| Threat Vector                                | Mitigation Strategy                                                                                                                                                                                              | Reference       |
| :------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------- |
| **Client-Side Role Tampering**               | Backend checks roles and permissions from database on every protected endpoint; client-provided roles are ignored.                                                                                               | AGENTS.md §5    |
| **XSS via User Markdown**                    | User-generated Markdown is parsed server-side and sanitized using strict allow-lists (`rehype-sanitize`). Raw `<script>` and `javascript:` URIs are stripped before saving and re-sanitized on client rendering. | Spec §11        |
| **Token Theft & Replay**                     | Refresh tokens stored as SHA-256 hashes. Replay of an already-consumed token immediately triggers catastrophic family revocation (all sessions for user family destroyed).                                       | ADR 0008        |
| **Brute Force & Credential Stuffing**        | Argon2id ($m=64\text{MB}, t=3, p=1$) with process semaphore (concurrency cap 4, queue depth 8). Distributed Redis sliding-window rate limiting on `/auth/login` and `/auth/register`.                            | ADR 0008        |
| **OAuth State / PKCE Hijack**                | Desktop uses custom URI `nerdhub://auth/callback` paired with high-entropy PKCE verifier kept in process memory. Completion codes are single-use with 60-second TTL.                                             | ADR 0008        |
| **Denial of Service via Unbounded Payloads** | Fastify/Express body parsers capped at 100 KB for JSON. Multipart binary uploads bypass API via pre-signed S3 URLs.                                                                                              | API Conventions |

---

## 9. Architectural Verification & Quality Gates

Every code change implementing this architecture must satisfy four non-negotiable verification gates:

1. **Contracts Consistency:** Any new endpoint must have a Zod contract in `packages/contracts` with full test coverage before implementation in `apps/api`.
2. **Typecheck & Lint Cleanliness:** `pnpm turbo run typecheck lint` must exit with 0 errors across all packages.
3. **Automated Test Coverage:**
   - Domain logic and services: Unit tested with Jest/Vitest.
   - Database mutations: Integration tested against real PostgreSQL test instance.
   - Protected endpoints: Tested with both valid and invalid authentication/authorization tokens.
4. **Performance Bounds:** Native Argon2id hashing operations must strictly adhere to the semaphore limit to prevent threadpool starvation.
