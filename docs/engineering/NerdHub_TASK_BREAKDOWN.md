# NerdHub MVP — Engineering Task Breakdown

> **Status:** Active Implementation Work Orders (2026-11-11)  
> **Author:** Antigravity (Agy) — Principal Software Architect  
> **Primary Implementer:** Kilo  
> **Repository:** `Frictionalfor/Nerdhub`  
> **Baseline Commit:** `86cebc4`

---

## Overview

This document defines the atomic, dependency-ordered engineering work orders for building the NerdHub MVP. Each task is a self-contained vertical slice containing complete file references, acceptance criteria, test mandates, and security guardrails.

Tasks must be executed in order. Do not start a task before all its listed dependencies are marked `COMPLETE` and verified by Antigravity.

---

## Phase 1: Milestone M1 Completion (Identity & Onboarding)

### TASK-M1-P2-01: SessionService & Refresh Token Rotation with Replay Detection

- **Package:** `apps/api`
- **Dependencies:** None (builds on M1 Phase 1 commit `86cebc4`)
- **Scope:** Implement the authoritative `SessionService` managing refresh token families, SHA-256 token hashing, database persistence in `sessions`, token rotation, and catastrophic replay revocation.
- **Key Files Affected:**
  - Create: `apps/api/src/identity/session.service.ts`
  - Create: `apps/api/src/identity/session.service.test.ts`
  - Modify: `apps/api/src/identity/identity.module.ts`
- **Contracts / Schemas:**
  - Uses `Session` model from Prisma schema.
  - Generates 256-bit CSPRNG refresh token string, stores SHA-256 digest in `refreshTokenHash`.
- **Acceptance Criteria:**
  1. `createSession(userId, metadata)` creates a new session family with `familyId = gen_random_uuid()` and 30-day sliding expiry (max 90-day absolute).
  2. Enforces deterministic eviction of oldest session when user exceeds 5 active sessions (`created_at` ASC, `id` UUID tie-break) in the same transaction.
  3. `rotateSession(rawRefreshToken, idempotencyKey)` uses `SELECT ... FOR UPDATE` row lock:
     - Hash matches active token: issues fresh refresh token, revokes previous token, updates hash.
     - Hash matches an already-revoked token in family: **Catastrophic Replay Detected** — revokes all active sessions for that user family immediately, logs security event `SESSION_REPLAY_ATTACK`.
  4. Caches rotation response in Redis under `idemp:refresh:{sha256(token)}` with 30s TTL encrypted with AES-256-GCM.
  5. Same token + same `Idempotency-Key` returns cached response without regenerating tokens.
  6. Same token + different `Idempotency-Key` triggers replay detection.
- **Required Tests:**
  - Unit test: Happy path creation and rotation.
  - Unit test: Max 5 session eviction logic.
  - Integration test: Concurrent rotation replay detection and complete family revocation.
  - Integration test: 30s idempotency replay matching.
- **Security Boundary:** Zero plaintext refresh tokens stored in DB or Redis. Database row lock prevents race-condition rotation splits.
- **Complexity:** High | **Est. Effort:** 1.5 days

---

### TASK-M1-P2-02: Redis Session Versioning & Fail-Closed Guard

- **Package:** `apps/api`
- **Dependencies:** `TASK-M1-P2-01`
- **Scope:** Implement Redis session version tracking and the NestJS `SessionVersionGuard` enforcing the fail-closed policy.
- **Key Files Affected:**
  - Create: `apps/api/src/identity/guards/session-version.guard.ts`
  - Create: `apps/api/src/identity/guards/session-version.guard.test.ts`
  - Create: `apps/api/src/identity/redis-session.service.ts`
  - Modify: `apps/api/src/identity/identity.module.ts`
- **Acceptance Criteria:**
  1. `RedisSessionService.setVersion(userId, familyId, version)` writes `session:{userId}:{familyId}` with 15-minute TTL.
  2. `RedisSessionService.bumpVersion(userId, familyId)` increments version and updates Redis atomically.
  3. `SessionVersionGuard` validates `token.session_version === cachedVersion`. If Redis key is missing, reads from DB and repopulates Redis.
  4. **Fail-Closed Rule:** If Redis is down, all write operations and sensitive account endpoints throw `503 SERVICE_UNAVAILABLE`. Read-only endpoints on explicit whitelist (`GET /api/v1/health`, `GET /api/v1/topics`) fall back to JWT signature/expiry with logged alert.
