# NerdHub MVP — Implementation Roadmap

> **Status:** Active Roadmap & Delivery Plan (2026-11-11)  
> **Author:** Antigravity (Agy) — Principal Software Architect  
> **Lead Implementation Engineer:** Kilo  
> **Reviewers:** Antigravity, Codex, Copilot  
> **Repository:** `Frictionalfor/Nerdhub`  
> **Baseline Commit:** `86cebc4` (`feat(identity): complete M1 phase 1 identity foundation`)

---

## 1. Executive Summary & Delivery Sequence

This roadmap establishes a dependency-ordered, risk-mitigated engineering sequence to take NerdHub from the verified **Milestone 1 Phase 1 Identity Foundation** to a complete, deployable, functional community platform.

In accordance with [`AGENTS.md`](file:///home/frictional/Projects/Nerdhub/AGENTS.md) and [`docs/ROADMAP.md`](file:///home/frictional/Projects/Nerdhub/docs/ROADMAP.md), we do not skip foundational security boundaries or build superficial prototypes. Each phase contains clear deliverables, strict verification criteria, and security guardrails.

```mermaid
flowchart TD
    Phase1["Phase 1: M1 Identity & Onboarding Completion<br/>(Sessions, JWT, OAuth, Onboarding, Email Worker)"]
    Phase2["Phase 2: Topics Taxonomy & Discovery<br/>(Curated Catalog, Topic Follows, Detail Endpoints)"]
    Phase3["Phase 3: Discussions & Posts Publishing<br/>(Markdown Sanitization, Post CRUD, Drafts, Tags)"]
    Phase4["Phase 4: Threaded Comments & Discussions<br/>(Hierarchical Comments, Soft Delete, Pagination)"]
    Phase5["Phase 5: Social Graph & Interactions<br/>(Transactional Upvotes/Reactions, Bookmarks)"]
    Phase6["Phase 6: Feeds, Discovery & PostgreSQL Search<br/>(Chronological/Trending Feeds, tsvector GIN Search)"]
    Phase7["Phase 7: In-App Notifications & Audit Events<br/>(Event Dispatching, Unread Badges, Polling/SSE)"]
    Phase8["Phase 8: Moderation & Safety Controls<br/>(Reporting Pipeline, Moderator Queue, Block Lists)"]
    Phase9["Phase 9: Unified Web + Desktop UI Assembly<br/>(Universal React 19 Views, Tailwind v4, Tauri IPC)"]
    Phase10["Phase 10: Production Staging & Deployment<br/>(Docker, Cloudflare Pages, Managed DB/Redis, Packaging)"]

    Phase1 --> Phase2
    Phase2 --> Phase3
    Phase3 --> Phase4
    Phase4 --> Phase5
    Phase3 --> Phase5
    Phase5 --> Phase6
    Phase4 --> Phase7
    Phase5 --> Phase7
    Phase3 --> Phase8
    Phase4 --> Phase8
    Phase1 --> Phase9
    Phase6 --> Phase9
    Phase7 --> Phase9
    Phase8 --> Phase9
    Phase9 --> Phase10
```

---

## 2. Phase-by-Phase Implementation Specifications

### Phase 1: M1 Identity & Onboarding Completion

- **Scope:** Complete the remaining sub-phases of Milestone 1 defined in ADR 0008.
- **Components:**
  - **M1-P2 (Sessions & JWT):** `SessionService` implementing 15-minute signed JWTs; database-backed refresh token rotation with SHA-256 digests; PostgreSQL row-level locks (`SELECT FOR UPDATE`); catastrophic replay detection (revoking family); 30s AES-256-GCM encrypted idempotency cache; max 5 concurrent active sessions with deterministic eviction; Redis session version cache (`session:{userId}:{familyId}`); `JwtAuthGuard` with fail-closed behavior; client-side single-flight refresh mutex in `@nerdhub/api-client`.
  - **M1-P3 (Federated OAuth):** GitHub and Google OAuth 2.0 / OIDC endpoints; state, PKCE verifier, and nonce verification; native desktop custom URI transport `nerdhub://auth/callback` with 60s completion code; account linking conflict rules (`409 ACCOUNT_COLLISION`).
  - **M1-P4 (Profiles & Onboarding):** `GET /api/v1/me` and `PATCH /api/v1/me/profile`; handle reservation and collision checks; onboarding state machine step progression (`PROFILE` -> `INTERESTS` -> `COMPLETED`); interest catalog retrieval and selection.
  - **M1-P5 (Email Worker & Rate Limiting):** `OutboxRelay` scheduled service; BullMQ `email-dispatch` processor calling transactional email service; Redis sliding-window rate limit guard on auth endpoints.
- **Exit Criteria:** All auth unit and integration test suites pass; no cleartext refresh tokens anywhere; fail-closed behavior verified when Redis is down; client mutex prevents duplicate refresh calls.

---

### Phase 2: Topics Taxonomy & Discovery (M2 Foundation)

- **Scope:** Establish the topical taxonomy that organizes all content across science, technology, mathematics, art, and philosophy.
- **Components:**
  - **Prisma Schema Migration:** `topics` and `topic_follows` tables with UUID PKs, citext slugs, descriptions, icon URLs, and follower counters.
  - **Catalog Seeding:** Standard initial seed script containing 25+ top-level topics across CS, Math, Physics, Biology, Philosophy, Engineering, and Digital Art.
  - **Topic Endpoints:**
    - `GET /api/v1/topics`: Filtered, paginated listing with search query support.
    - `GET /api/v1/topics/:slug`: Full topic details, metadata, rules, and follower count.
    - `POST /api/v1/topics/:slug/follow`: Authenticated user follow action (idempotent).
    - `DELETE /api/v1/topics/:slug/follow`: Authenticated user unfollow action.
  - **Contracts & Client:** Zod schemas in `packages/contracts` and typed API client methods in `@nerdhub/api-client`.
- **Exit Criteria:** Users can browse topic taxonomy and follow/unfollow topics; follower counters update transactionally; test suite verifies unauthenticated vs authenticated access.

---

### Phase 3: Discussions & Posts Publishing (M2 & M3 Baseline)

- **Scope:** Core authoring engine allowing users to create, view, update, and categorize posts (Discussions, Ideas, Questions, and Blogs).
- **Components:**
  - **Prisma Schema Migration:** `posts` and `post_tags` tables with foreign keys to `users` (author) and `topics`.
  - **Server-Side Markdown Sanitization:** `MarkdownService` utilizing `rehype-sanitize` or `sanitize-html` with an explicit whitelist (preventing stored XSS, script injection, and bad iframes).
  - **Post Endpoints:**
    - `POST /api/v1/posts`: Create post (validates title, topicId, type, content, tags; enforces verified email).
    - `GET /api/v1/posts/:slugOrId`: Fetch post by slug or ID with author profile and topic info.
    - `PATCH /api/v1/posts/:id`: Edit post (author-only authorization check; updates slug if title changes).
    - `DELETE /api/v1/posts/:id`: Soft-delete post (`status = "REMOVED"`; author or moderator only).
  - **Drafts Management:** Ability to save posts with `status = "DRAFT"` without publishing.
- **Exit Criteria:** Markdown content is securely sanitized before storage; email verification guard prevents unverified posting; authorization prevents non-authors from editing; integration tests verify lifecycle.

---

### Phase 4: Threaded Comments & Discussions

- **Scope:** Nested commenting engine allowing community members to converse under posts.
- **Components:**
  - **Prisma Schema Migration:** `comments` table with self-referencing `parentCommentId`, `depth` counter, `postId`, and `authorId`.
  - **Comment Hierarchy Logic:** Enforces maximum thread depth (default: 5 levels of nesting) to prevent unbounded recursion and layout breakage.
  - **Comment Endpoints:**
    - `GET /api/v1/posts/:postId/comments`: Fetch hierarchical comment tree with cursor pagination.
    - `POST /api/v1/posts/:postId/comments`: Create top-level or reply comment (verified email required).
    - `PATCH /api/v1/comments/:id`: Edit comment (author only, within 15-minute edit window).
    - `DELETE /api/v1/comments/:id`: Soft-delete comment (`isDeleted = true`, text replaced with `"[deleted]"` to preserve reply thread continuity).
- **Exit Criteria:** Nested tree structures render properly; soft-deletions retain thread integrity; email verification is enforced on write; tests verify multi-level comment creation.

---

### Phase 5: Social Graph & Interactions

- **Scope:** Engagement mechanisms allowing users to express appreciation and bookmark content for later reading.
- **Components:**
  - **Prisma Schema Migration:** `reactions` (polymorphic target: `POST` or `COMMENT`) and `bookmarks` tables.
  - **Transactional Upvote Logic:** PostgreSQL transaction incrementing post/comment counters atomically while inserting/deleting reaction records (prevents race conditions and desynchronized counts).
  - **Interaction Endpoints:**
    - `POST /api/v1/reactions`: Toggle reaction (upvote/heart) on post or comment.
    - `POST /api/v1/bookmarks`: Add post to user's saved list.
    - `DELETE /api/v1/bookmarks/:postId`: Remove post from saved list.
    - `GET /api/v1/me/bookmarks`: List authenticated user's bookmarked posts.
- **Exit Criteria:** Concurrent upvote requests do not corrupt counter columns; duplicate reactions are rejected idempotently; bookmarked lists are strictly user-private.

---

### Phase 6: Discovery, Feeds & PostgreSQL Full-Text Search

- **Scope:** High-performance content discovery algorithms and search capabilities without external search clusters.
- **Components:**
  - **Feed Engine (`FeedService`):**
    - `GET /api/v1/feed/latest`: Global chronological stream of published posts.
    - `GET /api/v1/feed/following`: Personalized feed displaying posts from topics and authors followed by the user.
    - `GET /api/v1/feed/trending`: Time-decay weighted score ($S = \frac{\text{upvotes} + \text{comments} \times 2}{(t + 2)^{1.5}}$) for high-activity content.
  - **PostgreSQL Full-Text Search (`SearchService`):**
    - SQL migration adding `tsvector` columns and GIN indexes over `posts(title, summary, content)` and `topics(name, description)`.
    - `GET /api/v1/search?q={query}&type={posts|topics}` using `websearch_to_tsquery('english', :q)` with relevance ranking via `ts_rank()`.
- **Exit Criteria:** Search queries execute in $< 50\text{ ms}$ on indexed datasets; feeds paginate reliably via keyset/cursor pagination; tests verify ranking order.

---

### Phase 7: In-App Notifications & Audit Events

- **Scope:** Inform users when others interact with their contributions.
- **Components:**
  - **Prisma Schema Migration:** `notifications` table (`recipientId`, `actorId`, `type`, `targetType`, `targetId`, `isRead`, `readAt`).
  - **Event Triggers:** Async hooks on comment reply, post mention, and upvote milestones that insert notification records.
  - **Notification Endpoints:**
    - `GET /api/v1/notifications`: Paginated list of notifications.
    - `GET /api/v1/notifications/unread-count`: Fast badge count lookup.
    - `POST /api/v1/notifications/mark-read`: Mark single or all notifications read.
- **Exit Criteria:** Notification triggers do not block the HTTP request path; unread counter is accurate; privacy prevents actors from seeing private recipient notifications.

---

### Phase 8: Moderation & Safety Controls

- **Scope:** Foundation for keeping the community safe, civil, and compliant with community guidelines.
- **Components:**
  - **Prisma Schema Migration:** `reports` and `moderator_actions` tables.
  - **Reporting Endpoints:**
    - `POST /api/v1/reports`: Authenticated member reports post, comment, or user with reason code (SPAM, HARASSMENT, OFFENSIVE, MISINFORMATION, OTHER).
  - **Moderator Operations:**
    - `GET /api/v1/moderation/reports`: Paginated queue for moderators.
    - `POST /api/v1/moderation/actions`: Moderator resolution (dismiss, warn, hide content, ban user) wrapped in audit log.
- **Exit Criteria:** RBAC `RolesGuard` strictly protects moderator endpoints; report submissions are rate-limited to avoid abuse; audit log records every moderator decision.

---

### Phase 9: Unified Web + Desktop UI Assembly

- **Scope:** Construct all user-facing views in [`apps/desktop`](file:///home/frictional/Projects/Nerdhub/apps/desktop) using the shared React 19 + Tailwind CSS v4 codebase.
- **Components:**
  - **Layout & Navigation:** Responsive sidebar, top header with search bar, notification bell, theme toggle, and auth button.
  - **Auth Modals & Onboarding:** Login/Register modal with validation, OAuth provider buttons, verification reminder banner, and multi-step onboarding wizard (profile setup + interest chips).
  - **Feed & Discovery Views:** Infinite-scrolling feed cards, topic badges, vote buttons, and sorting tabs (Latest, Trending, Following).
  - **Topic Hub Views:** Topic banner, description, follower count, follow/unfollow button, and topic-filtered post stream.
  - **Post Authoring & Reader:** Full-page post view with rendered sanitized markdown, author card, and nested comment stream. Markdown editor with live preview, toolbar, and tag input.
  - **Settings & Profile:** User profile page displaying contributions, bookmarked tab, handle/bio editor, and avatar upload via pre-signed S3 URLs.
- **Exit Criteria:** Identical appearance and functionality in browser and Tauri desktop; responsive from mobile viewport to 4K desktop; zero visual regressions; accessibility review passes.

---

### Phase 10: Production Staging & Deployment

- **Scope:** Package, containerize, and stage the complete system for live demonstration.
- **Components:**
  - **Multi-Stage Dockerfile:** Containerizes `apps/api` and `apps/worker` with lightweight Alpine/Debian base.
  - **Static Web Deployment:** Automated build pipeline deploying `apps/desktop/dist` to Cloudflare Pages.
  - **Managed Database & Redis:** Provisioning and running migrations on Neon/Supabase PostgreSQL and Upstash Redis.
  - **Desktop Release Packaging:** Tauri build compiling native `.deb` / `.tar.gz` for Linux (and preparation for macOS/Windows).
- **Exit Criteria:** Web application is publicly accessible via HTTPS; API passes live health checks; desktop package connects to remote production API seamlessly; end-to-end smoke test verifies signup, posting, commenting, and voting.

---

## 3. Milestones vs. Roadmap Mapping

| Phase        | Product Milestone        | Key Artifacts                                                           | Target Gatekeeper |
| :----------- | :----------------------- | :---------------------------------------------------------------------- | :---------------- |
| **Phase 1**  | M1 Identity & Onboarding | SessionService, OAuth endpoints, Onboarding state machine, Email worker | Antigravity (Agy) |
| **Phase 2**  | M2 Topics & Community    | Topic taxonomy migration, catalog seed, follow endpoints                | Antigravity (Agy) |
| **Phase 3**  | M2 Topics & Community    | Post domain models, Markdown sanitization, post CRUD                    | Antigravity (Agy) |
| **Phase 4**  | M2 Topics & Community    | Threaded comments, soft deletion, comment pagination                    | Antigravity (Agy) |
| **Phase 5**  | M2 Topics & Community    | Atomic upvotes/reactions, bookmarking API                               | Antigravity (Agy) |
| **Phase 6**  | M2 Topics & Community    | Feed ranking algorithms, PostgreSQL GIN full-text search                | Antigravity (Agy) |
| **Phase 7**  | M5 Beta Hardening        | In-app notification triggers, unread counters, polling API              | Antigravity (Agy) |
| **Phase 8**  | M2 & M5 Safety           | Content reporting pipeline, moderator action log                        | Antigravity (Agy) |
| **Phase 9**  | Universal Client UI      | Shared React 19 UI views, responsive styles, Tauri bindings             | Antigravity (Agy) |
| **Phase 10** | Release & Staging        | Docker image, Cloudflare Pages, Tauri binary, live verification         | Maintainer + Agy  |
