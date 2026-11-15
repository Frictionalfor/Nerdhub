# NerdHub MVP — Multi-Agent Engineering Handoff Protocol

> **Status:** Active Operational Protocol & Work Authorization (2026-11-11)  
> **Author:** Antigravity (Agy) — Principal Software Architect, Application Security Engineer  
> **Primary Implementer:** Kilo  
> **Repository:** `Frictionalfor/Nerdhub`  
> **Baseline Commit:** `86cebc4` (`feat(identity): complete M1 phase 1 identity foundation`)

---

## 1. Division of Labor & Roles

Per [`AGENTS.md`](file:///home/frictional/Projects/Nerdhub/AGENTS.md) and [`docs/engineering/AI_AGENT_WORKFLOW.md`](file:///home/frictional/Projects/Nerdhub/docs/engineering/AI_AGENT_WORKFLOW.md), task boundaries and agent ownership are strictly defined:

```mermaid
flowchart LR
    subgraph AntigravityLead["Antigravity (Agy)"]
        Architect["System Architecture<br/>& Threat Modeling"]
        TaskSpec["Task Breakdown<br/>& Specifications"]
        ReviewGate["Independent Review<br/>& Security Gatekeeping"]
        CommitOwner["Git Local Commits<br/>(Author: Swanand Gajkeshwar)"]
    end

    subgraph KiloImplementer["Kilo (Implementer)"]
        WriteCode["Feature Code Implementation<br/>(Apps, Packages, DB)"]
        WriteTests["Unit & Integration Tests<br/>(Jest / Vitest)"]
        RunChecks["Local Validation<br/>(Lint, Typecheck, Build)"]
        ReportOut["Implementation Report<br/>with Captured Evidence"]
    end

    TaskSpec -->|Work Order Assignment| WriteCode
    WriteCode --> WriteTests
    WriteTests --> RunChecks
    RunChecks --> ReportOut
    ReportOut -->|Handoff for Audit| ReviewGate
    ReviewGate -->|Verified Pass| CommitOwner
    ReviewGate -->|Findings / Rejection| WriteCode
```

### 1.1 Role Definitions

- **Antigravity (Agy):** Technical Lead, Principal Software Architect, Application Security Engineer, Documentation Owner, and Git Gatekeeper. Agy designs schemas, defines work orders, conducts independent code and security reviews, verifies evidence, and performs repository commits once gates pass.
- **Kilo:** Primary Implementation Engineer. Kilo writes feature source code, implements database migrations, authors unit and integration test suites, executes local verification commands, and delivers structured implementation reports.
- **Codex / Copilot:** Architecture advisory and bounded inline assistance when explicitly assigned. Does not perform concurrent edits on active Kilo tasks.

---

## 2. Mandatory Rules of Engagement

1. **Strict File Ownership:** Only **one** agent may modify files at a time. Agy and Kilo must never edit the same files concurrently.
2. **No Mock Claims:** Kilo must never claim a test passed, a benchmark finished, or a migration succeeded without running the actual commands and pasting the real terminal output.
3. **No Unsanctioned Architecture Shifts:** Microservices, GraphQL, Kafka, or changes to accepted ADRs (ADR 0001 through 0008) are strictly prohibited.
4. **No Direct Pushing:** Agents must never execute `git push` to remote GitHub repositories without explicit, real-time maintainer approval.
5. **Git Identity Attribution:** All commits must use the maintainer's authorized Git identity:
   `Swanand Gajkeshwar <swanand2008.08@gmail.com>`. Co-author trailers are added only for material contributions by verified identities.

---

## 3. Work Order Execution Lifecycle

Every task follows a strict 5-stage lifecycle:

```mermaid
sequenceDiagram
    autonumber
    participant Agy as Antigravity (Architect)
    participant Kilo as Kilo (Implementer)
    participant Repo as Repository / Git Tree

    Agy->>Kilo: Issue Work Order (e.g. TASK-M1-P2-01)
    Note over Kilo: 1. Read spec & inspect tree<br/>2. Write code & tests<br/>3. Run local checks
    Kilo->>Repo: Edit source files & test suites
    Kilo->>Kilo: Run pnpm format:check, typecheck, lint, test
    Kilo->>Agy: Submit Implementation Report (with exact logs)
    Note over Agy: 1. Independent diff inspection<br/>2. Re-run tests & edge cases<br/>3. Verify security invariants
    alt Verification Fails (Findings Found)
        Agy->>Kilo: Return Remediation Work Order (Findings F1..Fn)
    else Verification Passes
        Agy->>Repo: Stage changes & create Git commit
        Agy->>Kilo: Issue Next Work Order
    end
```

---

## 4. Immediate Work Assignment: First Three Kilo Tasks

Kilo is authorized to execute the following three dependency-ordered tasks sequentially.

---

### Task 1: `TASK-M1-P2-01` — SessionService & Refresh Token Rotation with Replay Detection

- **Package:** `apps/api`
- **Goal:** Build the backend-authoritative session family and refresh-token rotation service adhering to ADR 0008 and M1 product decisions.
- **Implementation Requirements:**
  1. Create [`apps/api/src/identity/session.service.ts`](file:///home/frictional/Projects/Nerdhub/apps/api/src/identity/session.service.ts).
  2. Implement `createSession(userId: string, metadata: { userAgent?: string; ipAddress?: string })`:
     - Generates 256-bit CSPRNG refresh token using `crypto.randomBytes(32).toString('base64url')`.
     - Computes SHA-256 hash using `crypto.createHash('sha256')`.
     - Enforces deterministic 5-session maximum per user: within the same PostgreSQL transaction, if user has $\ge 5$ active sessions, evicts the oldest session (`createdAt` ASC, `id` UUID tie-break).
     - Persists record into `sessions` table (`familyId = gen_random_uuid()`, `refreshTokenHash`, `sessionVersion = 1`, `expiresAt = now + 30d`, `absoluteExpiresAt = now + 90d`).
     - Returns `{ rawRefreshToken, session }`.
  3. Implement `rotateSession(rawRefreshToken: string, idempotencyKey?: string)`:
     - Computes SHA-256 hash of incoming token.
     - Runs inside a PostgreSQL transaction using `prisma.$queryRaw` or transactional `findUnique` with row lock `SELECT * FROM sessions WHERE refresh_token_hash = ... FOR UPDATE`.
     - **Catastrophic Replay Detection:** If token hash is not found in active sessions, searches `sessions` for `familyId` where that token was previously used. If found:
       - Immediately revokes **all** active sessions belonging to that `familyId` (`revokedAt = now()`, `revocationReason = 'REPLAY_DETECTED'`).
       - Writes `SECURITY_EVENT` with `eventType = 'SESSION_REPLAY_ATTACK'`.
       - Throws `401 TOKEN_REPLAY_REVOKED`.
     - **30s Idempotency Cache:** Check Redis key `idemp:refresh:{sha256(rawRefreshToken)}`.
       - If cached response exists:
         - Same token + same `idempotencyKey` -> Return cached response (decrypted via AES-256-GCM).
         - Same token + different `idempotencyKey` -> Treat as replay attack, revoke family.
     - If token is valid:
       - Generates new 256-bit refresh token and SHA-256 hash.
       - Updates existing session row with new hash, bumps `sessionVersion`, updates `lastUsedAt`.
       - Stores AES-256-GCM encrypted response in Redis with 30-second TTL.
       - Returns `{ rawRefreshToken: newRawToken, session: updatedSession }`.
- **Validation Commands:**
  ```bash
  pnpm --filter @nerdhub/api test apps/api/src/identity/session.service.test.ts
  ```
- **Handoff Evidence Required:** Real terminal output showing all unit and integration tests passing against PostgreSQL test container.

---

### Task 2: `TASK-M1-P2-02` — Redis Session Versioning & Fail-Closed Guard

- **Package:** `apps/api`
- **Dependencies:** `TASK-M1-P2-01`
- **Goal:** Implement the session version cache in Redis and the NestJS guard that invalidates tokens and enforces the fail-closed outage rule.
- **Implementation Requirements:**
  1. Create [`apps/api/src/identity/redis-session.service.ts`](file:///home/frictional/Projects/Nerdhub/apps/api/src/identity/redis-session.service.ts):
     - `setSessionVersion(userId: string, familyId: string, version: number)`: Caches in Redis key `session:{userId}:{familyId}` with 15-minute TTL.
     - `getSessionVersion(userId: string, familyId: string)`: Reads version from Redis. If Redis key missing, falls back to querying `sessions` in PostgreSQL and repopulates Redis.
     - `revokeSession(userId: string, familyId: string)`: Deletes key from Redis and sets `revokedAt = now()` in PostgreSQL.
  2. Create [`apps/api/src/identity/guards/session-version.guard.ts`](file:///home/frictional/Projects/Nerdhub/apps/api/src/identity/guards/session-version.guard.ts):
     - Checks `decodedToken.session_version === cachedVersion`.
     - If version mismatch: throws `401 SESSION_REVOKED`.
     - **Fail-Closed Outage Behavior:** If Redis connection is unreachable:
       - On `POST`, `PUT`, `PATCH`, `DELETE` requests: throws `503 SERVICE_UNAVAILABLE` immediately.
       - On whitelisted `GET` requests (`/health`, `/topics`): logs alert and permits verification based on unexpired JWT signature only.
- **Validation Commands:**
  ```bash
  pnpm --filter @nerdhub/api test apps/api/src/identity/guards/session-version.guard.test.ts
  ```
- **Handoff Evidence Required:** Test output verifying session revocation within 15 minutes, and simulated Redis outage demonstrating write-rejection and read-whitelist fallback.

---

### Task 3: `TASK-M1-P2-03` — Access Token JWT Verification & Client Single-Flight Mutex

- **Package:** `apps/api`, `packages/api-client`, `packages/contracts`
- **Dependencies:** `TASK-M1-P2-01`, `TASK-M1-P2-02`
- **Goal:** Complete the authentication token lifecycle with short-lived JWTs and a client-side concurrency mutex.
- **Implementation Requirements:**
  1. Create [`apps/api/src/identity/token.service.ts`](file:///home/frictional/Projects/Nerdhub/apps/api/src/identity/token.service.ts):
     - `generateAccessToken(user: User, session: Session)`: Signs JWT with 15-minute expiry carrying `{ sub, email, handle, session_id, session_version, jti }`.
     - `verifyAccessToken(token: string)`: Verifies signature and claims.
  2. Create [`apps/api/src/identity/guards/jwt-auth.guard.ts`](file:///home/frictional/Projects/Nerdhub/apps/api/src/identity/guards/jwt-auth.guard.ts):
     - NestJS guard extracting `Bearer <token>` from `Authorization` header.
     - Attaches validated `req.user` context.
  3. Implement Single-Flight Mutex in [`packages/api-client/src/mutex.ts`](file:///home/frictional/Projects/Nerdhub/packages/api-client/src/mutex.ts):
     - When an API call returns `401 TOKEN_EXPIRED`, client intercepts the response.
     - If a refresh request is already pending, queues the second request behind the existing promise.
     - If no refresh request is pending, initiates `POST /api/v1/auth/refresh` with raw refresh token.
     - Once refreshed, replays all queued requests with the new access token.
     - If refresh fails, purges stored tokens and throws `401 AUTH_EXPIRED`.
- **Validation Commands:**
  ```bash
  pnpm --filter @nerdhub/api test
  pnpm --filter @nerdhub/api-client test
  pnpm turbo run typecheck lint
  ```
- **Handoff Evidence Required:** Test logs demonstrating 10 simultaneous expired requests coalescing into exactly 1 refresh call.

---

## 5. Handoff Checklist for Kilo

Before submitting any completed task to Antigravity for review, Kilo must verify and report:

- [ ] Current Git working tree inspected (`git status --short --branch`).
- [ ] No uncommitted files or unrelated modifications outside the task scope.
- [ ] TypeScript strict checks pass: `pnpm turbo run typecheck`.
- [ ] ESLint checks pass: `pnpm turbo run lint`.
- [ ] Unit & integration tests pass: `pnpm turbo run test`.
- [ ] Prettier formatting check passes: `pnpm format:check`.
- [ ] Implementation report prepared containing exact commands run, pass/fail status, security analysis, and affected file links.