- **Required Tests:**
  - Unit test: Version bump and invalidation.
  - Unit test: Fail-closed exception thrown on write routes when Redis is down.
  - Unit test: Allowed read-only fallback when Redis is down.
- **Security Boundary:** Bounded 15-minute revocation window; fail-closed on service degradation.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M1-P2-03: Access Token JWT Verification & Client Single-Flight Mutex

- **Package:** `apps/api`, `packages/api-client`, `packages/contracts`
- **Dependencies:** `TASK-M1-P2-01`, `TASK-M1-P2-02`
- **Scope:** Wire JWT access token signing/verification in NestJS and implement the single-flight refresh mutex in `@nerdhub/api-client`.
- **Key Files Affected:**
  - Create: `apps/api/src/identity/token.service.ts`
  - Create: `apps/api/src/identity/guards/jwt-auth.guard.ts`
  - Modify: `packages/api-client/src/client.ts`
  - Create: `packages/api-client/src/mutex.ts`
  - Create: `packages/api-client/src/mutex.test.ts`
- **Contracts / Schemas:**
  - Access token payload: `{ sub: string, email: string, handle?: string, session_id: string, session_version: number, jti: string, exp: number }`.
- **Acceptance Criteria:**
  1. `TokenService.generateAccessToken(user, session)` signs JWT with 15-minute lifespan.
  2. `JwtAuthGuard` extracts token from `Authorization: Bearer <token>`, verifies signature and claims, and attaches `req.user`.
  3. `@nerdhub/api-client` intercepts `401 TOKEN_EXPIRED`, queues all parallel HTTP calls behind a single pending refresh promise, refreshes tokens via `/api/v1/auth/refresh`, and replays queued requests with the new token.
  4. If refresh fails, clears client tokens and rejects all queued requests.
- **Required Tests:**
  - API unit tests: JWT signing, verification, and expired token rejection.
  - Client unit test: 10 concurrent requests during token expiry trigger exactly ONE refresh request.
- **Security Boundary:** Access tokens live in client memory only; refresh mutex eliminates false replay triggers.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M1-P3-01: OAuth Providers Integration (GitHub & Google) & Web/Desktop Redirects

- **Package:** `apps/api`, `packages/contracts`
- **Dependencies:** `TASK-M1-P2-03`
- **Scope:** Implement federated OAuth 2.0 / OIDC login flows for GitHub and Google with dual support for browser redirects and desktop custom URI schemes.
- **Key Files Affected:**
  - Create: `apps/api/src/identity/oauth.service.ts`
  - Create: `apps/api/src/identity/oauth.controller.ts`
  - Create: `apps/api/src/identity/oauth.controller.test.ts`
  - Modify: `packages/contracts/src/identity/auth.schema.ts`
- **Acceptance Criteria:**
  1. `GET /api/v1/auth/oauth/:provider`: Generates state, stores in Redis with 10-minute TTL, returns redirect URL.
  2. `GET /api/v1/auth/oauth/:provider/callback`: Exchanges provider authorization code for tokens, validates OIDC `id_token` or fetches user profile from provider API.
  3. Enforces **M1-P-02 Owner Decision**:
     - Only auto-provisions if provider provides verified email.
     - Maps by (provider, providerSubject).
     - If email already exists under a password account, returns `409 ACCOUNT_COLLISION` with link instructions.
  4. For desktop clients, exchanges provider code for a single-use 60s completion code, redirects to `nerdhub://auth/callback?code=...`.
  5. `POST /api/v1/auth/oauth/complete`: Exchanges completion code + PKCE verifier for session tokens.
- **Required Tests:**
  - Unit test: Mocked GitHub and Google OAuth token exchange.
  - Unit test: Account collision rejection on unlinked matching email.
  - Unit test: Desktop completion code single-use expiry.
- **Security Boundary:** Provider client secrets never exposed to renderer; PKCE verifier prevents URI scheme interception.
- **Complexity:** High | **Est. Effort:** 2 days

---

### TASK-M1-P4-01: Profile Management & Handle Verification API

- **Package:** `apps/api`, `packages/contracts`, `packages/api-client`
- **Dependencies:** `TASK-M1-P2-03`
- **Scope:** Implement profile retrieval, handle availability check, and profile update endpoints.
- **Key Files Affected:**
  - Create: `apps/api/src/user/user.module.ts`
  - Create: `apps/api/src/user/user.service.ts`
  - Create: `apps/api/src/user/user.controller.ts`
  - Create: `packages/contracts/src/user/profile.schema.ts`
