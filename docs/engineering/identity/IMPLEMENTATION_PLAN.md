# M1 Identity & Onboarding — Implementation Plan

> **Document Status:** PHASE 1 HUMAN ACCEPTED WITH CONDITIONS — PHASE 2 BLOCKED
> **Milestone:** M1 — Identity and Onboarding
> **Phase 1:** Database Schema & Cryptographic Foundation — HUMAN ACCEPTED WITH CONDITIONS (2026-11-11)
> **Phase 2:** Sessions & JWT — BLOCKED pending explicit human authorization
> **Prerequisites:** Project owner approval of Decisions M1-P-01 through M1-P-04 (ACCEPTED 2026-11-10); ADR 0008 marked Accepted (2026-11-10). Both prerequisites satisfied.
> **Last Updated:** 2026-11-11

Phase 1 acceptance and its non-blocking follow-up conditions are recorded in [Project Status](../PROJECT_STATUS.md). Acceptance of Phase 1 does not authorize Phase 2.

---

## 1. Execution Philosophy

Implementation for Milestone M1 must proceed in five strictly sequenced, test-driven phases. Each phase establishes a verified security boundary before the next phase builds upon it.

```mermaid
flowchart LR
    P1["Phase 1<br/>Database & Crypto"] --> P2["Phase 2<br/>Sessions & JWT"]
    P2 --> P3["Phase 3<br/>OAuth & Transport"]
    P3 --> P4["Phase 4<br/>Profiles & Onboarding"]
    P4 --> P5["Phase 5<br/>Email & Rate Limits"]
```

---

## 2. Phased Implementation Roadmap

### Phase 1: Database Schema & Cryptographic Foundation — COMPLETE

1. **Prisma Migration:**
   - Defined M1 models in `prisma/schema.prisma` (`User`, `PasswordCredential`, `OAuthAccount`, `Session`, `AuthToken`, `Profile`, `OnboardingProgress`, `InterestCatalog`, `UserInterest`, `SecurityEvent`, `OutboxEvent`).
   - Generated and applied migration: `0002_m1_identity_foundation`.
   - All M1 models include UUID primary keys, TIMESTAMPTZ timestamps, and proper foreign key constraints with ON DELETE CASCADE.
   - Refresh tokens stored as SHA-256 digests (never plaintext).
   - All required indexes created (session userId, OAuth userId, auth_tokens userId+purpose, security_events userId+createdAt, outbox_events status+createdAt, user_interests interestId).
   - Handle column has CHECK constraint for `^[a-z0-9_]{3,30}$` pattern.
   - Migration verified against empty PostgreSQL database via Docker.

2. **Cryptographic Service:**
   - Implemented `CryptoService` in `apps/api/src/identity/crypto.service.ts`.
   - Argon2id password hashing (memory 64 MiB, iterations 3, parallelism 1) with application-level concurrency semaphore (cap 4, queue depth 8, timeout 5s).
   - Semaphore slot held for entire native operation lifetime; caller timeout does not release slot early.
   - 256-bit CSPRNG token generation, SHA-256 digest storage, constant-time comparison.
   - Graceful shutdown: pending waiters rejected, no new work admitted, in-flight operations allowed to complete.
   - Comprehensive unit tests including concurrency, timeout, shutdown lifecycle, and benchmark.

3. **Validation & Contracts:**
   - Defined shared Zod schemas in `packages/contracts/src/identity/`.
   - Email: trimmed and lowercased before validation.
   - Password: NIST SP 800-63B length policy (min 12, max 128).
   - Handle: normalized lowercase ASCII `^[a-z0-9_]{3,30}$`, reserved names rejected.
   - All schemas have comprehensive unit tests.

### Phase 2: Session Management & Access Guards — BLOCKED

Do not begin this phase until the human maintainer explicitly authorizes it.

1. **Session Service:**
   - Implement `SessionService` in `apps/api/src/identity/session.service.ts`.
   - Implement atomic refresh rotation with `SELECT FOR UPDATE` and token family reuse detection.
   - Implement 30-second idempotency response cache for token refresh.
   - Configure Redis session-version invalidation for bounded JWT revocation.
2. **NestJS Guards & Passport:**
   - Implement `JwtAuthGuard` checking signature, expiration, and Redis `session_version`.
   - Implement client-side single-flight refresh mutex in `packages/api-client`.

### Phase 3: Desktop OAuth & Deep-Link Transport

1. **OAuth Initiation & Callback:**
   - Implement `GET /api/v1/auth/oauth/:provider` with PKCE challenge generation.
   - Implement `GET /api/v1/auth/oauth/:provider/callback` with provider claim verification.
   - Implement one-time completion code generation (60s TTL).
2. **Collision State Machine:**
   - Implement `409 ACCOUNT_COLLISION` detection and password linking endpoint.
3. **Desktop Native Protocol:**
   - Configure Tauri deep-link plugin for `nerdhub://auth/callback`.
   - Implement desktop completion code exchange via `POST /api/v1/auth/oauth/complete`.

### Phase 4: Profiles & Onboarding State Machine

1. **Profiles Service:**
   - Implement handle validation (ASCII `[a-z0-9_]{3,30}`) and reserved word filtering.
   - Seed `interest_catalog` table with curated primary disciplines.
2. **Onboarding State Machine:**
   - Implement `OnboardingService` tracking progress steps (`PROFILE`, `INTERESTS`, `COMPLETED`).
   - Implement `GET /api/v1/me` and interest selection / skip endpoints.
   - Wire desktop shell to auto-route uncompleted onboarding states.

### Phase 5: Email Verification, Password Reset & Rate Limiting

1. **BullMQ Mailer Queue:**
   - Define email dispatch job processor in `apps/worker/src/queue/mailer.job.ts`.
   - Connect transactional email provider adapter.
2. **Distributed Abuse Controls:**
   - Implement Redis sliding-window rate limit guard for login, registration, and verification resend.
   - Implement enumeration-resistant responses and audit logging to `security_events`.
3. **Full Security Audit & Verification:**
   - Execute test pyramid (unit, integration, load, security).
   - Verify zero compiler warnings, zero lint errors, and 100% acceptance criteria pass rate.