- **Acceptance Criteria:**
  1. `GET /api/v1/me`: Returns authenticated user's id, email, emailVerified, profile, and onboarding status.
  2. `GET /api/v1/users/check-handle?handle=foo`: Checks regex `^[a-z0-9_]{3,30}$`, reserved word list, and database uniqueness; returns `{ available: boolean }`.
  3. `PATCH /api/v1/me/profile`: Updates displayName, bio, and avatarUrl. Handle is immutable once set during M1.
- **Required Tests:**
  - Controller and service tests covering handle format rules, case normalization, and reserved word rejection.
- **Security Boundary:** Profile editing strictly scoped to authenticated user ID from JWT; no cross-user editing.
- **Complexity:** Low | **Est. Effort:** 0.5 day

---

### TASK-M1-P4-02: Onboarding State Machine & Interest Catalog API

- **Package:** `apps/api`, `packages/contracts`
- **Dependencies:** `TASK-M1-P4-01`
- **Scope:** Server-authoritative onboarding state progression and interest catalog selection.
- **Key Files Affected:**
  - Create: `apps/api/src/user/onboarding.service.ts`
  - Create: `apps/api/src/user/onboarding.controller.ts`
  - Create: `apps/api/src/user/onboarding.test.ts`
- **Acceptance Criteria:**
  1. `GET /api/v1/interests`: Returns curated list of interests grouped by category.
  2. `POST /api/v1/onboarding/step`: Advances onboarding step (`PROFILE` -> `INTERESTS` -> `COMPLETED`).
  3. `POST /api/v1/onboarding/interests`: Saves array of interest IDs into `user_interests` join table (requires $\ge 3$ interests to complete step).
  4. On completion, sets `onboarding_progress.completed = true` and `users.status = 'active'`.
- **Required Tests:**
  - State machine transition tests; validation requiring minimum 3 interests.
- **Security Boundary:** State machine is strictly server-authoritative; client cannot jump steps.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M1-P5-01: Outbox Relay & BullMQ Email Worker

- **Package:** `apps/worker`, `apps/api`
- **Dependencies:** `TASK-M1-P2-01`
- **Scope:** Reliable outbox event processing and background transactional email dispatch.
- **Key Files Affected:**
  - Create: `apps/api/src/common/outbox/outbox.service.ts`
  - Create: `apps/worker/src/processors/email.processor.ts`
  - Create: `apps/worker/src/processors/outbox.processor.ts`
  - Modify: `apps/worker/src/main.ts`
- **Acceptance Criteria:**
  1. `OutboxService.createEvent(tx, type, payload)` inserts into `outbox_events` in the same PostgreSQL transaction as registration or password reset.
  2. BullMQ job `outbox-relay` runs every 10 seconds, selects unprocessed outbox events, enqueues them to `email-dispatch`, and marks them `processed`.
  3. `EmailProcessor` dequeues jobs and dispatches via Resend API (or console logger in test/development mode).
  4. Failed emails retry 3 times with exponential backoff before being marked failed.
- **Required Tests:**
  - Outbox transaction atomicity test; email processor retry and delivery test.
- **Security Boundary:** Email templates contain hashed/expiring action tokens only; no passwords or secrets.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M1-P5-02: Distributed Redis Rate Limiting Guard

- **Package:** `apps/api`
- **Dependencies:** `TASK-M1-P2-02`
- **Scope:** Protect authentication and public endpoints from abuse and brute-force attacks.
- **Key Files Affected:**
  - Create: `apps/api/src/common/guards/rate-limit.guard.ts`
  - Create: `apps/api/src/common/guards/rate-limit.guard.test.ts`
- **Acceptance Criteria:**
  1. Implements Redis sliding-window counter using `ZADD`, `ZREMRANGEBYSCORE`, and `ZCARD`.
  2. Applies strict limits:
     - `/auth/login`: 5 attempts per 15 minutes per IP/email.
     - `/auth/register`: 3 attempts per hour per IP.
     - `/auth/password-reset/request`: 3 attempts per hour per IP/email.
  3. Returns `429 TOO_MANY_REQUESTS` with standard headers: `Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`.
- **Required Tests:**
  - Rate limit trigger test; sliding window expiry test; header validation test.
- **Security Boundary:** Defends against credential stuffing and DoS attacks.
- **Complexity:** Medium | **Est. Effort:** 0.5 day

---

## Phase 2: Topics Taxonomy & Discovery

### TASK-M2-TOPIC-01: Topic Taxonomy Prisma Schema & Curated Seed Migration

- **Package:** `apps/api`, `prisma`
- **Dependencies:** All Phase 1 tasks
- **Scope:** Define database models for topics, parent-child hierarchies, and topic follows, and generate a verified migration.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261112000000_topics_taxonomy/migration.sql`
  - Create: `prisma/seeds/topics.seed.ts`
- **Schema Specification:**
  - Table `topics`: `id` (UUID PK), `slug` (`citext` UK), `name` (text), `description` (text), `iconUrl` (text nullable), `category` (text), `parentTopicId` (UUID FK self-reference nullable), `followerCount` (int default 0), `postCount` (int default 0), `isCurated` (boolean default false), `createdAt`, `updatedAt`.
  - Table `topic_follows`: `userId` (UUID FK), `topicId` (UUID FK), `createdAt`. Primary key `(userId, topicId)`.
- **Acceptance Criteria:**
  1. Migration applies cleanly to PostgreSQL with zero warnings.
  2. Seed script populates initial 25+ curated topics (e.g. `computer-science`, `quantum-computing`, `pure-mathematics`, `astrophysics`, `neuroscience`, `synthetic-biology`, `philosophy-of-mind`, `robotics`, `digital-art`).
- **Required Tests:**
  - Migration idempotency test; foreign key cascade check.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M2-TOPIC-02: Topic Management API & Follow/Unfollow Operations

- **Package:** `apps/api`, `packages/contracts`, `packages/api-client`
- **Dependencies:** `TASK-M2-TOPIC-01`
- **Scope:** Implement REST endpoints for browsing topics and toggling topic subscriptions.
- **Key Files Affected:**
  - Create: `apps/api/src/topic/topic.module.ts`
  - Create: `apps/api/src/topic/topic.service.ts`
  - Create: `apps/api/src/topic/topic.controller.ts`
  - Create: `packages/contracts/src/topic/topic.schema.ts`
- **Acceptance Criteria:**
  1. `GET /api/v1/topics`: Paginated list of topics with optional `category` filter and search query.
  2. `GET /api/v1/topics/:slug`: Topic details, sub-topics, rules, and follower count.
  3. `POST /api/v1/topics/:slug/follow`: Authenticated endpoint; creates `topic_follows` record and transactionally increments `topics.followerCount`. Idempotent (ignoring duplicate follow).
  4. `DELETE /api/v1/topics/:slug/follow`: Authenticated endpoint; deletes `topic_follows` record and transactionally decrements `topics.followerCount`.
- **Required Tests:**
  - Topic listing, follow/unfollow concurrency test, counter consistency test.
- **Security Boundary:** Follow state strictly associated with authenticated user ID.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

## Phase 3: Discussions & Posts Publishing

### TASK-M2-POST-01: Post Domain Schema & Markdown Sanitization Engine

- **Package:** `apps/api`, `prisma`, `packages/contracts`
- **Dependencies:** `TASK-M2-TOPIC-02`
- **Scope:** Define post persistence models and build the server-side markdown parsing and sanitization engine.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261113000000_posts_foundation/migration.sql`
  - Create: `apps/api/src/post/markdown.service.ts`
  - Create: `apps/api/src/post/markdown.service.test.ts`
- **Schema Specification:**
  - Table `posts`: `id` (UUID PK), `authorId` (UUID FK users), `topicId` (UUID FK topics), `type` (`DISCUSSION`, `QUESTION`, `IDEA`, `BLOG`), `title` (varchar 200), `slug` (varchar 250 UK), `summary` (varchar 500), `content` (text), `status` (`DRAFT`, `PUBLISHED`, `ARCHIVED`, `REMOVED`), `viewCount` (int default 0), `upvoteCount` (int default 0), `commentCount` (int default 0), `pinnedAt` (timestamptz nullable), `publishedAt` (timestamptz nullable), `createdAt`, `updatedAt`.
  - Table `post_tags`: `postId` (UUID FK posts), `tag` (citext). PK `(postId, tag)`.
- **Acceptance Criteria:**
  1. Migration applies cleanly.
  2. `MarkdownService.sanitize(markdown)` strips `<script>`, inline `onclick`, `javascript:` protocols, unapproved iframes, and raw malicious HTML while preserving safe markdown formatting (bold, italics, code blocks, tables, math, safe links, safe images).
- **Required Tests:**
  - XSS injection vector test suite (evaluates OWASP XSS cheat sheet inputs).
- **Security Boundary:** Markdown is sanitized before database storage and never trusted blindly.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M2-POST-02: Post Authoring & CRUD API

- **Package:** `apps/api`, `packages/contracts`, `packages/api-client`
- **Dependencies:** `TASK-M2-POST-01`
- **Scope:** REST endpoints for creating, publishing, updating, and viewing posts.
- **Key Files Affected:**
  - Create: `apps/api/src/post/post.module.ts`
  - Create: `apps/api/src/post/post.service.ts`
  - Create: `apps/api/src/post/post.controller.ts`
  - Create: `packages/contracts/src/post/post.schema.ts`
- **Acceptance Criteria:**
  1. `POST /api/v1/posts`: Creates a new post. Enforces **M1-P-01**: user must have `emailVerified === true`. Generates unique URL slug from title.
  2. `GET /api/v1/posts/:slugOrId`: Returns post details with author public profile, topic info, and tags. Increments `viewCount` asynchronously.
  3. `PATCH /api/v1/posts/:id`: Updates title, content, or tags. Throws `403 FORBIDDEN` if caller is not the author.
  4. `DELETE /api/v1/posts/:id`: Soft-deletes post (`status = 'REMOVED'`). Only author or user with role `MODERATOR`/`ADMIN` may delete.
- **Required Tests:**
  - Verified email guard test on create; author-only authorization test on update/delete; slug generation test.
- **Security Boundary:** Author identity taken from JWT token, never from request body.
- **Complexity:** High | **Est. Effort:** 1.5 days

---

## Phase 4: Threaded Comments & Discussions

### TASK-M2-COMMENT-01: Threaded Comment Schema & Hierarchy Management

- **Package:** `apps/api`, `prisma`
- **Dependencies:** `TASK-M2-POST-02`
- **Scope:** Database schema and recursive tree building for comments under posts.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261114000000_comments_foundation/migration.sql`
  - Create: `apps/api/src/comment/comment.service.ts`
- **Schema Specification:**
  - Table `comments`: `id` (UUID PK), `postId` (UUID FK posts), `authorId` (UUID FK users), `parentCommentId` (UUID FK comments self-reference nullable), `content` (text), `depth` (int default 0), `upvoteCount` (int default 0), `replyCount` (int default 0), `isDeleted` (boolean default false), `createdAt`, `updatedAt`.
- **Acceptance Criteria:**
  1. Schema migration applies cleanly with self-referential foreign key and cascade rules.
  2. `depth` counter automatically calculated based on parent: top-level comments have `depth = 0`; replies have `depth = parent.depth + 1`.
  3. Enforces maximum depth constraint: replies beyond `depth = 5` are capped or rejected to prevent excessive nesting.
- **Required Tests:**
  - Depth calculation tests; maximum depth limit enforcement.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M2-COMMENT-02: Comment CRUD & Soft-Delete API

- **Package:** `apps/api`, `packages/contracts`, `packages/api-client`
- **Dependencies:** `TASK-M2-COMMENT-01`
- **Scope:** REST endpoints for creating replies, editing comments, and soft-deleting.
- **Key Files Affected:**
  - Create: `apps/api/src/comment/comment.controller.ts`
  - Create: `packages/contracts/src/comment/comment.schema.ts`
- **Acceptance Criteria:**
  1. `POST /api/v1/posts/:postId/comments`: Creates comment. Enforces email verification. Transactionally increments `posts.commentCount`.
  2. `GET /api/v1/posts/:postId/comments`: Returns nested comment tree with pagination.
  3. `PATCH /api/v1/comments/:id`: Edit comment content (author only, within 15 minutes of posting).
  4. `DELETE /api/v1/comments/:id`: Soft-delete: sets `isDeleted = true`, scrubs content to `"[deleted]"`. Child comments remain intact.
- **Required Tests:**
  - Tree construction test; soft-delete preservation test; post commentCount transactional update test.
- **Security Boundary:** Comment author strictly enforced via JWT; verified email enforced.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

## Phase 5: Social Graph & Interactions

### TASK-M2-SOCIAL-01: Transactional Reactions (Upvotes/Likes) API

- **Package:** `apps/api`, `prisma`, `packages/contracts`
- **Dependencies:** `TASK-M2-COMMENT-02`
- **Scope:** Atomic upvotes and reactions on posts and comments with concurrency safety.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261115000000_reactions_foundation/migration.sql`
  - Create: `apps/api/src/social/reaction.service.ts`
  - Create: `apps/api/src/social/reaction.controller.ts`
- **Schema Specification:**
  - Table `reactions`: `id` (UUID PK), `userId` (UUID FK users), `targetType` (`POST`, `COMMENT`), `targetId` (UUID), `reactionType` (`UPVOTE`, `HEART`, `CELEBRATE`), `createdAt`. Unique constraint on `(userId, targetType, targetId)`.
- **Acceptance Criteria:**
  1. `POST /api/v1/reactions`: Toggles reaction:
     - If not reacted: inserts reaction and atomically increments `upvoteCount` on target.
     - If already reacted with same type: removes reaction and atomically decrements `upvoteCount`.
  2. Executed in a PostgreSQL database transaction to prevent counter drift.
  3. Requires verified email.
- **Required Tests:**
  - Concurrent upvote integration test verifying that 50 simultaneous votes result in exactly correct counter value.
- **Security Boundary:** Author cannot manipulate counter column directly.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M2-SOCIAL-02: User Bookmarks API

- **Package:** `apps/api`, `prisma`, `packages/contracts`
- **Dependencies:** `TASK-M2-SOCIAL-01`
- **Scope:** Save and retrieve private bookmarked posts.
- **Key Files Affected:**
  - Create: `apps/api/src/social/bookmark.service.ts`
  - Create: `apps/api/src/social/bookmark.controller.ts`
- **Acceptance Criteria:**
  1. `POST /api/v1/bookmarks`: Adds post to authenticated user's bookmarks.
  2. `DELETE /api/v1/bookmarks/:postId`: Removes post from bookmarks.
  3. `GET /api/v1/me/bookmarks`: Returns paginated list of posts bookmarked by the caller.
- **Required Tests:**
  - User isolation test (User A cannot view User B's bookmarks).
- **Security Boundary:** Bookmarks are strictly private to the owner.
- **Complexity:** Low | **Est. Effort:** 0.5 day

---

## Phase 6: Discovery, Feeds & PostgreSQL Full-Text Search

### TASK-M2-FEED-01: Chronological & Trending Discovery Feeds API

- **Package:** `apps/api`, `packages/contracts`
- **Dependencies:** `TASK-M2-SOCIAL-02`
- **Scope:** Implement high-performance feeds for content discovery.
- **Key Files Affected:**
  - Create: `apps/api/src/feed/feed.module.ts`
  - Create: `apps/api/src/feed/feed.service.ts`
  - Create: `apps/api/src/feed/feed.controller.ts`
- **Acceptance Criteria:**
  1. `GET /api/v1/feed/latest`: Chronological stream of published posts ordered by `publishedAt` DESC with cursor pagination.
  2. `GET /api/v1/feed/following`: Personalized feed returning posts from topics followed by the authenticated user.
  3. `GET /api/v1/feed/trending`: Hot algorithm ranking posts by activity and freshness using SQL expression:
     $$\text{Score} = \frac{\text{upvoteCount} + \text{commentCount} \times 2}{(\text{EXTRACT(EPOCH FROM (NOW() - publishedAt))}/3600 + 2)^{1.5}}$$
- **Required Tests:**
  - Cursor pagination stability test; feed ranking test.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-M2-SEARCH-01: PostgreSQL GIN Full-Text Search Engine

- **Package:** `apps/api`, `prisma`
- **Dependencies:** `TASK-M2-FEED-01`
- **Scope:** Native PostgreSQL full-text search engine over posts and topics.
- **Key Files Affected:**
  - Create: `prisma/migrations/20261116000000_full_text_search/migration.sql`
  - Create: `apps/api/src/search/search.module.ts`
  - Create: `apps/api/src/search/search.service.ts`
  - Create: `apps/api/src/search/search.controller.ts`
- **Acceptance Criteria:**
  1. Migration adds generated `tsvector` columns on `posts` (`title`, `summary`, `content`) and `topics` (`name`, `description`) with GIN indexes.
  2. `GET /api/v1/search?q={query}`: Uses `websearch_to_tsquery('english', :q)` and ranks results with `ts_rank_cd()`.
  3. Supports filtering by topic, post type, and date range.
- **Required Tests:**
  - Search relevance test; special character query escaping test.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

## Phase 7: In-App Notifications & Audit Events

### TASK-M5-NOTIF-01: Notification Domain & Real-Time Polling/SSE Endpoint

- **Package:** `apps/api`, `prisma`, `packages/contracts`
- **Dependencies:** `TASK-M2-COMMENT-02`, `TASK-M2-SOCIAL-01`
- **Scope:** In-app notification creation, badge counters, and real-time updates.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261117000000_notifications/migration.sql`
  - Create: `apps/api/src/notification/notification.service.ts`
  - Create: `apps/api/src/notification/notification.controller.ts`
- **Acceptance Criteria:**
  1. Triggers asynchronous notification when a user's post receives a comment or upvote milestone.
  2. `GET /api/v1/notifications`: Paginated list of user notifications.
  3. `GET /api/v1/notifications/unread-count`: Lightweight fast count query.
  4. `POST /api/v1/notifications/mark-read`: Marks individual or all notifications read.
- **Required Tests:**
  - Asynchronous dispatch test; unread count accuracy test.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

## Phase 8: Moderation & Safety Controls

### TASK-M2-MOD-01: Content Reporting & Moderator Action Log API

- **Package:** `apps/api`, `prisma`, `packages/contracts`
- **Dependencies:** `TASK-M2-POST-02`, `TASK-M2-COMMENT-02`
- **Scope:** Abuse reporting pipeline and audit-logged moderation actions.
- **Key Files Affected:**
  - Modify: `prisma/schema.prisma`
  - Create: `prisma/migrations/20261118000000_moderation/migration.sql`
  - Create: `apps/api/src/moderation/moderation.service.ts`
  - Create: `apps/api/src/moderation/moderation.controller.ts`
- **Acceptance Criteria:**
  1. `POST /api/v1/reports`: Authenticated member reports post/comment/user with standard reason code.
  2. `GET /api/v1/moderation/reports`: Moderator-only queue (protected by `RolesGuard(['MODERATOR', 'ADMIN'])`).
  3. `POST /api/v1/moderation/actions`: Resolves report: hides content, warns user, or bans account. Writes immutable audit record to `moderator_actions`.
- **Required Tests:**
  - Non-moderator 403 rejection test; report resolution audit log test.
- **Security Boundary:** Strict RBAC enforcement; actions cannot be deleted or altered.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

## Phase 9: Unified Web + Desktop UI

### TASK-FE-SHELL-01: Universal Web & Desktop App Shell with React Router & Theme

- **Package:** `apps/desktop`
- **Dependencies:** `TASK-M1-P4-02`
- **Scope:** Modern responsive layout shell running seamlessly in both browser and Tauri desktop.
- **Key Files Affected:**
  - Modify: `apps/desktop/src/App.tsx`
  - Create: `apps/desktop/src/components/layout/Shell.tsx`
  - Create: `apps/desktop/src/components/layout/Sidebar.tsx`
  - Create: `apps/desktop/src/components/layout/Header.tsx`
  - Create: `apps/desktop/src/lib/platform/adapter.ts`
- **Acceptance Criteria:**
  1. Responsive layout with collapsible sidebar, navigation links, search input, and user profile badge.
  2. Dark/Light theme switching persisted in local storage.
  3. Uses standard browser history routing in web and relative asset paths for Tauri compatibility.
- **Required Tests:**
  - React testing library component render test; keyboard focus and accessibility test.
- **Complexity:** Medium | **Est. Effort:** 1 day

---

### TASK-FE-AUTH-01: Unified Authentication & Onboarding UI Flow

- **Package:** `apps/desktop`
- **Dependencies:** `TASK-FE-SHELL-01`, `TASK-M1-P3-01`
- **Scope:** Login, registration, password reset, and onboarding wizard modal/views.
- **Key Files Affected:**
  - Create: `apps/desktop/src/components/auth/AuthModal.tsx`
  - Create: `apps/desktop/src/components/auth/LoginForm.tsx`
  - Create: `apps/desktop/src/components/auth/RegisterForm.tsx`
  - Create: `apps/desktop/src/components/onboarding/OnboardingWizard.tsx`
- **Acceptance Criteria:**
  1. Accessible modal with tabbed Login / Register forms validating inputs via Zod schemas.
  2. OAuth buttons for GitHub and Google with automatic detection of web vs desktop redirect.
  3. Step-by-step onboarding wizard for handle selection, avatar upload, and interest tags.
- **Required Tests:**
  - Form validation error display test; submit handler test.
- **Complexity:** High | **Est. Effort:** 1.5 days

---

### TASK-FE-COMM-01: Feed, Topic Discovery, and Post Reader Views

- **Package:** `apps/desktop`
- **Dependencies:** `TASK-FE-SHELL-01`, `TASK-M2-FEED-01`, `TASK-M2-SEARCH-01`
- **Scope:** Community feed cards, topic browser, and post detail view.
- **Key Files Affected:**
  - Create: `apps/desktop/src/views/FeedView.tsx`
  - Create: `apps/desktop/src/views/TopicDetailView.tsx`
  - Create: `apps/desktop/src/views/PostDetailView.tsx`
  - Create: `apps/desktop/src/components/post/PostCard.tsx`
- **Acceptance Criteria:**
  1. Feed view with tabs (Trending, Latest, Following) and infinite scrolling / pagination.
  2. Topic detail view with topic header, follow button, and filtered posts.
  3. Post detail view rendering author information, tags, and view/upvote counters.
- **Required Tests:**
  - Component snapshot and interaction tests.
- **Complexity:** High | **Est. Effort:** 2 days

---

### TASK-FE-POST-01: Markdown Post & Comment Editor Components

- **Package:** `apps/desktop`
- **Dependencies:** `TASK-FE-COMM-01`, `TASK-M2-POST-02`, `TASK-M2-COMMENT-02`
- **Scope:** Rich markdown editor with live preview for creating posts and commenting.
- **Key Files Affected:**
  - Create: `apps/desktop/src/components/editor/MarkdownEditor.tsx`
  - Create: `apps/desktop/src/components/editor/CommentStream.tsx`
  - Create: `apps/desktop/src/components/editor/CommentItem.tsx`
- **Acceptance Criteria:**
  1. Editor with toolbar (bold, italic, code block, math, quote, link), live preview tab, and tag chips.
  2. Threaded comment list with reply buttons, depth indentation, and soft-deleted placeholders.
  3. Upvote/reaction buttons on posts and comments with optimistic UI updates.
- **Required Tests:**
  - Comment tree rendering test; optimistic vote update test.
- **Complexity:** High | **Est. Effort:** 1.5 days

---

## Phase 10: Production Staging & Deployment

### TASK-OPS-DOCKER-01: Production Multi-Stage Dockerfile & Container Staging

- **Package:** Monorepo root, `apps/api`, `apps/worker`
- **Dependencies:** All backend tasks
- **Scope:** Multi-stage Dockerfile packaging API and Worker services for production deployment.
- **Key Files Affected:**
  - Create: `Dockerfile`
  - Create: `.dockerignore`
  - Create: `docker-compose.prod.yml`
- **Acceptance Criteria:**
  1. Multi-stage build producing lean Node.js 22 production image ($\le 250\text{ MB}$).
  2. Separate targets for `api` and `worker`.
  3. Runs under non-root `node` user with verified health check command.
- **Required Tests:**
  - `docker build` succeeds; container starts and responds to `GET /api/v1/health`.
- **Complexity:** Medium | **Est. Effort:** 0.5 day

---

### TASK-OPS-DEPLOY-01: Cloudflare Pages & Managed Services Staging

- **Package:** Monorepo root, `apps/desktop`
- **Dependencies:** `TASK-OPS-DOCKER-01`, `TASK-FE-POST-01`
- **Scope:** Deploy web app to Cloudflare Pages and stage API against managed Postgres and Redis.
- **Key Files Affected:**
  - Create: `apps/desktop/public/_redirects`
  - Create: `.github/workflows/deploy.yml`
- **Acceptance Criteria:**
  1. Cloudflare Pages build succeeds (`pnpm --filter @nerdhub/desktop build`).
  2. SPA routing functions on hard reload on deep links via `_redirects`.
  3. API connected to remote PostgreSQL with SSL and Upstash Redis.
- **Required Tests:**
  - End-to-end user registration and post creation on live staging environment.
- **Complexity:** Medium | **Est. Effort:** 1 day
