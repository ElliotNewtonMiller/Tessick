# Testify change log

One entry per change, oldest first: what was changed, why, what was decided with Elliot, and how it was tested. Add a new entry at the end for every change.

The entries describe the code **as it was at the time**. Later entries often replace earlier ones -- for example, entries before 2026-10-07 edit `001_initial_schema.ts` in place, which is no longer allowed, and entries before 2026-10-09 refer to a single large `App.tsx`. For how things are now, read `CLAUDE.md`; this log explains how they got that way.

Entries up to 2026-10-11 lived in `CLAUDE.md` and were moved here unchanged on 2026-10-11.

## SQLite support was dropped (2026-09-11) — Postgres-compatible SQL only, everywhere

The original roadmap called for a true dual-driver DB layer: literal SQLite (`better-sqlite3`, a native binding) for local/offline use, and real Postgres for production. In practice, `better-sqlite3`'s prebuilt binary needed a newer glibc than the dev machine had (Ubuntu 22.04 / glibc 2.35) and couldn't be rebuilt from a sandboxed shell with no network access — a real cross-platform fragility risk for an open-source project, not just a local quirk. A deliberate decision was made to drop SQLite entirely rather than fix the native binding, since `packages/db/src/dialects/postgres.ts` already had a zero-config fallback that works everywhere with zero native dependencies: when `createDbClient()`/`createPostgresClient()` gets no `connectionString`, it spins up an ephemeral `@electric-sql/pglite` instance (a WASM build of real Postgres) instead of connecting to a server.

What changed:
- `packages/db/src/dialects/sqlite.ts` deleted; `better-sqlite3` and `@types/better-sqlite3` removed from `packages/db/package.json` and `node_modules` (`npm uninstall` + `npm prune`, both ran fine offline).
- `packages/db/src/client.ts`: `DbClientConfig` no longer has a `driver` field — just an optional `connectionString`. `createDbClient()` (no args) = ephemeral PGlite. `createDbClient({ connectionString: '...' })` = real Postgres.
- `packages/db/src/migrations/001_initial_schema.ts`: the `isPostgres`/`isSqlite` branching for the `audit_logs` immutability triggers and the SQLite `PRAGMA foreign_keys` toggling in `up()`/`down()` are gone — there's one trigger implementation (real Postgres syntax) since there's only one dialect now.
- `apps/server/src/server.ts`: `createServer(driver)` → `createServer(connectionString?)`. The dev-server bootstrap now reads `process.env.DATABASE_URL` (previously nothing read env vars at all, so this is a small new capability, not just a rename) — unset, it falls back to ephemeral PGlite; set it to a real Postgres connection string in production.
- All four `packages/db/tests/*.test.ts` files that parametrized `describe.each` over `['SQLite (in-memory better-sqlite3)', 'PostgreSQL (ephemeral PGlite)']` now just run once, against PGlite, as a plain `describe`. `dual_driver_parity.test.ts` was renamed to `migration_and_crud_integrity.test.ts` and its title/comments/assertions were reworded to drop "dual-driver" framing (the underlying CRUD/FK/migration/audit-trigger checks it runs are all still valid and were kept as-is). `verification_matrix_acceptance.test.ts`'s "[Req 14] Dual-Driver Parity" test was renamed to "[Req 14] Operational Integrity" and now asserts the full core-loop workflow completes cleanly on the one supported engine, rather than claiming SQLite/Postgres parity that no longer applies.
- The three `apps/server/tests/*.test.ts` files that called `createServer('sqlite')`/`createServer('postgres')` now just call `createServer()`.

Result: `npm test` is **66/66 passing, 10/10 test files green** (was 39 failing/49 passing when the glibc issue was first found).

`docs/rfc_01_domain_model.md` **has been updated** (2026-09-11) — its Section 4 ("Dual-Driver Database Normalization (SQLite + PostgreSQL)") was rewritten to "Database Engine: Single Postgres-Compatible Dialect (PGlite + PostgreSQL)", with an amendment note at the top of the doc explaining the change; the rest of that RFC (domain model, ERD, state machines, RBAC, custom fields) was already dialect-agnostic and didn't need changes.

`.antigravity/agents/lead_architect.md`, `docs/MASTER_ARCHITECTURE_BLUEPRINT.md`, and `docs/01_vertical_slices_roadmap.md` were also rewritten (2026-09-14) to match — see "Docs rewritten to match the single-dialect architecture" below. All planning/architecture docs now describe the single-dialect architecture consistently; there's no remaining doc that still calls for a literal dual-SQLite-and-Postgres design.

## Auth: unsigned tokens replaced with signed JWTs (2026-09-11)

`apps/server/src/routes/auth.ts` used to issue `Buffer.from(JSON.stringify({...})).toString('base64')` as the session "token" -- anyone could base64-decode it, change `userId`, and re-encode a token for any account. Investigating that turned up two adjacent holes that were arguably worse: `apps/server/src/middleware/auth.ts` accepted an `X-User-Id` header as an outright impersonation shortcut (no proof of identity needed at all), and when a request carried *no* auth at all, it silently fell back to treating the caller as the seeded initial admin user. Fixing only the token signing would have left the API just as open via either of those two bypasses, so all three were fixed together:

- New module `packages/core/src/security/jwt.ts` -- a small, dependency-free HMAC-SHA256 JWT implementation (`signJwt`/`verifyJwt`) built on Node's built-in `node:crypto` (`createHmac`, `timingSafeEqual`). No new npm dependency; produces/consumes standard three-segment compact JWTs. Covered by `packages/core/tests/jwt.test.ts` (valid round-trip, wrong secret, tampered payload, expiry, malformed input).
- `apps/server/src/routes/auth.ts`: `POST /api/v1/auth/login` now signs a real JWT (`sub` = user id, 15 minute expiry) instead of the base64 blob.
- `apps/server/src/middleware/auth.ts`: `authenticateRequest` now requires a valid `Authorization: Bearer <jwt>` and verifies its signature + expiry. The `X-User-Id` header is no longer read at all, and there is no more fallback to any user (admin or otherwise) when auth is missing or invalid -- an unauthenticated/invalid request gets a `401` and nothing else. `requirePermission` (used to gate all of `routes/admin.ts`) threads through the same check.
- The signing secret (`jwtSecret`) is generated in `createServer()` (`apps/server/src/server.ts`): reads `process.env.JWT_SECRET` if set, otherwise generates a random 32-byte secret for that process only (fine for local dev -- tokens just don't survive a restart -- **not** fine for a real deployment, where `JWT_SECRET` must be set and shared across every server instance). A console warning fires when it's auto-generated outside of tests.
- `apps/server/tests/auth_and_admin_api.test.ts`: every test that used to rely on the no-auth-means-admin fallback (or the `X-User-Id` header) now logs in for real and sends a Bearer token. Added explicit tests that a forged legacy-format token, a malformed token, no token, and the `X-User-Id` header are all now rejected with `401`, and that an authenticated non-admin user still gets `403` from admin-only routes.

Result: `npm test` is **74/74 passing, 11/11 test files green** (up from 66/66 -- 8 new tests: 6 for the JWT module, 2 new auth-rejection cases).

One thing this pass deliberately did **not** touch, worth a follow-up:

- `apps/server/src/routes/ingestion.ts` and `apps/server/src/routes/batchExecution.ts` still have **zero** auth/permission checks of any kind -- not even the old broken ones. That's a separate, arguably larger gap (it also ties into the machine API token system from RFC 04, `tl_live_...`/`tl_ci_...`, which doesn't exist yet), so it's flagged rather than folded into this fix.

## Frontend: client-side fake-admin fallback removed (2026-09-11)

`apps/web/src/App.tsx`'s `fetchCurrentUser()` and `apps/web/src/components/LoginPage.tsx`'s `handleLogin()` each had their own client-side fallback: if the real request failed (`/auth/me` returning non-OK or throwing; `/auth/login` throwing on a network error) and a magic value was present (`localStorage.user_id === "usr_admin_01"`, `auth_token === "simulated_dev_token"`, or typing `admin`/`password` while offline), the UI fabricated a full fake Admin session object purely client-side -- no server round-trip. Once the server started requiring real signed tokens (see "Auth" above), this could no longer be used to actually act as admin against the API, but it could still make the UI *display* an admin session backed by nothing real, which was confusing and pure dead-code risk at that point. Removed both fallbacks:

- `fetchCurrentUser()` now: no stored token → logged out; server rejects the token → the stale token is cleared from `localStorage` and the user is logged out; network error → logged out. No fabricated session in any path. Also dropped the `X-User-Id` header it used to send to `/auth/me` (the backend hasn't honored that header since the Auth fix above; sending it was vestigial).
- `LoginPage.tsx`'s `handleLogin()` now just surfaces an error message on any failure -- "Unable to reach the server..." for a network error, the usual invalid-credentials message otherwise -- instead of minting a `simulated_dev_token` session for `admin`/`password`.

Note: `apps/web/src/App.tsx` still sends an `X-User-Id` header on the `POST /api/v1/executions` call (the execution-logging inline route in `server.ts`). That's untouched and harmless either way, since that route -- like `ingestion.ts`/`batchExecution.ts` above -- has no auth check on the server side at all yet.

## Renamed to Testify (2026-09-11)

The codebase used to call itself "TestLink Sequel" (root `package.json` name `testlink-sequel`, npm workspace scope `@testlink/*`) even though the repo folder and Elliot's own name for the project were already "Testify" -- flagged as a gap in this file until now. Renamed everywhere it was self-referential:

- `package.json` names: root `testlink-sequel` -> `testify`; workspace scope `@testlink/core|db|server|web` -> `@testify/core|db|server|web` (and every `import ... from '@testlink/...'` in `apps/server/src`). `npm install` re-links the workspaces after a scope rename like this -- ran fine offline.
- Branding strings in code: the password-policy doc comment, audit-log `user_agent` values (`TestLinkAdminService`/`TestLinkAuthService` -> `TestifyAdminService`/`TestifyAuthService`), the RFC-7807 problem-type base URI (`https://api.testlink-next.io/errors/...` -> `https://api.testify.dev/errors/...`, both in code and the 3 tests asserting on it), and the default/seed admin & test-user email domain (`@testlink.local` -> `@testify.local`, across `user.repository.ts` and the tests that assert on it).
- UI copy in `apps/web`: the login screen title ("TESTLINK SEQUEL" -> "TESTIFY"), the "contact your ... Administrator" copy, and the fallback/mock workspace data (`"TestLink Sequel Core"` -> `"Testify Core"`, external-ID prefix `TLS` -> `TFY`).
- Docs: renamed every *self-referential* mention across `docs/00_requirements_alignment.md`, `docs/01_vertical_slices_roadmap.md`, `docs/MASTER_ARCHITECTURE_BLUEPRINT.md`, and `docs/rfc_01..04*.md` -- including the RFCs that called the product "TestLink-Next" rather than "TestLink Sequel" (both were just this project's earlier names). Also renamed the not-yet-implemented machine API token prefix scheme documented there (`tl_live_...`/`tl_ci_...` -> `tf_live_...`/`tf_ci_...`) and a couple of cosmetic example strings (mock S3 bucket/webhook names) for consistency.

Deliberately **left alone**, because it's describing the real external tool/format, not this product: every "TestLink" that means the legacy TestLink application Testify replaces or is migrating from (e.g. "replacement for TestLink", "TestLink's legacy pain points"), and the **TestLink XML** import format name (`TESTLINK_XML` format id, `SaxXmlParser`, related test names/fixtures) -- that's the actual name of the legacy interchange format Testify's importer parses, unrelated to what this product calls itself. Also left alone: the `.antigravity/` planning docs (they only ever say generic things like "a modernized TestLink alternative" -- they never named the product itself, so there was nothing to rename). The stale `file://...testlink-local/...` cross-reference links inside `docs/MASTER_ARCHITECTURE_BLUEPRINT.md` and `docs/01_vertical_slices_roadmap.md` were left alone at the time this rename happened, but were fixed on 2026-09-14 alongside the single-dialect rewrite -- see "Docs rewritten to match the single-dialect architecture" below.

`npm test`: 74/74, unchanged. `tsc --noEmit` clean on `apps/web`/`packages/core`; the same 2 pre-existing errors remain on `apps/server`/`packages/db` (see "SQLite support was dropped" above), unrelated to this rename.

## Resolved: all 3 pre-existing tsc type errors fixed (2026-09-14)

Two of the three `tsc` type errors found during the SQLite-removal sanity check (see above) were real bugs, not just noise `vitest`'s transpile-only mode had been hiding. Both were type drift between two independently-typed representations of the same "role name" concept:

- `packages/db/src/repositories/role.repository.ts(92,5)`: `getUserProjectRoles()` declared its return type as `Array<{ project_id: string; role: RoleName }>`, but `user_project_roles.project_id` was typed `string | null` in `types.ts` -- because the migration never actually marked that column `NOT NULL`, even though the only code path that ever inserts a row into that table (`assignProjectRole`) always supplies a `projectId: string`. Fixed at the source: added `.notNull()` to the `project_id` column in `packages/db/src/migrations/001_initial_schema.ts` and narrowed `UserProjectRolesTable.project_id` in `types.ts` from `string | null` to `string` to match. (Safe to edit the initial migration directly rather than adding a new `ALTER TABLE` migration -- there's no persisted production database yet; see the same reasoning applied to the SQLite removal above. `user_permission_overrides.project_id` has the identical nullable pattern but is unused by any repository yet, so it was left alone.)
- `apps/server/src/routes/admin.ts(51,9)`: `POST /admin/users` casts the request body's `global_role` to `RoleName` (which includes `'Automation Service'`), but `UserRepository`'s `CreateUserInput.global_role` was a separately hand-typed union that had drifted and forgotten `'Automation Service'`. Fixed by having `CreateUserInput.global_role` import and use the real `RoleName` type from `role.repository.ts` instead of re-declaring a narrower one -- one source of truth for role names instead of two that can drift apart again.

`npm run build --workspace=apps/server` was clean after those two. The third error (`user.repository.ts(5,40)`, a cross-package `rootDir` config issue from importing `packages/core/src/security/passwordPolicy.ts` by relative path instead of via the `@testify/core` package) was left open at that point -- it hadn't been part of what was asked, so it was flagged as a known gap rather than fixed opportunistically.

Fixed on 2026-09-14, per direct request: `packages/db/src/repositories/user.repository.ts` now imports `validatePasswordPolicy` from `@testify/core` instead of `../../../core/src/security/passwordPolicy.js`. This required `packages/core/package.json` to actually resolve for consumers -- it previously pointed `main`/`types` at `./dist/index.js`/`./dist/index.d.ts` (build output that isn't kept as a committed/maintained artifact), unlike `packages/db/package.json`, which points `main`/`module`/`exports` directly at `./src/index.ts`. Changed `packages/core/package.json` to match that same source-pointing pattern (`main`/`module`/`types`/`exports` all → `./src/index.ts`), and added `"@testify/core": "*"` to `packages/db/package.json`'s dependencies so the workspace link resolves. `npm install --offline` re-linked it (already-symlinked workspace package, so this was just picking up the new package.json fields).

All four workspace builds (`packages/core`, `packages/db`, `apps/server`, `apps/web`) are now clean under `tsc`. `npm test`: still 74/74. No pre-existing `tsc` errors remain.

## Docs rewritten to match the single-dialect architecture (2026-09-14)

`docs/rfc_01_domain_model.md` was updated to the single-dialect (PGlite + PostgreSQL) architecture back on 2026-09-11 (see "SQLite support was dropped" above), but three other planning/architecture docs were left describing the old dual-SQLite-and-PostgreSQL design and old `pnpm`/Turborepo tooling assumptions, flagged as a known gap. Elliot asked for these to be brought in line too, and said plainly he's not interested in preserving them as historical artifacts -- so unlike the RFC doc's "amended" callout treatment, these were edited directly to describe the current architecture as just how it is, no amendment notes.

- **`.antigravity/agents/lead_architect.md`**: Section 1 retitled from "Dual-Driver Database Layer (SQLite + PostgreSQL)" to "Postgres-Compatible Database Layer"; its "Zero Lock-In" and "Driver Abstraction" bullets rewritten to describe one Postgres-compatible dialect (PGlite locally / PostgreSQL in production) instead of two engines to normalize across. The custom-field storage bullet dropped its "JSONB in Postgres / JSON1 in SQLite" framing. The "Dual-Driver Normalization Spec" deliverable was renamed "Migration & Schema Versioning Spec" and reworded to drop the cross-database compatibility matrix (nothing to reconcile with one dialect).
- **`docs/MASTER_ARCHITECTURE_BLUEPRINT.md`**: the architecture diagram's storage-layer box, Section 3's heading ("Relational ERD & Database Schema (PostgreSQL & SQLite)" → "...(PostgreSQL-Compatible)"), Section 3.2's heading ("Unified Dual-Driver SQL DDL" → "PostgreSQL-Compatible Schema DDL"), and the commented-out SQLite trigger block in the DDL were all updated or removed. The attachment-storage provider bullets no longer pair `LocalStorageProvider` with "dev/SQLite" and `S3StorageProvider` with "prod/PostgreSQL" (storage backend choice is orthogonal to DB dialect). Requirement #14 in the verification matrix, "Dual-Driver Parity," was retitled "Operational Integrity" to match how `rfc_01_domain_model.md` and the test suite (`verification_matrix_acceptance.test.ts`) already renamed the equivalent requirement/test back on 2026-09-11. Stale absolute `file://home/elliot/.../testlink-local/...` cross-reference links (an old pre-rename directory name) were also fixed to plain relative links.
- **`docs/01_vertical_slices_roadmap.md`**: the heaviest of the three -- Slice 0's overview, target file tree (dropped `pnpm-workspace.yaml`/`turbo.json`/`dialects/sqlite.ts`, retitled `client.ts`'s comment), module dependency list (dropped `better-sqlite3`/`turborepo`, added `@electric-sql/pglite`), the database table reference (column header and the `projects` row's dialect-specific note), the `/health` and `/api/v1/system/info` example JSON payloads (dropped `driver`/`sqlite_support`/`dual_driver` fields), and the Slice 0 verification tests/prerequisites were all rewritten for one dialect. Every `pnpm --filter <pkg> <script>` command across all five slices (26 occurrences) and the master slicing matrix were converted to `npm run <script> --workspace=<path>`, matching how this repo actually works. Requirement #14 in the coverage box was retitled to match the blueprint doc. Stale `file://...testlink-local/...` links were fixed the same way as in the blueprint doc.

Checked before rewriting rather than assumed: `packages/db/src/client.ts` and `dialects/postgres.ts` (confirmed Kysely + PGlite/pg.Pool is still an accurate description, so that terminology was kept), and `001_initial_schema.ts` (confirmed the `settings`/JSON-ish columns are still plain `TEXT`, not `JSONB` -- the docs were corrected to say `TEXT` rather than assuming an upgrade that never happened). No `/health` or `/api/v1/system/info` route actually exists yet in `apps/server/src` -- those JSON examples in the roadmap are still aspirational/spec, so they were only scrubbed of dual-driver fields, not verified against a real response.

`npm test`: 74/74, unchanged (docs-only change). No code was touched in this pass.

## Fixed: RBAC & User Administration Panel couldn't actually create users (2026-09-14)

The auth rework on 2026-09-11 (see "Auth: unsigned tokens replaced with signed JWTs" above) made the server require a real `Authorization: Bearer <jwt>` on every admin request and stopped honoring the old `X-User-Id` header entirely. `apps/web/src/components/AdminPanelModal.tsx` was never updated to match -- all 5 of its fetch calls (`fetchUsers`, `fetchAuditLogs`, `handleCreateUser`, `handleToggleStatus`, `handleSavePrivileges`) still sent `"X-User-Id": currentUser?.id || ""`, which the server just ignores now, so every admin-panel request came back `401 Unauthorized: missing Bearer token` -- including the roster/audit-log loads on open, not just user creation.

Fixed by adding a small `getAuthHeaders()` helper inside the component that reads the JWT from `localStorage["auth_token"]` (the same key/pattern `App.tsx`'s `fetchCurrentUser` already uses) and returns an `Authorization: Bearer <token>` header, then using it in place of the `X-User-Id` header at all 5 call sites. No prop threading needed -- `AdminPanelModal` reads the token directly, matching how `App.tsx` itself does it (there's no shared `token` React state anywhere in this app; it's always read from `localStorage` at the point of use).

Also renamed the panel's create-user copy per Elliot's request, since "provision" read as unnecessarily formal for what's just adding a user: the form heading "Provision New User" -> "Add New User", the submit button "Provision Account" -> "Add User", and the panel subtitle "Provision users, assign global/project privileges..." -> "Add users, assign global/project privileges...".

Known, separate, pre-existing issue **not** touched by this fix: `App.tsx`'s `submitVerdict` (`POST /api/v1/executions`) still sends the same stale `X-User-Id` header. It was flagged and deliberately left alone back on 2026-09-11 because that route has no server-side auth check at all yet (see "Notable gaps" below) -- the header is currently a no-op either way, unlike the admin panel where it actively broke every request. Worth fixing together with adding real auth to that route.

`npx tsc --noEmit -p apps/web` clean. `npm test`: 74/74, unchanged (no test currently exercises `AdminPanelModal`'s fetch calls directly).

## Fixed: execution-submission route had no auth, and used a hardcoded fake tester (2026-09-14)

Elliot asked about `App.tsx`'s execution-submission call (the hotkey-driven Pass/Fail/Blocked/Skipped verdict recorder, wired to `submitVerdict` and the `j/k/p/f/b/s` hotkeys) and authorized adding real auth to it -- this was one of the three routes flagged as auth-free back on 2026-09-11 (see "Notable gaps" below), deliberately left out of the original JWT rework since it wasn't asked for at the time.

Two separate problems fixed together, since they're the same root cause (the route never looked at who was calling it):

- **No auth check at all.** `POST /api/v1/executions` in `apps/server/src/server.ts` took no token and required no permission -- anyone could record execution verdicts. Gated it behind `requirePermission('EXECUTE_RUN', db, jwtSecret)`, the same permission key already used for this concept in `packages/db/src/repositories/role.repository.ts`'s `ROLE_PERMISSIONS` (held by Admin, Test Lead, Tester, and Automation Service -- everyone except Viewer, which is exactly the right shape for "can record a test run").
- **Hardcoded fake actor.** Both the `executions.tester_id` column and the `audit_logs.actor_id` column were being written as the literal string `'usr_tester_01'` regardless of who actually submitted the verdict -- so every execution and every audit log entry lied about who recorded it. Now both are set from `request.user!.id`, the real authenticated caller (available once `requirePermission`'s `preHandler` runs and populates `request.user`).

Frontend (`apps/web/src/App.tsx`'s `submitVerdict`) updated to match: sends `Authorization: Bearer <token>` (read from `localStorage["auth_token"]`, same pattern as everywhere else in this app) instead of the old ignored `X-User-Id` header. Also added explicit handling for the two failure modes a real permission check makes newly possible: a `401` (token missing/expired -- login tokens are 15-minute JWTs with no refresh mechanism, so this can now happen mid-session) clears the dead token and drops the user back to a logged-out state with a clear "Session expired" status instead of silently failing every subsequent verdict; a `403` (authenticated but lacking `EXECUTE_RUN`, e.g. a Viewer) shows "Not permitted: your role can't record executions" instead of a generic error.

`apps/server/tests/core_loop_e2e.test.ts` updated: logs in as admin and sends a real Bearer token on both execution-recording calls (it would otherwise now fail with 401), and gained new assertions that `tester_id`/`actor_id` on the recorded execution and audit log equal the real logged-in user's id rather than the old hardcoded stub, plus a new test asserting a request with no token gets `401` and a Viewer (provisioned via the admin API, the one role without `EXECUTE_RUN`) gets `403` -- and that neither attempt actually recorded anything.

`npx tsc --noEmit` clean on `apps/server` and `apps/web`. `npm test`: **75/75** (was 74/74 -- the new rejection test), all green.

Still open, not part of this fix: `ingestion.ts` and `batchExecution.ts` remain auth-free (see "Notable gaps" below) -- worth doing together with the not-yet-built machine API token system (RFC 04), since those two are meant for both interactive and CI/automation callers.

## Added: Specification / Execution mode toggle + plan-curation UI (2026-09-16)

Elliot wanted a way to see and manage *which* test cases are actually in a test plan -- until now the app only ever showed whatever a plan already contained, with no UI to add/remove cases, and the Suite Tree was non-functional (flat data, no real selection, fake per-suite counts). The DB schema and repository layer for plan membership (`test_plan_cases`, `TestPlanRepository.addCase/removeCase/getPinnedCases`) already existed and matched the RFC's design intent exactly, but nothing exposed it over HTTP.

Added a two-way toggle in the Suite Tree header (`apps/web/src/App.tsx`): **Execute** (today's queue-driven execution against the selected plan, unchanged in behavior) and **Spec** (browse every suite/case in the selected project, read-only detail, with a per-case and per-suite plan-inclusion toggle). Curation-only by design -- no new create/edit UI for suites/cases/steps; bulk import remains the only content-creation path.

- **New backend routes**, `apps/server/src/routes/testPlanCases.ts`: `GET /api/v1/projects/:id/spec-tree?plan_id=` (suite tree + case list annotated with plan-inclusion state, in one fetch), `GET /api/v1/test-cases/:id/latest-version` (lazy per-case step detail), `GET /api/v1/test-plans/:id/cases?build_id=` (parameterized replacement for the old hardcoded `/api/v1/workspace`), `POST`/`DELETE /api/v1/test-plans/:id/cases[/:caseId]` (per-case toggle), and `POST /api/v1/test-plans/:id/suites/:suiteId/cascade` (suite-level toggle, cascading to every case in the subtree in one call, partial-success with a `skipped` list rather than all-or-nothing). Also `apps/server/src/routes/projects.ts`: `GET /api/v1/projects` and `GET /api/v1/projects/:id/plans`, replacing `App.tsx`'s hardcoded fake dropdown data (`prj_01/02/03`, `pln_01/02/03` -- none of which existed in the DB).
- **RBAC**: read routes are unauthenticated-but-open (any logged-in user can view Spec mode, per Elliot's call to not design new permission gating yet -- he wants permissions to eventually be matrix-based/customizable); the mutation routes require the existing `PLAN_MANAGE` permission (already defined, held by Admin/Test Lead), same pattern as `admin.ts`'s `USER_MANAGE` gate.
- **Approved-only linking enforced**, per `docs/rfc_01_domain_model.md` §2.3: a case can only be added to a plan if its latest version is `APPROVED`, unless the project's `settings.allow_draft_plan_linking` is `true` (renamed from the previously-unenforced, misnamed `allow_draft_testing` key). The check (`resolveCaseLinkability` in `testPlanCases.ts`) is shared with `batchExecution.ts`'s auto-link path, which previously had **no such check at all** despite a comment claiming otherwise -- a real pre-existing gap, fixed as part of this work so the rule means the same thing everywhere plan membership can be created.
- **`CASE_HAS_EXECUTIONS` guard**: `executions.test_plan_case_id` → `test_plan_cases.id` is `ON DELETE RESTRICT`, so removing a case with recorded executions now gets a clear 422 instead of a raw DB constraint error.
- **Frontend**: `VirtualizedSuiteTree.tsx` now receives real nested suite data (previously flat with fake project-wide counts on every node) and a working `selectedSuiteId`/`onSelectSuite` (previously declared but never wired), plus a tri-state cascade-toggle indicator in Spec mode. New `apps/web/src/components/SpecCaseListGrid.tsx` (sibling to `TestCaseQueueGrid`, not a mode flag on it -- the payload/interaction diverges enough to warrant a separate component). `useHotkeyEngine.ts` gained a `mode` option that disables the verdict hotkeys (`p/f/b/s`, `Ctrl+Enter`) in Spec mode with a toast; `j/k`/`/`/`[`/`]` stay valid in both modes.
- **Fixed two real bugs found while testing this live in the browser** (not just via the test suite): (1) the DELETE toggle sent `Content-Type: application/json` with no body, which Fastify's JSON parser 400s on -- fixed by only setting that header when there's an actual JSON body (the POST/cascade calls). (2) A request race: `selectedProjectId`/`selectedPlanId` go through a fake-seed → real-id bootstrap sequence (multiple fetches fire in quick succession), and a slower, now-stale response could resolve after a newer one and silently overwrite fresh data -- fixed with a per-loader sequence-number guard (`specTreeRequestSeq`/`executionWorkspaceRequestSeq` refs in `App.tsx`) so only the most recently issued request's response is ever applied.
- Also, since Spec mode fundamentally needs "all cases in the *currently selected* project" (a concept the old hardcoded `/api/v1/workspace` endpoint didn't have), the Project/Plan dropdowns' "select" handlers were rewired to just update selection state and let a `useEffect` (keyed on mode + selection) do a real refetch, instead of cosmetically patching the `workspace` object in place -- this incidentally fixes a pre-existing bug where switching projects/plans never actually changed any fetched data.
- Added `.claude/launch.json` (not previously present) so `apps/server`/`apps/web` can be started via the browser-preview tooling instead of two manual terminals.

New tests: `packages/db/tests/repositories.test.ts` (4 new repo methods), `apps/server/tests/spec_and_plan_curation.test.ts` (new file, 9 tests covering the full route surface), `apps/server/tests/batch_and_xml.test.ts` (+1, the auto-link reconciliation), `apps/web/src/tests/hotkeys.test.ts` (+3, Spec-mode hotkey gating). `npm test`: **90/90**, all green. `tsc --noEmit` clean on all four workspaces. Manually verified end-to-end in a real browser session: real project/plan/build data loading, suite tree nesting + tri-state indicators, per-case and per-suite add/remove (including the two bugs above, found and fixed during this manual pass), and verdict recording still works and persists across reloads in Execution mode.

Not done as part of this: `allow_draft_plan_linking` has no UI to toggle it yet (would need a project-settings form -- out of scope for a curation-only pass); it's only settable by editing the `settings` JSON directly for now. `GET /api/v1/workspace` was left in place rather than deleted (still used by `core_loop_e2e.test.ts`) -- worth deprecating explicitly once the new endpoints are further proven out.

## Added: admin-editable role templates & per-user permission overrides (2026-09-17)

RBAC used to be entirely closed: `role.repository.ts` had a fixed 5-role TS union and a hardcoded in-memory `ROLE_PERMISSIONS` map -- no way to create a role, edit what one grants, or adjust a single user's permissions independent of their role. Elliot asked for exactly that from the Admin Panel, with the 5 built-ins pre-existing as defaults but not protected from deletion.

The schema already had 4 tables shaped for this since the very first migration -- `roles`, `permissions`, `role_permissions`, `user_permission_overrides` -- created on day one but **never queried anywhere** (confirmed by a full-repo grep before touching anything). This resurrects them instead of designing new ones:

- New `packages/core/src/rbac/` module (`registry.ts`, `evaluate.ts`) -- finally building the module this file already flagged as planned-but-missing (see the old Slice 3 bullet below, now updated). Holds the 16-key permission registry (with descriptions + a `module` grouping used to render the Admin Panel's toggle grids) and a pure `applyPermissionOverrides` merge function.
- `role.repository.ts` rewritten: `RoleName` is now a plain `string`, not a closed union. `evaluatePermissions` resolves the base permission set via real SQL against `roles`/`role_permissions` (SYSTEM_ADMIN short-circuits to the *full* registry, not a hardcoded 'Admin' bundle), then layers user overrides on top -- global first, then project-scoped, so a project override always wins a conflict with a global one, and either can even revoke a key from an otherwise-full-admin user (overrides always have final say, deliberately). New CRUD (`createRole`/`updateRole`/`deleteRole`/`listRoles`) and override methods (`getUserOverrides`/`setUserOverrides`, scoped per-project via an optional `projectId`, not just globally). `deleteRole` blocks (with a count of affected users) when a role is currently assigned to anyone -- `is_system_role` is informational only, never a deletion guard, so even a default role deletes cleanly once unused.
- New seed `seed_rbac_registry.ts` populates the 16 permissions + 5 default roles + their bundles on a fresh install, reproducing the old hardcoded behavior exactly. Wired into `server.ts` startup between `migration001.up()` and the core-loop/admin seeds (order matters -- `seedInitialAdmin` needs `roles` populated first now that role names are validated against it).
- Migration edit (`001_initial_schema.ts`, in place per this repo's established precedent): added the missing FK from `user_permission_overrides.user_id` to `users.id`, which required moving that table's creation to after `users` exists and fixing `down()`'s drop order to match.
- New `apps/server/src/routes/admin.ts` routes (all `USER_MANAGE`-gated, same as the 5 pre-existing ones): `GET /admin/permissions`, full CRUD on `/admin/roles` (409 `ROLE_IN_USE` with the blocked user count and role name on delete-while-assigned), and `GET`/`PUT /admin/users/:id/permission-overrides` (optional `project_id` query/body param for scope). `GET /admin/users` now also returns each user's raw global overrides alongside their resolved permissions.
- `AdminPanelModal.tsx` gained a 4th tab, **Role Templates** (create/edit/delete a template's name/description/permission bundle via a toggle grid grouped by module, styled on `VirtualizedSuiteTree`'s existing checkbox-button idiom -- the app still has zero native `<input type="checkbox">`), and the Matrix tab gained an **Individual Permission Overrides** section per user (a Global/per-project scope picker, same toggle grid, 3 visual states: granted-by-role, denied-by-role, overridden). All 3 previously-hardcoded, independently-drifted role-name `<select>` lists (create-user form, Matrix global-role picker, Matrix per-project picker) now share one dynamically-fetched list -- which incidentally fixed "Automation Service" being missing from all three.
- Fixed two bugs found while wiring this up: `AdminPanelModal` was mounted with `projects={[workspace.project]}` (only the single active project, not the full list -- per-project role/override rows could only ever show one project); and there was no mechanism anywhere to refresh the signed-in admin's *own* `currentUser`/`userPermissions` after they edited their own access (a new `onSelfPermissionsChanged` prop, wired to `App.tsx`'s existing `fetchCurrentUser`, closes this).

New tests: `packages/core/tests/rbac.test.ts`, `packages/db/tests/role_templates.test.ts`, `apps/server/tests/admin_roles_and_overrides.test.ts`. `packages/db/tests/user_and_rbac.test.ts` needed one addition (`seedRbacRegistry(db)` in its `beforeEach`, since `evaluatePermissions` now needs the registry seeded rather than reading an in-memory map) but no assertion changes -- it passed against the rewritten repository otherwise unmodified, which is itself good evidence the seed reproduces prior behavior exactly. `npm test`: **125/125**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser: created a custom template role and assigned it, deleted an *unused default* role (Automation Service) to confirm defaults aren't protected, confirmed deleting an *in-use* role is blocked with a friendly named message ("Role 'Tester' is currently assigned to 1 user..."), revoked a permission from the signed-in admin's own SYSTEM_ADMIN-derived permission set via a global override and confirmed it took effect immediately without a reload, and confirmed a project-scoped override wins a conflict with a global one.

## Fixed: password change sent a dead X-User-Id header; Admin Panel saves gave no feedback (2026-09-17)

Two small bugs found while exercising the RBAC feature above:

- `AuthModal.tsx`'s `handleUpdateCredentials` (the profile modal's password/username/email form, `PUT /api/v1/auth/credentials`) still sent the pre-2026-09-11 `X-User-Id` header instead of `Authorization: Bearer <jwt>` -- the one call site missed by the JWT auth rework, so changing your own password always failed with "Unauthorized: missing Bearer token". Fixed by reading `localStorage["auth_token"]` and sending it as a Bearer token, same pattern as every other authenticated call site in the app.
- `AdminPanelModal.tsx`'s `handleSavePrivileges`, `handleSaveOverrides`, and `handleSaveTemplate` all succeeded silently -- no visual confirmation a save actually happened. Added a shared `successMessage` state + `flashSuccess(msg)` helper (auto-clears after 3000ms, mirrors `App.tsx`'s existing toast pattern) plus `isSavingPrivileges`/`isSavingOverrides`/`isSavingTemplate` booleans that disable the relevant button and show "Saving..." while the request is in flight.

Verified live in a browser: changed the admin's password via the profile modal, signed out, signed back in with the new password; saved a privilege delegation and a permission override and confirmed the green "✓ ... saved." banner appears and clears itself.

## Added: local-dev fixture seed for rapid manual testing (2026-09-17)

Every dev-server restart starts from a fresh, empty ephemeral PGlite instance (see "SQLite support was dropped" above) with only the single seeded admin + one core-loop project -- not enough to exercise multi-project switching or the RBAC override/matrix UI without manually creating projects and users first every time. Elliot asked for a way to skip that setup when testing locally.

- New `packages/db/src/seeds/seed_dev_fixtures.ts`, exported alongside `seed_core_loop.ts`/`seed_rbac_registry.ts`: two extra projects (Mobile Banking Platform/BANK, Internal Admin Console/ADMN, each with a suite/plan/build and a couple of APPROVED, plan-linked cases) and six users covering every built-in role (`test_lead`, `tester`, `viewer`, `automation_bot`, `project_admin`, `override_tester`), all password `DevTest123!` (exported as `DEV_FIXTURE_PASSWORD`). `project_admin` gets a per-project Admin role override on BANK (exercises `user_project_roles`); `override_tester` gets a global `PLAN_MANAGE` permission override (exercises `user_permission_overrides`) -- so the Matrix tab's override sections have real data to show immediately, not just the RBAC feature's own manually-created test rows.
- Idempotent via the same fixed-id + `onConflict(...).doNothing()` convention as the other seeds. IDs are generated by a small `devId(scope, n)` helper templating a 36-character string -- exactly `varchar(36)`'s limit, which only holds for a **1-character** scope tag (`35 + scope.length` chars total); `devId` now throws if given a longer scope, after a first draft's `'ur'`/`'upr'`/`'upo'` scope tags (37-38 chars) crashed the dev server on startup with a real Postgres `22001: value too long for type character varying(36)` error, caught immediately by this repo's live-verification habit before it was ever committed.
- Wired into `server.ts` startup, gated to fire only when it's actually a local dev run: `!connectionString` (ephemeral PGlite, not a real `DATABASE_URL`) `&& NODE_ENV !== 'test'` (vitest sets this, so the full test suite never sees these fixtures) `&& SEED_DEV_FIXTURES !== 'false'` (explicit opt-out).

`npm test`: **125/125**, unchanged (the `NODE_ENV=test` gate keeps this seed out of every test run, confirmed by the suite passing untouched). `tsc --noEmit` clean on `packages/db` and `apps/server`. Verified live: dev server starts cleanly, Project dropdown shows all 3 projects (SHOP + BANK + ADMN), switching to Mobile Banking Platform loads its real suite/plan/cases, and logging in as `tester`/`DevTest123!` shows the correct restricted UI (no Admin Panel button).

## Added: global admin-defined custom fields for Test Cases and Test Suites (2026-09-18)

`docs/01_vertical_slices_roadmap.md` §3.4 calls for a "Dynamic Custom Fields Engine" as a Slice 3 deliverable, and this file has repeatedly flagged `packages/core/src/custom-fields/` as planned-but-missing (see "Added: admin-editable role templates..." above). Elliot asked for arbitrary fields on Test Cases and Test Suites, defined globally (not per-project), with a warn-then-confirm flow when deleting a field that has recorded data, and with the built-in fields (title, steps, notes, etc.) left completely untouched.

Three DB tables for exactly this -- `custom_field_definitions`, `custom_field_options`, `custom_field_values` -- already existed in `001_initial_schema.ts` since the very first migration, created but **never queried by any repository or route** except ad hoc inline queries in `routes/ingestion.ts` (confirmed by a full-repo grep before touching anything). This resurrects them rather than designing new storage, closing the gap this file already flagged:

- New `packages/core/src/custom-fields/` module (`customFieldValidator.ts`): the 6 supported types (`TEXT`, `NUMBER`, `CHECKBOX`, `DATE`, `SINGLE_SELECT`, `MULTI_SELECT`), `parseCustomFieldValue`/`readCustomFieldValue` for validating a raw incoming value against a field's type/options/regex and converting to/from the typed-column storage shape (`string_value`/`number_value`/`boolean_value`/`date_value`/`json_value`).
- New `packages/db/src/repositories/custom_field.repository.ts` (`CustomFieldRepository`): CRUD for field definitions (always `project_id: null` -- the sole enforcement point for "global only"; `entity_type`/`field_type` immutable after creation) and values (`getValuesForEntity`, `setValue`, `deleteValue`). `deleteDefinition(id, {force?})` is the delete-with-confirmation flow, modeled on `role.repository.ts`'s `deleteRole` but deliberately more permissive: without `force`, a definition with recorded values is left completely untouched and the call returns a blocked result with the affected count (doubling as a pre-check); with `force: true` (or when unused), it transactionally deletes the values, then options, then the definition itself -- required because `custom_field_values.custom_field_definition_id` is `ON DELETE RESTRICT`.
- Migration edit (`001_initial_schema.ts`, in place per this repo's established precedent): added a **partial unique index** `ON custom_field_definitions (entity_type, name) WHERE project_id IS NULL`, since a plain column-level unique constraint wouldn't stop two global fields sharing a name (Postgres treats `NULL` as distinct-per-row) -- this leaves `ingestion.ts`'s project-scoped rows (non-null `project_id`) completely unaffected. Backed by an app-layer pre-check (`FIELD_NAME_TAKEN`, mirroring `ROLE_NAME_TAKEN`) for a friendly error rather than a raw constraint violation.
- New permission key `CUSTOM_FIELD_MANAGE` in `packages/core/src/rbac/registry.ts` (16 -> 17 keys), Admin-only, gating the new `apps/server/src/routes/customFields.ts` definition-CRUD routes (`GET`/`POST /admin/custom-fields`, `PUT`/`DELETE /admin/custom-fields/:id`). The value routes (`GET`/`PUT`/`DELETE /api/v1/test-cases/:id/custom-field-values[/:definitionId]` and the `test-suites` equivalent) are gated by `PLAN_MANAGE` for mutation and open (any authenticated user) for read, matching `testPlanCases.ts`'s existing gate on every other Spec-mode curation mutation -- deliberately not the currently-dead `SPEC_EDIT` key, to avoid resurrecting a second dormant permission in the same change.
- **Coexistence, deliberately not reconciled**: `routes/ingestion.ts`'s existing custom-field auto-creation during XML/CSV/JSON import (`entity_type: 'TestCaseVersion'`, project-scoped, hardcoded `field_type: 'STRING'`, no real validation) is a separate, lower-quality, pre-existing system that writes into the same 3 tables. Because it always uses a different `entity_type` value and a non-null `project_id`, there's zero row-level collision -- confirmed by a regression test that a simulated ingestion-style row is invisible to this feature's `listDefinitions()`. Left untouched.
- **Frontend**: `AdminPanelModal.tsx` gained a 5th tab, **Custom Fields** (built on the Role Templates tab's real-CRUD structure, not `EntityManagementModal.tsx`'s fake client-only pattern) -- field list grouped by entity type, a detail form (entity type/field type locked after creation, is-required toggle, default value, validation regex, and a fresh options editor for SINGLE_SELECT/MULTI_SELECT), and a new two-step delete-confirmation panel (this codebase had no `window.confirm`/wired confirm-dialog precedent anywhere -- the first `DELETE` call doubles as the pre-check, a 409 populates an inline warning card with Cancel/"Delete Anyway", and nothing is deleted until the second confirmed call). `App.tsx`'s Spec-mode case detail pane (previously 100% read-only, explicitly commented as such) gained a "Custom Fields" card section with live per-type editors -- the first real edit affordance in that view -- gated on the existing `hasPlanManagePermission` flag. New shared `apps/web/src/components/CustomFieldEditor.tsx` (pure props-in/callback-out per-type renderer: text/number/date inputs, a `VirtualizedSuiteTree`-style colored-square toggle for CHECKBOX, a `<select>` for SINGLE_SELECT, pill toggles for MULTI_SELECT) is reused by both the case detail section and a brand-new `SuiteCustomFieldsPanel.tsx` -- there was no suite-level detail surface anywhere in this app before (selecting a suite only ever filtered the case list), so this adds a lightweight inline panel (not a modal, to stay consistent with this app's dense, non-interrupting UI) opened via a small "✎" button next to each suite row's existing plan-inclusion indicator in `VirtualizedSuiteTree.tsx`.

New tests: `packages/core/tests/customFieldValidator.test.ts`, `packages/db/tests/custom_fields.repository.test.ts`, `apps/server/tests/custom_fields_admin_and_values.test.ts` (including a regression test that editing a value on a case whose latest version is `APPROVED` still succeeds -- values are never version-locked). `packages/core/tests/rbac.test.ts` and `apps/server/tests/admin_roles_and_overrides.test.ts` updated for the 16 -> 17 permission-count bump. `npm test`: **160/160**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser: created a field of each of the 6 types across both entity types, edited values on a locked (`APPROVED`) case and confirmed they saved, opened the new suite fields panel and confirmed persistence across a reload, confirmed a Viewer (no `PLAN_MANAGE`) sees the values read-only with all editors disabled, deleted an unused field (no warning) and a field with recorded data (warning with an accurate count, Cancel is a no-op, "Delete Anyway" removes the field and its data for good), and confirmed built-in fields are completely unaffected throughout.

Known follow-up, not fixed here: if an admin deletes/edits a field definition while a case with that field already open in Spec mode is on screen, that open case detail keeps showing the stale value until case reselection or a reload -- the fetch is keyed only on `[workspaceMode, specSelectedCaseId]`, not on Admin Panel field-definition changes. Flagged as a background task rather than blocking this feature.

## Added: create/edit/delete for Test Suites and Test Cases in Specification mode (2026-09-18)

Specification mode could curate (plan-inclusion toggles, custom-field values) but never author content -- suites, cases, and their versioned summary/preconditions/steps were entirely read-only, exactly as originally scoped when Spec mode was built ("Curation-only by design... no new create/edit UI for suites/cases/steps"). This was the last major curation-only limitation. Closing it also finally activates `SPEC_CREATE`/`SPEC_EDIT`/`SPEC_APPROVE`/`SPEC_DELETE` -- four permission keys that have sat fully defined and seeded into every default role's bundle since RBAC was built, deliberately left unwired specifically for this (see the RBAC feature's entry above).

The DB repository layer (`TestSuiteRepository`, `TestCaseRepository`, `TestCaseVersionRepository`) already had almost all the CRUD this needed -- `create`/`update`/`delete`/`move` on suites, `create`/`update`/`delete` on cases, `create`/`updateStatus`/`addStep`/`updateSteps`/`delete` on versions -- fully implemented but never called by any route except reads (confirmed by grepping every route file before touching anything). This resurrects that layer rather than redesigning it. Per-project scoping needed no changes -- `test_suites.project_id`/`test_cases.project_id` were already `NOT NULL`.

- **Versioning**: editing an `APPROVED` version's content now requires an explicit "Create New Draft" step (`TestCaseVersionRepository.createDraftFromLatest`, new) that copies the latest version's summary/preconditions/steps into a new `DRAFT` version -- there was previously no code anywhere that created a new draft from an approved one. A separate "Approve" action (`SPEC_APPROVE`-gated) transitions `DRAFT` → `APPROVED` with real validation (rejects anything not currently `DRAFT`) that `TestCaseVersionRepository.updateStatus` itself never had. `IN_REVIEW`/`DEPRECATED` remain valid enum values with no UI wired to them yet -- deliberately out of scope for this pass. Title/priority/execution_type live directly on `test_cases` (not versioned) and stay editable regardless of version status, the same way custom field values already do.
- **Delete-with-force**, matching the custom-fields feature's exact warn-then-confirm shape rather than a hard block: new `TestCaseRepository.deleteWithForce`/`TestSuiteRepository.deleteWithForce` check usage first and, without `force`, touch nothing and report blocked counts (plan links / executions for a case; sub-suites / cases / plan links / executions recursively for a suite). The schema has a real asymmetry worth remembering here -- `test_case_versions`/`test_steps` are `ON DELETE CASCADE` from `test_cases`, but `test_plan_cases`/`executions`/`execution_steps.test_step_id` are all `ON DELETE RESTRICT` -- so a forced case delete must delete `executions` (which cascades `execution_steps`) *before* the case's own version/step cascade can run, or it fails partway through; a forced suite delete recurses the case-delete sequence for every case in the subtree (via the existing materialized-`path` `findDescendants`) and then deletes sub-suites leaf-to-root. New `sendSuiteInUseError`/`sendCaseInUseError` (409, `errors.ts`) name every nonzero count.
- **External IDs auto-generate sequentially**: new `TestCaseRepository.getNextExternalId(projectId, prefix)` scans existing `<prefix>-<n>` ids for the project and returns `max + 1` (ignoring non-numeric-suffix legacy/imported ids) -- there was no reusable sequence generator anywhere; the only precedent (`routes/ingestion.ts`'s import fallback) is a collision-prone random 4-digit suffix, not worth reusing.
- **New routes**, `apps/server/src/routes/specEditing.ts`, all nested under `/api/v1/projects/:projectId/...` rather than a flatter path like `testPlanCases.ts` uses -- `authenticateRequest` (`middleware/auth.ts`) resolves project-scoped role overrides from `request.params.projectId` specifically, so a flat path would silently fall back to the caller's global role for permission evaluation. Nesting also lets every handler cheaply verify a target suite/case actually belongs to the URL's project before mutating it. Covers suite CRUD (create/update-and-move/delete), case CRUD (create with an initial DRAFT v1/update/delete), and version actions (create-draft, update DRAFT content+steps, approve). This supersedes and removes the old `PUT /api/v1/test-case-versions/:versionId` stub in `server.ts` (unauthenticated, steps-blind, no draft-creation capability) -- its one dependent test (`batch_and_xml.test.ts`) was migrated to the new authenticated, project-scoped route with the same assertion.
- **Frontend**, all inline in the existing Spec-mode surfaces rather than new modals, matching how the custom-fields feature was done: `VirtualizedSuiteTree.tsx` gained create-child (`+`)/rename (`✏️`)/delete (`🗑️`) icon buttons per row (same style as the existing "✎ Fields" button), each gated on new `hasSpecCreatePermission`/`hasSpecEditPermission`/`hasSpecDeletePermission` flags (added next to `hasPlanManagePermission` in `App.tsx`, same `.includes(...) || SYSTEM_ADMIN` shape); a "+ Suite" button in Pane 1's header opens an inline create form (name, description, a "Parent Suite" `<select>` -- no drag-and-drop, since no such precedent exists anywhere in this app) reused for both create and rename/move. A "+ Case" button in Pane 2's header opens an inline create form. The case detail pane's title becomes an always-editable input, priority/execution_type become always-editable selects, and preconditions/summary/steps become editable (textareas / an add-remove-reorder row list, modeled on `AdminPanelModal.tsx`'s custom-field options editor with new ▲/▼ reorder buttons added) only while the latest version is `DRAFT` -- an APPROVED case shows a "Create New Draft" button instead, and a DRAFT case shows "✓ Approve". Suite and case delete both reuse the exact two-step confirm-panel pattern (`Cancel`/`Delete Anyway`) just built for custom fields, with the warning text naming every nonzero count from the new error helpers.

New tests: `packages/db/tests/test_case_versioning.repository.test.ts` (external-id sequencing, draft-from-latest copying, both `deleteWithForce` methods including a 3-level sub-suite cascade), `apps/server/tests/spec_editing.test.ts` (full route coverage: create/rename/move, the locked→draft→edit→approve lifecycle including the 422/409 edge cases, 409-then-force delete for both suites and cases with accurate counts, 403s for all 4 new keys per role). `packages/core/tests/rbac.test.ts` gained a regression test asserting the 4 `SPEC_*` keys' existing per-role grants (Admin/Test Lead: all 4; Tester: create/edit only; Viewer/Automation Service: none) now that they're finally load-bearing. `npm test`: **185/185**, all green (25 new: 14 repository + 10 route + 1 rbac regression check). `tsc --noEmit` clean on all four workspaces. Verified live in a browser: created a nested suite (parent + child), created a case with 2 steps in it, approved it (fields locked, "Create New Draft" appeared), created a v2 draft (content/steps copied), reordered steps, deleted a case with no plan links (immediate, no warning), deleted a plan-linked case (warning named the exact count, Cancel was a no-op, "Delete Anyway" removed it), deleted a suite containing 9 cases/9 plan links (aggregate warning, force-delete removed everything), and confirmed a Tester (create/edit, no approve/delete) and a Viewer (nothing) each see exactly the affordances their role grants.

## Added: machine API tokens for CI/automation callers; closed the last two auth-free routes (2026-09-18)

Elliot asked for a well-rounded feature roadmap (reporting/charts, import, export, MCP, API) and this was the agreed starting point: `apps/server/src/routes/ingestion.ts` and `apps/server/src/routes/batchExecution.ts` were the last two live routes with zero auth of any kind (flagged in "Notable gaps" since the JWT rework), and the `api_tokens` table + `API_TOKEN_MANAGE` permission had existed since the first migration/RBAC seed without a single line of code ever touching them -- the same "designed on day one, never queried" pattern this session already resurrected for role templates and custom fields.

**Design decisions locked in with Elliot:** one generic token type for v1 (prefix always `tf_ci_`, no live/ci distinction); a token's grantable capabilities are capped at the issuing admin's own effective permissions on that project at creation time; no rate limiting this pass (new gap below); token management lives in a 6th `AdminPanelModal.tsx` tab with its own project-scope picker (tokens are project-scoped, unlike every other tab).

**Critical security finding that drove the core design, verified directly against source before committing to it:** `PERMISSION_KEYS` (`packages/core/src/rbac/registry.ts`) includes the literal string `'SYSTEM_ADMIN'` as its own registry entry, and `RoleRepository.evaluatePermissions` sets `basePermissions` to the *entire* registry -- `SYSTEM_ADMIN` included -- whenever a user holds `SYSTEM_ADMIN`. So a real Admin's own effective-permissions array literally contains the string `'SYSTEM_ADMIN'`. A naive "capabilities ⊆ issuer's permissions" ceiling check would therefore let an Admin mint a token with `capabilities: ['SYSTEM_ADMIN']` -- and since `requirePermission` treats `permissions.includes('SYSTEM_ADMIN')` as an unconditional bypass on *every* route, that token would be a global, cross-project super-admin credential, completely defeating the project-scoping this feature exists to enforce. Fixed by unconditionally excluding `SYSTEM_ADMIN` from grantable token capabilities everywhere -- never offered in the UI, always rejected server-side (its own 400, checked before the ceiling comparison) even for a SYSTEM_ADMIN-holding issuer.

- New `packages/db/src/repositories/api_token.repository.ts`: tokens are `tf_ci_<64 hex chars>` (32 random bytes), hashed with plain unsalted `SHA-256` (`token_hash` has a UNIQUE index needing O(1) equality lookup at auth time -- the per-token-salted slow KDF `user.repository.ts` uses for human passwords can't be looked up by value at all; a 32-byte random token has enough entropy that this is safe, the same approach GitHub/Stripe use, and needs no new dependency). `token_prefix` stores the first 8 hex chars for display. Revocation is a soft-delete (`is_revoked` via UPDATE, never a hard DELETE) -- revoking is always immediate/safe with no "in use" collision to check, but the row's forensic value (`created_by`, `capabilities` at mint time, `last_used_at`) is exactly what you want to keep *after* revoking a suspected-compromised token.
- `apps/server/src/middleware/auth.ts`: `authenticateRequest` now sniffs the Bearer value's prefix -- `tf_ci_` dispatches to a new `authenticateApiToken` path (hash → look up → check revoked/expired → best-effort `touchLastUsed` → build a synthetic `AuthenticatedUser` with `permissions` frozen at mint time and a new `api_token: {id, project_id}` field), anything else still goes through the existing `verifyJwt` path unchanged. `requirePermission` needed zero changes, since a token's capabilities can never contain `SYSTEM_ADMIN`, its bypass clause simply never fires for one. The synthetic user's `id` is the token's own 36-char id with no prefix -- an earlier draft prefixed it (`svc_token_<id>`) and immediately hit the exact `varchar(36)` overflow this repo has now hit twice (see the dev-fixtures seed entry above); `api_token` being present is what actually signals "this is a machine identity" to code that cares, not the id string.
- New `apps/server/src/routes/apiTokens.ts`, nested under `/api/v1/projects/:projectId/api-tokens[/:id]` (not the RFC's flat `/api/v1/tokens/{id}` -- nesting means `authenticateRequest` has already resolved the issuer's project-scoped permission ceiling into `request.user!.permissions` by the time the handler runs, no redundant second lookup needed), gated by the existing `API_TOKEN_MANAGE` permission. `POST` validates name/capabilities/expiry, rejects `SYSTEM_ADMIN` outright, enforces the capability ceiling, and returns the plaintext exactly once (`{token, plaintext}`); `GET` returns metadata only plus `issuer_capability_ceiling` (bundled to save the frontend a round-trip); `DELETE` revokes. `API_TOKEN_GENERATED`/`API_TOKEN_REVOKED` were already pre-anticipated in `admin.ts`'s Security Audit Log allowlist -- zero changes needed there.
- **`ingestion.ts` -- fixed a real bug**: `parseImportRequest`'s silent fallback to an arbitrary project (`db.selectFrom('projects')...executeTakeFirst()`, picking *any* project when none was specified) is removed entirely. Both import routes now authenticate, require `IMPORT_DATA`, and resolve the target project explicitly -- a token's own bound project is authoritative (a mismatched body field is rejected, not silently overridden); a JWT caller with no project id anywhere now gets a `400` instead of a silent guess. `execute` (not `dry-run`) now logs an `IMPORT_EXECUTED` audit row.
- **`batchExecution.ts` -- fixed a real bug**: `tester_id` was `body.runner_info?.name || 'usr_ci_runner'` -- an unvalidated client-supplied string or a hardcoded literal, so every batch-recorded execution lied about who ran it. Now `request.user!.id`, matching exactly how the single-execution `POST /api/v1/executions` route already does it (see "Fixed: execution-submission route had no auth" above). Also gained the token-vs-build-project mismatch check and a new `BATCH_EXECUTION_RECORDED` audit row per call (summary counts, not per-item -- this route previously had zero audit logging at all, unlike its single-execution sibling).
- **Frontend**: new 6th `AdminPanelModal.tsx` tab, "API Tokens" -- a project-scope picker, a token list (capability pills, revoked tokens shown greyed-out rather than removed, a one-step Revoke button modeled on the Role Templates tab's simple immediate-delete pattern, no confirmation dialog since revocation has no "in use" collision to warn about), and a create form whose module-grouped capability-toggle grid excludes `SYSTEM_ADMIN` entirely and only ever renders keys present in `issuer_capability_ceiling`. On create, the plaintext is stashed in a separate `justCreatedToken` state (never merged into the token list, so it can't survive a refetch or reappear on remount) and rendered as this app's first-ever copy-to-clipboard UI (grepped for "copy"/"clipboard" beforehand -- zero prior precedent) with an explicit "shown once" warning; cleared on dismiss, tab switch, project-scope change, or modal close.

New tests: `packages/db/tests/api_token.repository.test.ts` (8 -- format/hashing, `findByHash`, per-project `listByProject` scoping and hash-leak safety, `revoke`'s wrong-project/double-revoke/nonexistent-id behavior), `apps/server/tests/api_tokens.test.ts` (7 -- full route surface including the SYSTEM_ADMIN-always-rejected case and a Test Lead hitting `CAPABILITY_CEILING_EXCEEDED`), `apps/server/tests/api_token_auth.test.ts` (5 -- dual-mode dispatch: fresh/garbage/revoked/expired tokens, `last_used_at` updates, no JWT-path regression), `apps/server/tests/batch_and_xml.test.ts` (rewritten to add Bearer auth to every existing call plus new auth-gating/project-mismatch/real-actor-id assertions for both routes). `npm test`: **371/371**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end: created a token with fewer capabilities than the admin holds and confirmed the one-time reveal/copy banner never reappears after a reload; confirmed the capability grid never renders `SYSTEM_ADMIN`; via curl, confirmed a Test Lead is rejected for a capability they don't hold and for `SYSTEM_ADMIN` itself (even as a real Admin); used a minted token against batch-execution for its own project (success, `tester_id` set to the token's real id) and a different project (`403 TOKEN_PROJECT_MISMATCH`); revoked it via the UI (one click, no dialog) and confirmed it then `401`s (`TOKEN_REVOKED`); confirmed both `API_TOKEN_GENERATED`/`API_TOKEN_REVOKED` appear correctly in the existing Security Audit Log tab with no plaintext anywhere in the diff; confirmed all three previously-auth-free endpoints (`imports/dry-run`, `imports/execute`, the batch-execution route) now `401` with no token.

## Added: flexible multi-format import wizard with interactive field mapping; unified the two custom-field systems (2026-09-19)

Elliot asked for the Import feature to be "very flexible" -- more formats, and a real dialogue when an imported column doesn't match an existing field (map to existing / drop / create new). Investigation found the backend was already substantially built (`packages/core/src/ingestion/`'s `SaxXmlParser`/`JsonSchemaParser`/`CsvParser` behind a shared `IFileParser` interface, and `apps/server/src/routes/ingestion.ts`'s `/imports/dry-run` and `/imports/execute` with a `CustomFieldMappingConfig` type already modeling `DROP`/`AUTO_CREATE`/`ROUTE_TO_EXISTING`) but had **zero frontend** (import was curl-only) and, more importantly, wrote imported custom fields through a raw, unvalidated SQL path into a third, undeclared entity type (`'TestCaseVersion'`, string-only values) that completely bypassed the validated `CustomFieldRepository`/`parseCustomFieldValue()` system already backing the Admin Panel's global Custom Fields tab and Spec-mode case detail.

**Decisions locked in with Elliot:** file-format based only, no remote/API-pull import; add **JUnit XML** and **TestRail's CSV export format** as two new parsers; **unify the two custom-field systems** (imported fields become real, validated, project-scoped custom fields); no mapping-profile persistence (every import re-resolves mappings from scratch, matching the backend's existing stateless/re-parse-per-request design); JUnit XML data (pass/fail/duration) becomes ordinary case-level custom fields through the same mapping dialogue, not real Execution records (keeps this inside the suite/case importer rather than building a second execution-focused import path).

- **Two new parsers**, `packages/core/src/ingestion/JUnitXmlParser.ts` (sax-based like `SaxXmlParser`; nests `<testcase classname="...">` by full dotted classname into suite levels; emits `junit_status`/`junit_duration_seconds`/`junit_failure_message` as ordinary custom fields; `canHandle()` disambiguates from TestLink XML via `tests=`/`classname=` attributes TestLink never has -- and is checked *before* `SaxXmlParser` in the auto-sniff order, since `SaxXmlParser`'s broad `<testsuite>` match would otherwise greedily claim JUnit files too) and `TestRailCsvParser.ts` (v1 supports only the common combined-column export shape -- one `Steps` column paired with one `Expected Result` column, both numbered-list text; the indexed-column variant like `Steps (Step 1)` is flagged with an `UNSUPPORTED_TESTRAIL_COLUMN_FORMAT` warning rather than mis-parsed; folds TestRail's `Critical` priority onto Testify's `HIGH`; **`canHandle()` always returns `false`** -- this format can never collide with generic CSV auto-detection and always requires explicit selection). Building the TestRail parser surfaced a real bug in the reused line-based CSV buffering approach: a quoted multi-line field (exactly what TestRail's Steps column needs) breaks a naive "split into lines first" strategy, since the embedded newline is inside quotes. Fixed by adding a genuine quote-aware whole-text tokenizer (`parseCsvText`/`bufferStreamToText` in a new shared `packages/core/src/ingestion/csvHelpers.ts`, alongside `parseCsvLine`/`splitSuitePath`/`slugifyColumnName` extracted from the existing `CsvParser.ts` without changing its behavior) that `TestRailCsvParser` uses; `CsvParser.ts` itself still uses the older line-based approach (untouched, proven-behavior-preserving via a new `CsvParser.test.ts` baseline written before the extraction).
- **Real custom-field type inference**: new `packages/core/src/custom-fields/inferFieldType.ts` (`inferFieldType(samples: string[])`) replaces the old hardcoded `'STRING'`/`'TEXT'` placeholder in dry-run's `unmapped_custom_fields[].detected_type` -- checks up to 5 collected samples per unmapped column against CHECKBOX (checked first, so a lone `"1"`/`"0"` infers boolean not number) → NUMBER → DATE → TEXT fallback. `SINGLE_SELECT`/`MULTI_SELECT` are deliberately never auto-inferred.
- **Unified custom-field systems**: `packages/db/src/repositories/custom_field.repository.ts` (previously hardcoded `project_id IS NULL` everywhere, global-only) now accepts an optional `project_id`/`projectId` throughout -- `listDefinitions`/`getDefinition` stay global-only by default (zero behavior change for the existing Admin Panel, which never passes the new param), a new `listVisibleToProject(projectId, entityType)` returns the union of global + that project's own definitions (global first) for the import wizard's "map to existing field" dropdown, and `setValue`/`getDefinition` gained an optional `projectId` to widen their lookup. Two required correctness fixes surfaced along the way: `deleteDefinition`'s existence check hardcoded `project_id IS NULL`, meaning a project-scoped definition could never be deleted through it (dropped the filter -- an `id` lookup is already maximally specific); and `CustomFieldRepository`'s three internal `this.db.transaction().execute(...)` calls broke when the repository was constructed with an already-open `trx` (the exact "nested transaction" class of bug this repo has hit before with `TestCaseVersionRepository`) -- fixed with a `runInTransaction()` helper that checks `this.db.isTransaction` and runs directly against it instead of nesting when already inside one. A new partial unique index `uq_custom_field_def_project_scope ON custom_field_definitions (project_id, entity_type, name) WHERE project_id IS NOT NULL` (edited into `001_initial_schema.ts` in place, alongside the existing global-scope index) enforces per-project name uniqueness without constraining global fields. Imported per-case fields now use `entity_type: 'TestCase'` (eliminating the old undeclared `'TestCaseVersion'` type entirely) with `entity_id` = the case's own id, not a version id -- matching "never version-locked" semantics of every other Spec-mode custom field value, and this is exactly what makes an imported field's value show up through the existing `GET /api/v1/test-cases/:caseId/custom-field-values` read path (used by both Spec-mode's case detail panel and the value-editing routes) with zero special-casing. Verified live: an imported "Create New" field is correctly invisible in the Admin Panel's global-only Custom Fields tab (by design -- it's project-scoped, not global) but shows up, is correctly typed, and is editable in Spec-mode's case detail for the imported case, round-tripping through a real `PUT`.
- **`apps/server/src/routes/ingestion.ts` execute handler**, previously completely unwrapped (a mid-loop error left partial writes with no rollback) and writing custom field values as raw string-only inserts: now wraps the whole handler in `db.transaction()`, routes `AUTO_CREATE`/`ROUTE_TO_EXISTING` through `CustomFieldRepository.createDefinition()`/`setValue()` (real type/regex/option validation via `parseCustomFieldValue()`), and catches a per-value validation failure (e.g. a value that doesn't match a `SINGLE_SELECT`'s configured options) without aborting the rest of the import -- the failure is counted (`skipped_custom_field_values_count`) and named (`skipped_custom_field_value_warnings[]`) in the response instead. New `GET /api/v1/imports/custom-field-options` route (gated on `IMPORT_DATA`/`CUSTOM_FIELD_MANAGE`/`SYSTEM_ADMIN` -- more permissive than the Admin-only global-fields route, since an importer needs read access to the field catalog without needing full field-management rights) backs the wizard's "map to existing" dropdown.
- **Fixed a real, unrelated pre-existing bug found while verifying this live**: `IMPORT_EXECUTED` audit log rows were being written correctly (confirmed by direct DB query) but never actually appeared in the Admin Panel's Security Audit Log tab or its `GET /api/v1/admin/audit-logs` route, because that route's `securityActions` allowlist (`admin.ts`) had simply never included `'IMPORT_EXECUTED'` -- added it.
- **`CustomFieldMappingConfig.field_type`/`UnmappedCustomField.detected_type`** switched from an ad hoc, inconsistent vocabulary (`'STRING'`/`'BOOLEAN'`/`'MARKDOWN_TEXT'`, not matching `CUSTOM_FIELD_TYPES` at all) to the real `CustomFieldType` (`'TEXT'`/`'CHECKBOX'`/etc.) -- a deliberate breaking wire-format change, safe since nothing external depended on the old one yet. `packages/db/src/types.ts`'s stale `CustomFieldDefinitionsTable` doc-comment (still listing the old vocabulary and the never-real `'TestCaseVersion'`/`'Execution'`/`'Project'` entity types) was corrected to match `CUSTOM_FIELD_ENTITY_TYPES`/`CUSTOM_FIELD_TYPES` exactly.
- **Frontend**: new `apps/web/src/components/ImportWizardModal.tsx` -- a brand-new 5-step wizard (Upload → Field Mapping → Duplicates → Confirm → Results; no wizard/multi-step pattern existed anywhere in this app before, though the tab-bar's visual style doubles as a non-interactive step indicator). Reads the file via `FileReader` into base64 and resends that same content across dry-run/execute calls (no multipart from the browser, no server-side session/ticket -- matches the backend's existing stateless-per-request design). Field-mapping step is a master-detail layout (unmapped-field list + per-field Drop/Map-to-Existing/Create-New resolution, the target dropdown grouped Global vs. This Project) styled on the Custom Fields tab's existing convention; `SINGLE_SELECT`/`MULTI_SELECT` are disabled as a "Create New" choice for now (no options-editor sub-UI yet -- mapping *to* an existing one of either type still works fully). New permission-gated "📥 Import" header button (`hasImportDataPermission`, same `.includes('IMPORT_DATA') || .includes('SYSTEM_ADMIN')` pattern as every other permission flag in `App.tsx`) opens it; `onImportComplete` calls the existing `refreshSpecTree` so Spec mode reflects new data immediately.

New tests: `packages/core/tests/{inferFieldType,csvHelpers,CsvParser,JUnitXmlParser,TestRailCsvParser}.test.ts` (40 tests total, including the `CsvParser` baseline written before its helper extraction to prove behavior-preservation). `packages/db/tests/custom_fields.repository.test.ts` gained a `describe('project-scoped definitions')` block (6 tests) covering the full scoping contract, including the DB-level partial unique index (not just the app-level pre-check) and a regression test that renaming/deleting a project-scoped field re-checks the right scope. `apps/server/tests/batch_and_xml.test.ts` gained atomicity (a later `AUTO_CREATE` failure rolls back an earlier-in-the-same-transaction successful one), per-value-skip, JUnit XML, TestRail-CSV-must-be-explicit, and `/imports/custom-field-options` auth tests, plus updated its existing AUTO_CREATE assertions for the new `entity_type: 'TestCase'`/`entity_id: caseId` behavior and a regression check that the audit log entry is visible through the real admin route. `apps/server/tests/custom_fields_admin_and_values.test.ts` gained a regression test that a project-scoped definition never leaks into the Admin Panel's global-only listing. `npm test`: **423/423**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end (via the exact requests the wizard makes, since this sandboxed browser's tooling can't drive a native file-picker dialog): dry-run correctly inferred a real type for an unmapped column; `AUTO_CREATE`-mapped an import into a new project-scoped field; confirmed it does **not** appear in the Admin Panel's global Custom Fields list (correct -- project-scoped, by design) but does appear, correctly typed, and is editable via a real `PUT`, in Spec-mode's case detail panel; confirmed the Security Audit Log now shows `IMPORT_EXECUTED` (after fixing the allowlist bug above); confirmed a Viewer sees neither the Import nor Admin Panel buttons.

Known v1 limitations, deliberately not built here: no UI for per-case duplicate-resolution overrides (only the global default action); no options-editor for creating a new `SINGLE_SELECT`/`MULTI_SELECT` field via import; TestRail's indexed step-column export variant isn't parsed (flagged with a warning instead); no mapping-profile persistence across separate imports (each import re-resolves from scratch, per the locked-in decision).

## Added: flexible export -- suite/case definitions and execution results, JSON/CSV (2026-09-21)

Elliot asked for Export to be "rather flexible" too, mirroring Import. Investigation found this was a clean greenfield build: `EXPORT_DATA` already existed as an RBAC permission (`packages/core/src/rbac/registry.ts`, already granted to Admin/Test Lead/Tester/Viewer by default) but was checked by zero routes, and no export route/service/UI existed anywhere. The planning docs disagreed on scope (the roadmap sketched a single CSV-only `GET /exports/csv`; the RBAC threat-model doc described exporting "suites, plans, and execution metrics" plus audit logging and rate limiting) -- resolved in favor of the richer scope.

**Decisions locked in with Elliot:** export both (a) suite/case **definitions** (suites, cases, versions, steps, custom field values) and (b) **execution results** (a Build's executions -- verdicts, durations, notes, step results), as two distinct export "kinds," not one combined format; **Native JSON and CSV only** (no XML/XLSX this pass); **round-trip fidelity** for JSON (ids, exact priority/status values, typed custom-field values with field metadata -- genuinely useful as a backup or for moving data between projects, not just a report); **no rate limiting**, deferred as a documented gap the same way the machine-API-tokens feature deferred it.

- New module `packages/core/src/export/` (mirrors `ingestion/`'s layout): `types.ts` defines `DefinitionsExportBundle`/`ExecutionResultsExportBundle` and an `IFileSerializer` interface, `JsonExportSerializer.ts` (trivial -- full fidelity by construction), `CsvExportSerializer.ts`. The CSV definitions export deliberately emits the **exact header set `CsvParser.ts`'s importer already recognizes** (`Suite Path,External ID,Title,Summary,Preconditions,Importance,Execution Type,Step Number,Action,Expected Result` + `cf_<name>` columns), one row per step with case-level fields repeated -- so a CSV export is directly re-importable through the existing importer with **zero new import-side code**, verified end-to-end by a test that exports a project, imports the CSV into a second project, and asserts the data round-trips. Two lossiness/collision risks were verified against the actual importer code (not assumed) and are surfaced in the Export modal's CSV helper text and below: `Importance` folds anything that isn't exactly `HIGH`/`MEDIUM`/`LOW` to `MEDIUM` on reimport (a `CRITICAL` priority silently becomes `MEDIUM`), and a custom field whose name collides with a reserved substring the importer checks first (`title`/`suite`/`action`/`result`/etc.) will be miscategorized as that built-in column rather than preserved as a custom field. `environment_tags` (not `custom_fields_snapshot` -- see below) is CSV-omitted for execution results (no natural flat shape for an arbitrary map).
- **New batched repository methods**, all following the same "one query + `Map`-grouping" pattern `TestCaseRepository.findByProjectWithLatestVersion` already established, added specifically because export can touch hundreds of cases/executions in one request and the existing single-entity methods would mean one round-trip per row: `CustomFieldRepository.getValuesForEntities(entityType, entityIds, projectId?)`, `TestCaseVersionRepository.findByIds(versionIds)`/`getStepsForVersions(versionIds)`, `ExecutionRepository.getExecutionStepsForExecutions(executionIds)`.
- New `apps/server/src/routes/exports.ts`, nested under `/api/v1/projects/:projectId/exports/...` (matching `apiTokens.ts`/`specEditing.ts`'s convention, not `ingestion.ts`'s ad hoc manual check) so `requirePermission('EXPORT_DATA', ...)` resolves project-scoped overrides automatically as a Fastify preHandler. `POST .../exports/definitions` supports three scopes -- `PROJECT` (everything), `SUITE` (one subtree, via `TestSuiteRepository.getTree(projectId, suiteId)`), and `PLAN` (a plan's linked cases at their **pinned** version, via `TestPlanRepository.getPinnedCases` + the new `findByIds`/`getStepsForVersions` -- deliberately not each case's *latest* version, since the whole point of exporting a plan is "what was actually locked into it"; a regression test re-versions a case after pinning and asserts the export still reflects the pinned content) -- plus an optional `APPROVED_ONLY` status filter (suites are kept in the tree even when emptied by the filter, for structural fidelity). `POST .../exports/execution-results` takes `{plan_id, build_id}` and validates build↔plan↔project consistency by mirroring `batchExecution.ts`'s existing join/check pattern. Both routes are the **first non-JSON responses in this codebase** -- `reply.header('Content-Type', ...).header('Content-Disposition', 'attachment; filename="..."').send(rawString)` -- confirmed empirically to work correctly (Fastify doesn't run its JSON serializer once `Content-Type` is set explicitly). A small new `GET .../plans/:planId/builds` route backs the Export modal's Build picker (no existing lightweight route listed just a plan's builds -- the only other caller of `BuildRepository.findByTestPlan` is the much heavier `GET .../test-plans/:planId/cases`).
- Both export routes write a `DATA_EXPORTED` audit log row (`diff: {export_kind, format, scope/plan+build, record_count}`). **Added `'DATA_EXPORTED'` to `admin.ts`'s `securityActions` allowlist in the same change** -- this directly avoids repeating the exact bug this session already hit once for `IMPORT_EXECUTED` (written correctly but invisible in the Security Audit Log tab because the allowlist simply omitted it, only caught during manual verification); a regression test hits `GET /api/v1/admin/audit-logs` after an export and asserts the entry is there, and this was also confirmed live in a browser in this same pass rather than needing a follow-up fix.
- **Frontend**: new `apps/web/src/components/ExportModal.tsx` -- a **single-step modal**, not a wizard (no dry-run/field-mapping/duplicate-resolution equivalent is needed for a read-only export), reusing `ImportWizardModal.tsx`'s established style conventions. An Export-kind toggle (Definitions / Execution Results) switches the visible scope controls; Suite options come from the existing `GET .../spec-tree` route, Plan options from `GET .../plans`, Build options from the new `GET .../plans/:planId/builds` route. First-ever download pattern in this frontend (confirmed zero prior `Blob`/`createObjectURL`/`<a download>` precedent): `fetch` → `res.blob()` → parse the filename out of the `Content-Disposition` response header → `URL.createObjectURL` + a synthetic `<a download>` click → `URL.revokeObjectURL`. New permission-gated "📤 Export" header button (`hasExportDataPermission`, same pattern as `hasImportDataPermission`), inserted right after the Import button.

New tests: `packages/core/tests/{JsonExportSerializer,CsvExportSerializer}.test.ts` (9), new `describe` blocks in `packages/db/tests/{custom_fields.repository,test_case_versioning.repository,repositories}.test.ts` (6) for the new batched methods (each asserting the batched result matches N individual calls), `apps/server/tests/exports.test.ts` (12, new file -- permission gating, all 3 definitions scopes in both formats, the PLAN-scope pinned-version regression test, the `APPROVED_ONLY` filter, custom field values, the audit-log-visible-via-admin-route regression test, the CSV-round-trips-through-the-real-importer proof, execution-results in both formats plus the build/plan/project-mismatch 404, and the new builds-listing route). `npm test`: **449/449**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end: exported a project's definitions as JSON and CSV (both downloaded and were well-formed, confirmed via direct fetch inspection since this sandboxed browser's tooling can't drive a native save-file dialog to inspect the actual downloaded bytes); recorded a real execution via the hotkey verdict flow and exported the build's execution results in both formats, confirming the real verdict/tester/notes appeared; confirmed `DATA_EXPORTED` appeared in the Security Audit Log immediately after each export with accurate diffs; confirmed a Viewer (holds `EXPORT_DATA` but not `IMPORT_DATA`/`SYSTEM_ADMIN`) sees only the Export button, not Import or Admin Panel, and can successfully export.

Known limitations, deliberately not built here: no rate limiting on the export routes (same deferred-gap treatment as machine API tokens -- see below); CSV's `Importance`-folding and reserved-substring custom-field-column collision risks (both pre-existing importer behaviors, not new); no XML or XLSX export format; execution-results export has no CSV import counterpart (there's no CSV importer for executions, only the JSON `BatchExecutionRequest` path).

## Added: thorough reporting -- verdict breakdown, execution trend, coverage, slowest/flakiest tests (2026-09-21)

The last item on the original feature roadmap (Import/Export/API tokens already shipped). This was the least-specified of the four going in -- no charting library existed in the frontend, and no aggregation/grouping SQL existed anywhere in this codebase's production code (`count`/`groupBy`/`sum` had only ever appeared in test-file row-count assertions). Building it also surfaced and fixed a real, pre-existing data-quality bug that had nothing to do with charting per se.

**Decisions locked in with Elliot:** add **Recharts** (`^2.15.4`) as the frontend's first charting library; four report types -- verdict breakdown (Build-scoped), execution trend across the last N builds (Plan-scoped), coverage by suite (Plan-scoped, flat not cumulative), and slowest/flakiest tests (Build- or Plan-scoped); single-project scope for v1, matching every other feature this session; fix `execution_duration_ms` fabrication as part of this work rather than filing it as a separate gap.

- **Fixed a real data-quality bug**: `execution_duration_ms` was fabricated at two independent call sites that both build raw insert objects directly rather than going through `ExecutionRepository.create`/`createBatch` -- `server.ts`'s single-execution route defaulted to a hardcoded `450`, and `batchExecution.ts`'s batch route defaulted to `0`. Neither reflects a real measurement, and nothing before this feature ever read the column in a way that would have surfaced the lie. Fixed by making the column genuinely nullable (`packages/db/src/migrations/001_initial_schema.ts`, `execution_duration_ms` dropped its `NOT NULL DEFAULT 0`) and switching both sites' `|| <fabricated value>` to `?? null` -- a caller that doesn't report a real duration now honestly records "not measured" instead of a plausible-looking fake number. Every duration-based reporting query filters `WHERE execution_duration_ms IS NOT NULL` explicitly, so a null can never silently pollute an average or a "slowest tests" ranking.
- **First aggregation/grouping SQL in this codebase's production code**, and the first use of window functions -- empirically verified against this repo's exact Kysely/PGlite versions with throwaway scripts before committing to the approach (both compiled SQL and results checked by hand), since there was zero existing precedent to lean on. `packages/db/src/repositories/execution.repository.ts` gained three new methods: `getLatestExecutionsForPlanAcrossBuilds(planId, buildIds)` (the shared building block for both verdict-breakdown and trend -- `ROW_NUMBER() OVER (PARTITION BY test_plan_case_id ORDER BY execution_timestamp DESC, created_at DESC)` in a CTE per build, looped over `buildIds` rather than one cross-build raw-SQL query, since `buildIds` is always small and bounded by the route's own `limit`), `getAverageDurationByPlanCase(planId)` (plain `avg`/`count`/`groupBy`, excluding nulls), and `getVerdictVolatility(scope)` (`LAG(verdict) OVER (PARTITION BY test_plan_case_id ORDER BY execution_timestamp)` plus a `SUM(CASE WHEN ...)` -- the one narrow, justified raw `sql` template fragment, matching this file's existing DDL-only precedent for raw SQL). `packages/db/src/repositories/test_suite.repository.ts` gained `getCoverageByPlan(projectId, planId)`, a flat per-suite `GROUP BY` -- deliberately not reusing `testPlanCases.ts`'s `annotateTreeCounts()`, which is cumulative up the suite tree for a different UI (the Specification-mode tri-state indicator), not this flat bar chart. New index `idx_executions_timestamp` backs all of the above.
- New `packages/core/src/reporting/` module (`flakiness.ts`'s `computeFlakinessScores` -- default `minExecutions: 2`, since a single execution has no prior verdict to diverge from; `trend.ts`'s `computeTrendPoints` -- safe division, zero-case/zero-execution builds never produce `NaN`), pure and independently unit-tested, mirroring `export/`'s module shape.
- New `apps/server/src/routes/reports.ts`, nested under `/api/v1/projects/:projectId/reports/...` (`verdict-breakdown`, `trend`, `coverage`, `test-health`), all gated on `SPEC_VIEW` -- already the broadest "can see this project's data" permission, held by all 5 default roles including Viewer, so this needed no RBAC registry change. Because every default role holds it, none of them can exercise the 403 path -- `apps/server/tests/reports.test.ts` creates a throwaway custom role via the existing role-template API with `SPEC_VIEW` deliberately omitted to test that.
- **Frontend**: new `apps/web/src/components/ReportingModal.tsx` (960px full-screen overlay, following `ExportModal.tsx`'s shell/style constants), a Project/Plan/Build scope-picker row plus a 2x2 grid of independently-fetching cards -- Verdict Breakdown (Recharts donut `PieChart`), Execution Trend (Recharts `BarChart`, `pass_rate` 0-100%), Coverage by Suite (Recharts stacked horizontal `BarChart`), and Slowest+Flakiest Tests (plain sorted tables, not charts -- exact numeric columns read better as tables at this list size than as bars). New `hasSpecViewPermission` flag and a "📊 Reports" header button in `App.tsx`, inserted between Export and Admin Panel.

New tests: `packages/db/tests/execution_reporting.repository.test.ts` (7, hand-seeded known datasets for all three new `ExecutionRepository` methods), a new `TestSuiteRepository.getCoverageByPlan` case in `packages/db/tests/repositories.test.ts`, `packages/core/tests/reporting.test.ts` (9, pure unit tests for the flakiness/trend math), `apps/server/tests/reports.test.ts` (9 -- permission gating via the throwaway-custom-role technique above, each of the 4 endpoints against inline-seeded known data, and regression tests that both duration-fabrication sites now store real `null`). `npm test`: **475/475**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser: recorded real executions via the hotkey flow and confirmed the donut/trend/coverage/test-health cards all reconcile with what was just recorded (including real, non-fabricated durations in the Slowest table); confirmed the Build selector only re-fetches Build-scoped cards while Plan-scoped ones hold steady; confirmed a custom role without `SPEC_VIEW` gets both a 403 from the API and a hidden "📊 Reports" button in the UI; confirmed via curl that an execution posted with no `execution_duration_ms` stores `null`, not the old fabricated `450`.

**Notable gap surfaced, not fixed here** (closed 2026-10-06, see "Reports overhaul, phase 3"): `docs/rfc_04_rbac_security_matrix.md`'s threat-model section names 6 specific attack vectors (spec tampering, verdict spoofing, mass export exfiltration, privilege escalation, token leakage, brute-force/DoS) but has no entry for this new aggregate-data read surface -- worth a 7th entry (something like "reporting/analytics data exposure") next time that doc gets revisited, but out of scope to add unprompted here.

## Fixed six Spec-mode case-editing UX issues, including a real session bug (2026-09-21)

Enter now submits the Suite/Test Case name fields, the case-title field autofocuses when the create-case form opens, new-case priority now defaults to `MEDIUM` (was `HIGH`, client and server-side fallback both changed), "+ Add Step" now focuses the new row's Action field, and "Save Steps" moved to the bottom of the steps editor. The sixth item was a real bug, not a UX tweak: `handleSaveSteps` and its four sibling save handlers (`handleUpdateCaseField`, `handleCreateDraft`, `handleApproveVersion`, `handleSaveVersionContent`) had no 401 handling at all, so an expired 15-minute JWT surfaced as a raw `"Unauthorized: Token expired"` server string instead of logging the user out cleanly -- these handlers are especially prone to it since drafting/reordering steps is pure client-side state with zero requests, so Save is often the first request issued after a long idle-but-editing session. Fixed with a shared `handleAuthExpiry()` helper (`apps/web/src/App.tsx`, mirrors `submitVerdict`'s existing 401 branch) wired into all five handlers. `npm test`: 475/475. Verified live: recorded the exact repro (corrupted the stored token, clicked Save Steps, got a clean logout instead of the raw error) and confirmed all five other fixes in a real browser session.

## Added: real Test Plan create/edit/delete, and made Spec mode reactive to plan changes (2026-09-21)

Elliot asked whether the stack could make Spec mode's "In Plan" badges/`+ Add` affordance update immediately when the last plan for a project is deleted (should clear) or a first plan is created (should reactivate) -- with "or does our stack not support that?" as an open question. Investigation found the premise didn't hold: Test Plan create/edit/delete (the toolbar next to the Plan dropdown) was **100% client-side mock state** -- `EntityManagementModal`'s `handleSaveEntity` PLAN branch never called the backend at all (no `POST`/`PUT`/`DELETE /api/v1/projects/:id/plans[...]` route existed anywhere), the exact "fake client-only pattern" this file has already flagged and fixed for RBAC, custom fields, and Suite/Case editing -- Elliot chose to build it properly (Recommended) rather than just patch around it.

- **`TestPlanRepository.create`/`update`/`delete` existed since the very first migration but were never called by any route** -- yet another instance of the "designed on day one, never queried" pattern (see RBAC/custom-fields/API-tokens entries above). Resurrected via new `POST`/`PUT`/`DELETE /api/v1/projects/:projectId/plans[/:planId]` routes (`apps/server/src/routes/projects.ts`), gated on `PLAN_MANAGE` -- whose registry description ("Create test plans and manage which test cases are in one") already named this exact capability.
- New `TestPlanRepository.deleteWithForce`, modeled directly on `TestSuiteRepository`/`TestCaseRepository`'s existing warn-then-confirm shape: without `force`, a plan with builds or pinned cases is left untouched and the blocked counts are reported; with `force` (or an empty plan), it deletes every execution under the plan's builds (their `execution_steps` cascade automatically), then the builds, then the plan's `test_plan_cases` links, then the plan itself -- ordered to respect `builds.test_plan_id`/`test_plan_cases.test_plan_id`/`executions.build_id` all being `ON DELETE RESTRICT`. New `sendPlanInUseError` (`errors.ts`) names the plan and counts, matching `sendSuiteInUseError`'s just-updated convention (`Test Plan {name} still contains {N} builds, {N} plan-linked cases...`).
- **The actual root cause of the "stale badges" symptom, once real deletes existed to test against**: `refreshSpecTree` required `selectedPlanId` to be truthy before fetching at all, even though `GET .../spec-tree`'s `plan_id` query param was already optional server-side (every case just comes back `in_plan: false` without it -- confirmed by reading the route, not assumed). Relaxed the guard to only require `selectedProjectId`, so Spec mode still loads real suites/cases (correctly annotated as not-in-plan) when a project has zero plans, instead of leaving whatever was last fetched for a since-deleted plan stale on screen. Also fixed a real bug in `loadPlans`: `if (data.plans.length > 0)` skipped both `setPlansList`/`setSelectedPlanId` entirely when a project's plan list came back empty, leaving `selectedPlanId` dangling on a stale id indefinitely -- now always sets the list and clears `selectedPlanId` to `""` when there are none.
- **Frontend**: `handleSaveEntity`'s PLAN branch rewritten to call the real routes (fire-and-forget async, matching how the modal already doesn't await `onSave`); a new `deletePlanPrompt` state + confirm banner (rendered below the header, `Cancel`/`Delete Anyway`) reuses the exact two-step warn-then-force pattern already established for Suite/Case delete, since a real plan can now genuinely have builds/executions attached. New `applyPlanDeletedLocally` helper clears `selectedPlanId` to `""` when the deleted plan was the last one, rather than falling back to a plan that may not exist. `EntityManagementModal.tsx`'s Plan status dropdown dropped the `"DRAFT"` option, which was never in `TestPlanRepository`'s real `'ACTIVE' | 'LOCKED' | 'ARCHIVED'` status union -- a UI/schema drift only visible once this path was ever exercised against the real backend.
- **Scope note**: `PROJECT` and `RUN` (Build) entity types in `EntityManagementModal`/`handleSaveEntity` still use the identical fake client-only CRUD pattern -- confirmed to have the same shape of bug, but out of scope here since only Test Plans were asked about. Worth the same treatment later.

New tests: a `TestPlanRepository.deleteWithForce` `describe` block in `packages/db/tests/test_case_versioning.repository.test.ts` (5 tests -- empty-plan immediate delete, blocked-with-counts, force-cascade, build-only-no-cases blocking, missing-plan), and a `describe` block in `apps/server/tests/spec_and_plan_curation.test.ts` (7 tests -- `PLAN_MANAGE` gating, create + immediate listing, 400s for missing name/invalid status, update, 404 cross-project, blocked-then-forced delete against the real seeded plan/build/execution, and an empty throwaway plan deleting immediately). `npm test`: **487/487**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end: deleted the seeded plan (blocked with the real message naming 1 build/10 plan-linked cases, then force-deleted), confirmed all 10 cases immediately flipped from "✓ In Plan" to "+ Add" with zero manual reload; created a new real plan and confirmed "+ Add" immediately worked (a real `POST .../test-plans/:id/cases` succeeded) with no reload needed either; confirmed the changes described in the previous dated entry (auto-grow textareas, steps-autosave-on-blur) alongside this, including that edits survived a full page reload.

## Added: auto-growing textareas and autosave-on-blur for the step editor (2026-09-21)

Two more Spec-mode requests from the same session as the Plan CRUD work above: Summary/Preconditions/Action/Expected Result textareas should expand to fit their content instead of scrolling, and steps should save automatically per-field rather than needing an explicit "Save Steps" click.

- New `autoGrowTextarea(el)` helper in `App.tsx` (reset `height: auto` then set it to `scrollHeight` -- the reset is what allows shrinking back down too, not just growing, since `scrollHeight` never reports smaller than the element's current height). Wired to all four fields via a mount-time `ref` callback (so a field that already has long content shows fully expanded immediately, not just after the first keystroke) plus `onInput` while typing. `resize: "none"` replaces `resize: "vertical"` on all four, since a manual drag-resize would otherwise fight the next keystroke's auto-size.
- `handleSaveSteps` renamed `saveSteps`, now takes an optional explicit steps array so a structural change (`removeStep`/`moveStep`) can save the freshly-computed array as a plain synchronous call immediately after `setStepsDraft`, rather than nesting an async fetch inside `setStepsDraft`'s own updater callback (impure, and risky under React StrictMode's intentional double-invocation of updaters) or racing `stepsDraft`'s stale closure value. Each Action/Expected Result `<textarea>` gained `onBlur={() => saveSteps()}`, matching Summary/Preconditions' existing silent-autosave convention exactly (no toast on success, same as those two fields already did). The "Save Steps" button was removed entirely and replaced with a small "Saving…" indicator that only appears while a save is in flight.

No new automated tests (pure frontend behavior with no new backend surface -- covered by the existing `handleSaveAuthExpiry`/route tests already exercising the same PUT endpoint). Verified live in a browser: typed multi-line content into Summary and a step's Expected Result and watched both fields grow to fit with no scrollbar; confirmed two `PUT .../test-case-versions/:id` calls fired from field blurs alone, with no button ever clicked; reloaded the page and confirmed both edits persisted and rendered already-expanded on load (proving the mount-time ref sizing, not just the live-typing path).

## Added: real Test Run (Build) CRUD; fixed the Plan-delete double-dialog and message wording (2026-09-24)

Three follow-ups to the Test Plan CRUD work above, all from the same live-testing pass: Test Runs needed the identical real-backend treatment Test Plans just got (confirmed via investigation: `BuildRepository.create/update/delete` were exactly as dormant as `TestPlanRepository`'s had been, `handleSaveEntity`'s RUN branch was still 100% fake client-side state); the Plan-delete-with-content warning's second sentence read like a raw API hint ("Pass force=true...") instead of a real confirmation; and deleting a plan with content showed **two** confirmation dialogs back to back (`EntityManagementModal`'s generic "Are you sure?" modal, then the informative blocked-with-counts banner) when it should show exactly one.

- **Real Test Run CRUD**: new `POST`/`PUT`/`DELETE /api/v1/projects/:projectId/plans/:planId/builds[/:buildId]` routes (`apps/server/src/routes/projects.ts`), gated on `BUILD_MANAGE` -- already registered/seeded (held by Admin/Test Lead/Automation Service) since the RBAC feature, just never had a route to gate. New `BuildRepository.deleteWithForce` (`packages/db/src/repositories/build.repository.ts`), same warn-then-confirm shape as the Suite/Case/Plan versions: blocks on recorded executions without `force`, cascades (delete executions, their `execution_steps` cascade automatically, then the build) with it. New `sendBuildInUseError` (`errors.ts`). The DB already enforced `uq_build_plan_name` (a run's name is unique per-plan, confirmed in the initial migration) -- the create route now surfaces a real `409` on that constraint instead of a raw Postgres error. **Runs were already correctly plan-scoped for reads** (`GET .../plans/:planId/builds` existed from the Export feature, and `refreshExecutionWorkspace`'s own per-plan build fetch already worked) -- the gap was entirely on the write side. **Plan-delete cascading Runs was also already true** before this entry -- `TestPlanRepository.deleteWithForce` (built for the Plan CRUD feature above) already deletes every build under a force-deleted plan; confirmed with a new regression test rather than assumed.
- **Frontend**: `handleSaveEntity`'s RUN branch rewritten to call the real routes (CREATE/EDIT only -- DELETE bypasses the modal, see below); a run always belongs to whichever plan is currently selected, with no plan-picker needed in the modal (same implicit-scoping pattern Suite creation already uses for the selected project). `EntityManagementModal.tsx`'s Run status dropdown dropped `"IN_PROGRESS"`, which was never in `BuildRepository`'s real `'OPEN' | 'CLOSED'` status union -- the same UI/schema drift bug fixed for Plan's `"DRAFT"` option in the previous entry, caught the same way (only visible once the path was wired to a real backend). New `applyPlanDeletedLocally` behavior: when a project's last plan is deleted, `runsList`/`selectedRunId` are now explicitly cleared too (previously only `selectedPlanId` was) -- without this, a stale, now-actually-deleted Run stayed shown in the dropdown forever, since `refreshExecutionWorkspace` self-guards on `!selectedPlanId` and never touches it again once there's no plan.
- **Removed the duplicate delete-confirmation dialog for Test Plans** (and built Test Run delete the same way from the start, so it never had the bug to begin with): both `handleDeletePlanClick`/`handleDeleteRunClick` now attempt the real (non-force) delete immediately on the trash-icon click -- no `EntityManagementModal` step first. The existing blocked-with-counts banner (`deletePlanPrompt`/new `deleteRunPrompt`) is the only confirmation ever shown, exactly matching how Suite/Case delete already worked (immediate delete for empty content, one informative banner with Cancel/"Delete Anyway" when blocked). `handleSaveEntity`'s PLAN/RUN branches now only handle CREATE/EDIT.
- **Reworded the Plan-in-use message**: `sendPlanInUseError`'s second sentence changed from `"Pass force=true to delete it anyway and permanently discard all of it."` to `"Are you sure you want to delete the test plan with its builds and links to test cases?"`, per direct request -- the first sentence (still contains N builds, N plan-linked cases...) is unchanged. `sendBuildInUseError` uses the equivalent phrasing for Runs from the start.

New tests: a `BuildRepository.deleteWithForce` `describe` block in `packages/db/tests/test_case_versioning.repository.test.ts` (4 tests), and a `describe` block in `apps/server/tests/spec_and_plan_curation.test.ts` (8 tests -- `BUILD_MANAGE` gating, create + immediate listing, 400s for missing name/invalid status, 409 for a duplicate name within the same plan, update, 404 cross-plan, blocked-then-forced delete against a real recorded execution, an empty run deleting immediately, and an explicit regression test that force-deleting a plan really does delete its runs too). `npm test`: **499/499**, all green. `tsc --noEmit` clean on all four workspaces. Verified live in a browser: deleted the seeded plan and confirmed exactly one dialog appeared with the reworded merged message ("Test Plan Sprint 42 Regression Plan still contains 1 build, 10 plan-linked cases. Are you sure you want to delete the test plan with its builds and links to test cases?"), confirmed the Run dropdown cleared immediately alongside the Plan dropdown (not just the Plan); created a new plan and a new real run under it (persisted, correctly scoped, `IN_PROGRESS` no longer offered); deleted the empty run immediately with no dialog, matching Suite/Case's established pattern.

## Fixed: stale Plan/Run dropdown data leaking across projects; "No test plan set" warning; warning banners recolored (2026-09-25)

Elliot reported "test runs can exist independently of test plans" still happening despite the previous entry's real Run CRUD. Investigation (and a live repro against his own running dev server, with his explicit go-ahead) found the actual remaining gap wasn't in the backend at all -- `builds.test_plan_id` is `NOT NULL`, so a Run genuinely cannot exist without a real Plan at the DB level -- it was two frontend staleness bugs that made it *look* that way:

- **`runsList`/`selectedRunId` started from hardcoded fake seed data** (`bld_01`/`bld_02`/`bld_03`) that nothing ever cleared before the real bootstrap fetch completed. Changed both to start empty, and added one reactive `useEffect` (`if (!selectedPlanId) { setRunsList([]); setSelectedRunId(""); }`) as the single catch-all for every path that can leave `selectedPlanId` empty -- covers the plan-delete path (already explicitly handled in `applyPlanDeletedLocally`) plus any future one, rather than relying on each call site to remember.
- **`loadPlans` only updated state on a successful (`res.ok`) response** -- reproduced live: switching to a project whose `GET .../plans` call fails (e.g. a fake `PROJECT`-branch id, since `PROJECT` create/edit/delete is still the one remaining client-side-mock entity type -- see below) left `plansList`/`selectedPlanId` on whatever the *previous* project had, and therefore `runsList` too, showing a Run that had nothing to do with the currently selected project. Now the `else`/`catch` branches also clear `plansList`/`selectedPlanId` to empty, which the new reactive effect above then propagates to clear `runsList` too.
- **New "No test plan set" warning**: the "+ Create New Test Run" button now checks `selectedPlanId` before opening the create-run modal; with none selected, it shows a `noPlanSetWarning` banner in the exact same slot `deletePlanPrompt`/`deleteRunPrompt` already use (directly below the header), with a single "OK" dismiss button instead of a destructive action.
- **All "Confirm Deletion"-style warning banners recolored** to a deep amber/yellow (`#78350f` background, `#92400e` border, `#fbbf24` label text, `#fde68a` body text) per direct request -- previously they used the same dark slate (`#111827`) as ordinary panels, distinguished only by a small amber "⚠️" label, easy to miss at a glance. Covers all 5 instances: `deletePlanPrompt`, `deleteRunPrompt`, `deleteSuitePrompt`, `deleteCasePrompt` (`App.tsx`), and the custom-field `deleteFieldPrompt` panel (`AdminPanelModal.tsx`, whose surrounding card background is now conditional on whether it's showing the warning). Error banners (red, e.g. `specEditError`) were deliberately left alone -- the request was about warnings specifically, and red already reads as more severe than a recolored amber would.

`npm test`: **499/499** effectively (498 + the same pre-existing flaky 1000-item batch timeout under parallel test-file load, confirmed passing in isolation as it has every time this has come up before). `tsc --noEmit` clean on all four workspaces. Verified live in a browser against Elliot's own running dev server (with his explicit go-ahead, minimal throwaway actions only): clicking "+ Create New Test Run" with no plan selected showed the new deep-yellow "No test plan set" banner; created a real plan + run from scratch and confirmed the plan-delete warning showed the same recolored banner with the right blocked count; confirmed force-deleting that plan cascaded the run too and cleared both dropdowns immediately; reproduced the stale-Run bug live by creating a throwaway fake project (exercising the still-unfixed `PROJECT` mock-CRUD path) and confirming the old code left a stale Run from a different project showing, then confirmed the fix.

- **Scope note**: `PROJECT` remains the one entity type in `EntityManagementModal`/`handleSaveEntity` still using the fake client-only CRUD pattern (per the previous entry) -- this session's repro leaned on that exact gap to reliably trigger the stale-data bug, underscoring it's worth the same real-backend treatment next.

## Fixed four Execution-mode/Plan-deletion UX issues; found and fixed a real Plan-dropdown race bug along the way (2026-09-25)

Four small, independent requests from the same live-testing session: the Run dropdown didn't clear when switching to a plan with zero runs; Ctrl+Enter always just advanced to `selectedIndex + 1` instead of jumping to the next suite/folder; the Plan-deletion warning's count/wording was off; and the "no plan set" banner had a trailing clause Elliot wanted dropped.

- **Stale Run dropdown, fixed**: `refreshExecutionWorkspace` (`apps/web/src/App.tsx`) had `if (builds.length > 0) { setRunsList(...); setSelectedRunId(...) }` — the same "guard skips setters, leaves stale state" bug class already fixed twice before for `loadPlans` (see the Plan/Run CRUD entries above), just triggered here by switching to a *real* plan that has zero runs rather than having no plan at all. Both setters now run unconditionally, with `selectedRunId` explicitly cleared to `""` when the new plan's build list is empty. The function's `catch`/fallback path got the same treatment for consistency, even though not separately reported.
- **Ctrl+Enter now jumps by suite/folder, not by raw array order**: `workspace.cases` is plan-case append/insertion order, not suite-grouped (confirmed via investigation before assuming otherwise — individually-added cases keep pin order, suite-cascade-added cases all collide at `position: 0` and sort by `external_id` among themselves, interleaving suites). New `apps/web/src/utils/executionCaseOrder.ts` (first file in a new frontend `utils/` directory, since this is UI-flow logic rather than domain logic that belongs in `packages/core`) — `buildExecutionCaseOrder` re-groups the same cases (by index into the original array, so `selectedIndex`-based code needs no changes) into real suite-tree pre-order, reusing the existing `suiteNodes`/`flattenSuiteOptions` machinery and each case's already-populated `test_suite_id`; `nextExecutionCaseIndex` advances within that order and wraps from the last case in the last folder back to the first case in the first folder. A suite with zero cases simply contributes nothing, which is "skip empty folders" with no special-casing. 10 new unit tests in `apps/web/src/tests/executionCaseOrder.test.ts`. Wired into `onSubmitNotes` in place of the old flat `selectedIndex + 1`.
- **Plan-deletion wording**: `sendPlanInUseError` (`apps/server/src/errors.ts`) now reads `"Test Plan {name} still contains {N} test cases. Are you sure you want to delete the test plan with its test runs and links to test cases?"` — using the plan-linked-case count (previously the message used whichever counts were nonzero, worded around "builds"). `invalid_params` still reports the full build/case/execution breakdown for API consumers.
- **"No plan set" banner shortened**: dropped the trailing `"-- a run always belongs to one."` clause, per direct request.
- **Found and fixed live, not part of the original four asks**: verifying the Run-dropdown fix required switching between plans on a fresh page load, which surfaced the Plan `<select>` rendering with zero options despite the backend correctly returning plans — `loadPlans` had no request-sequence guard, unlike `refreshSpecTree`/`refreshExecutionWorkspace` (see the Spec/Execution mode toggle entry above), even though `selectedProjectId` goes through the exact same fake-seed → real-id bootstrap sequence those two already guard against. A fast-resolving stale call (even one for an abandoned fake project id) could resolve after the real one and silently wipe `plansList` back to empty. Fixed with a `plansRequestSeq` ref, same pattern as the other two. Confirmed by reproducing the race on a clean page load before the fix and confirming it was gone after.

`npm test`: **509/509**, all green (10 new: `executionCaseOrder.test.ts`). `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end: created two plans (one with a run, one without) and confirmed switching between them correctly blanked/restored the Run dropdown with no staleness in either direction, including on a fresh page load (exercising the `loadPlans` race fix); built a 3-suite plan (populated suite A, empty suite B, populated suite C) and confirmed Ctrl+Enter from the last case in suite A jumped straight to the first case in suite C (skipping empty suite B), and confirmed Ctrl+Enter from the very last case overall wrapped back to the first case in suite A; force-deleted the seeded plan (10 plan-linked cases) and confirmed the reworded message ("...still contains 10 test cases. Are you sure you want to delete the test plan with its test runs and links to test cases?"); confirmed the "no plan set" banner reads "Select or create a test plan before creating a test run" with no trailing clause.

## Fixed a real project-switch race; added SPEC_AUTO_APPROVE; added active-suite highlighting in Execution mode (2026-09-25)

Three follow-up requests from the same live-testing session as the previous entry: the Run dropdown still leaked a stale run across a *project* switch (not just a plan switch, which the previous entry fixed), a request for a permission that skips the draft-review step on case creation, and a request to visually surface which suite/folder a case being executed lives in.

- **Real bug, reproduced live before fixing**: switching directly from a project with a plan+run selected to a project with zero plans correctly blanked the Plan dropdown, but left the previous project's Run showing. Root cause: the effect that calls `refreshExecutionWorkspace()` (`apps/web/src/App.tsx`) fires on `selectedProjectId` changing, independent of `selectedPlanId` -- so it fires once immediately with the *old* project's still-current `selectedPlanId` (a real, valid plan id, so its fetch legitimately succeeds and populates `runsList` with the old project's run) and then again once `loadPlans`'s async response clears `selectedPlanId` to `""`. The existing `executionWorkspaceRequestSeq` guard didn't help because `refreshExecutionWorkspace`'s `if (!selectedPlanId) return;` early-exit happened *before* the sequence counter was incremented, so the second (correct, empty-plan) call never invalidated the first (stale) call's in-flight request -- when that first request resolved after the correct clear had already happened, it silently repopulated `runsList` with the old run. Fixed by moving the sequence bump to the very top of the function, before the early-return, and having the early-return path itself explicitly clear `workspace`/`runsList`/`selectedRunId` (matching the `specTreeRequestSeq` pattern already used elsewhere in this file). Verified the fix holds even under rapid back-to-back project switching (BANK → ADMN → BANK → ADMN with no waits between), not just a single switch.
- **New permission `SPEC_AUTO_APPROVE`** (`packages/core/src/rbac/registry.ts`, 17 → 18 keys): a case created by a user holding this key is immediately `APPROVED` (with `reviewer_id` set to the creator) instead of starting as `DRAFT`, wired into `POST /api/v1/projects/:projectId/test-cases` (`apps/server/src/routes/specEditing.ts`) via `actor.permissions.includes('SPEC_AUTO_APPROVE')` -- `TestCaseVersionRepository.create` already accepted an optional `status`/`reviewer_id`, so no repository changes were needed. Granted by default to Admin and Test Lead (the same two roles that already hold `SPEC_APPROVE`), not Tester/Viewer/Automation Service -- a deliberate opt-in-by-role default rather than blanket-enabling it, so it reads as "the roles that can already approve things can also skip the step," not a silent global behavior change. Note for future reference: because `evaluatePermissions` expands `SYSTEM_ADMIN` to the *entire* registry unconditionally (see the machine-API-tokens entry above), any `SYSTEM_ADMIN` holder gets this automatically regardless of their role's explicit bundle -- consistent with how `SYSTEM_ADMIN` already bypasses every other permission check, but worth remembering if a future permission is ever meant to be admin-excludable (per that same entry, the only such key is `SYSTEM_ADMIN` itself, which is unconditionally excluded from grantable API token capabilities for exactly this reason).
- **Suite Tree now highlights the active case's containing folder in Execution mode**: `VirtualizedSuiteTree.tsx` gained a new `activeSuiteId` prop, distinct from the existing click-driven `selectedSuiteId` (which stays Specification-mode-only -- curation filtering, new-case target suite, etc.) -- a cyan/teal tint + left border (`#22d3ee`), visually distinct from `selectedSuiteId`'s blue, so the two concepts don't look identical if a suite is ever both. `App.tsx` passes `activeCase?.test_suite_id` (already-populated on every case in `workspace.cases`) when `workspaceMode === "EXECUTION"`, `null` otherwise -- purely a "you are here" visual cue with no effect on selection, filtering, or click behavior. No new tests (pure styling derived from an already-tested value); verified live by linking cases from two different suites into a plan and confirming the highlight moved from one suite row to the other as the active case changed, and disappeared entirely in Specification mode.

New tests: `packages/core/tests/rbac.test.ts` (+1, the 18-key count plus a new regression test for `SPEC_AUTO_APPROVE`'s per-role grants), `apps/server/tests/spec_editing.test.ts` (the existing Admin-creates-a-case test updated to expect `APPROVED`/`reviewer_id` now that Admin holds the new permission by default, plus a new test proving a role without it -- Tester -- still gets `DRAFT`), `apps/server/tests/admin_roles_and_overrides.test.ts` (permission-count assertion updated to 18). `npm test` in this worktree: **508/508** effective (511 total minus 3 failures confined entirely to `.claude/worktrees/vigilant-haslett-05b0d0/` -- a separate, concurrently-running git worktree/session on branch `claude/vigilant-haslett-05b0d0` whose own copies of `rbac.test.ts`/`role_templates.test.ts` are now stale against the shared `packages/core` registry this change touched; not this session's files to edit, flagged for whoever owns that worktree). `tsc --noEmit` clean on all four workspaces. Verified live in a browser: reproduced the project-switch staleness bug pre-fix (BANK → ADMN left "v1.0-rc1" showing under a zero-plan project), confirmed it gone post-fix including under rapid repeated switching; created a case as Admin and confirmed it was immediately `APPROVED` and pinnable to a plan with no approve step; confirmed the Suite Tree's active-suite highlight moved correctly between two real suites as the active case changed via direct row clicks.

## Fixed the step-editor scroll jump; relabeled "Create New Draft" to "Edit"; confirmed two other reports already fixed (2026-09-25)

Four more requests from the same ongoing live-testing session. Two were real, two turned out to already be fixed by earlier entries today -- confirmed by deliberately trying to reproduce each live before touching any code, rather than assuming either way.

- **Fixed: "+ Add Step" jumped the case-detail pane's scrollbar upward.** The existing `captureStepsScroll`/`restoreStepsScroll` pair (built for `moveStep`/`removeStep` -- see the auto-grow-textareas entry above) restores the pane's *previous* scroll position, which is the right behavior for reordering/removing a step but wrong for adding one: a new step is appended at the end, so the previous scrollTop now falls short of the true new bottom by one row's height, which would leave the newly-focused row off-screen -- the opposite of what "stay at the bottom" means here. `addStep()`'s own focus effect (`apps/web/src/App.tsx`) now force-sets `specDetailScrollRef.current.scrollTop = scrollHeight` in a `requestAnimationFrame` after focusing the new row, deterministically landing at the true bottom regardless of whatever caused the original upward jump (never root-caused precisely, but this makes the final scroll position correct by construction rather than depending on getting the cause right). Verified live: scrolled to the very top of a 9-step draft and confirmed clicking "+ Add Step" jumped straight down to reveal the new row, both from a scrolled-up starting position and adding several steps consecutively from the bottom.
- **"Create New Draft" relabeled to "Edit"**: per direct clarification after asking -- the original ask ("an edit button next to delete") sounded like it might mean introducing a real view/edit-mode toggle for the already-always-editable fields, which would have been a much bigger change; the actual intent was simpler -- the existing "Create New Draft" button (shown when an APPROVED case's fields are locked) *is* conceptually the edit action already, it just needed the right label. Pure text change, no behavior or position change, `apps/web/src/App.tsx`.
- **Confirmed already fixed, no code change needed**: the "test runs still show for the wrong plan" report matches request #1 fixed in this file's immediately preceding entry ("Fixed a real project-switch race...") almost exactly, except this time for switching *directly between two plans* rather than switching *projects*. Reproduced the user's exact described steps live three separate ways (scripted API calls, full UI-driven create-plan/create-plan/create-run/create-run/switch-back, and rapid back-to-back switching with no waits) and the Run dropdown correctly cleared every time on the current code -- this specific path was already covered by the very first fix in the preceding entry (`refreshExecutionWorkspace`'s response for the *newly selected* plan is always authoritative for that plan's own builds, regardless of what stale `build_id` a lagging closure happens to send as a query param). Likely explanation: the report reflects testing against a not-yet-restarted server process from before that fix landed (this repo's dev server needs a manual restart to pick up any backend/shared-package change -- see "Running things" -- easy to lose track of across a long live-testing session).
- **Confirmed already fixed, no code change needed**: the Plan-deletion warning's wording ("replace 'builds' with 'runs'") was already corrected to say "test runs" in this file's "Added: real Test Run (Build) CRUD..." entry (2026-09-24) and reconfirmed by this session's very first fix today (see "Fixed a real project-switch race..." above, request #3) -- `sendPlanInUseError`'s `detail` string has read "...with its test runs and links to test cases" since that fix. Re-verified live by triggering the actual blocked-delete banner in the browser just now; grepped the whole frontend for any other user-facing "build" wording and found none (the remaining `build`-named identifiers are all variable/route-path/comment references, never rendered text).

No new automated tests -- the scroll fix is pure client-side visual behavior with no new backend surface (same treatment as the auto-grow-textareas entry above), and the two "already fixed" items needed no code change to verify. `tsc --noEmit` clean on `apps/web`. Full `npm test` run to confirm no regressions from the one touched file.

## Fixed the step-editor scroll jitter for real -- root-cause pass, plus a genuine data-loss bug found along the way (2026-09-25)

Two earlier same-day fixes (the auto-grow-textareas entry and the "fix step-editor scroll jump on Add Step" entry above) hadn't actually resolved it -- Elliot reported "+Add Step" still visibly jumped to the top and focus-swapping between fields still jittered, and asked for a real investigation rather than another patch: why does this happen, what's been tried, what else could work. Used plan mode for this -- direct code reading plus an independent Plan-agent review that validated and substantially extended the diagnosis -- before touching any code.

**Root causes, all in `apps/web/src/App.tsx`'s Spec-mode case-detail pane (`specDetailScrollRef`, holding Summary/Preconditions/the steps list):**

1. **The conditionally-rendered "Saving…" autosave indicator was the primary cause of focus-swap/blur jitter, not any focus-restoration mechanism.** `saveSteps()` toggles `isSavingSteps` around every autosave; the indicator was a normal flow `<div>`, so it grew/shrank `scrollHeight` on every save. When a save resolved and the indicator disappeared, `scrollHeight` shrinking below the current `scrollTop` made the **browser itself synchronously clamp `scrollTop` down** as part of that commit -- a real, visible jump with zero involvement from React or any of the existing scroll-preservation code, firing on literally every blur of every field.
2. **`addStep`'s corrective scroll ran in a `useEffect` (after paint), so the wrong frame was still visible before the correction landed.** React's commit-phase focus/selection restoration (`restoreSelection`) engages whenever a mutation touches a subtree containing the focused node -- inserting a new row before the still-focused "+Add Step" button qualifies -- and can misapply a stale scroll offset. The old fix's `useEffect` + double-`requestAnimationFrame` correction only ran after the browser had already painted that wrong frame at least once.
3. **`addStep` never blurred the active element before mutating state**, unlike `moveStep`/`removeStep` (which already do, with a comment explaining why) -- a plain parity gap. (Caveat surfaced during review: whether the button is actually focused pre-click is browser-dependent -- Chromium focuses buttons on click, Safari/Firefox-mac traditionally don't -- so this alone wouldn't have fully fixed it even combined with fix 1; fix 2 is what makes it browser-independent.)
4. **The per-row Action textarea's `ref` callback was a fresh closure every render** (it closes over the row index `i`), so React detached/reattached it -- re-running `autoGrowTextarea`'s forced-reflow resize -- for *every existing row*, not just a changed one, on every commit that touched the list. Extra layout thrash interleaved with exactly the commits fix 2/3 care about.
5. **A genuine data-loss race, found while tracing the same code paths (confirmed in scope, not just cosmetic):** if a field is still focused when Move/Remove is clicked, the field's native blur fires *before* the button's own `onClick` -- triggering a `saveSteps()` with the **stale pre-reorder** array. `moveStep`/`removeStep` then fire their own save with the freshly reordered array. Both hit the same PUT endpoint with no sequencing; if the stale request happened to resolve after the fresh one, the reorder/removal was silently reverted server-side.

**Fixes applied, in order:**

1. Made the "Saving…" indicator layout-neutral -- always mounted, `opacity`/`visibility` (+`aria-hidden`) toggle instead of conditional mounting. Structurally removes the shrink-on-resolve → native-clamp jump rather than compensating for it.
2. Added `useLayoutEffect` to the React import; switched `addStep`'s corrective effect from `useEffect` to `useLayoutEffect`, and its `.focus()` call to `.focus({ preventScroll: true })` -- the correction now runs synchronously before paint, the last word before the user ever sees a frame, and the browser's own native scroll-into-view never fires to begin with.
3. Added the missing `(document.activeElement as HTMLElement | null)?.blur()` to `addStep`, matching `moveStep`/`removeStep`.
4. Stabilized the per-row Action textarea's `ref` callback: only calls `autoGrowTextarea` on genuine mount (guarded by `!el.style.height`), not on every reattach -- live growth while typing is already covered by the existing `onInput` handler.
5. Fixed the stale-save race: `saveSteps` now aborts any still-in-flight save (via a per-call `AbortController` stored in a ref) before starting a new one, so only the most-recently-started save can ever complete/apply -- an aborted request's `catch` treats `AbortError` as expected (no error toast), and its `finally` only clears `isSavingSteps` if it's still the current (non-superseded) call, so a fast-aborting stale request can't flip the indicator off while a real save is still in flight.
6. Centralized the capture/blur/mutate/restore discipline into a new `useStepsScrollPreserved(scrollRef)` hook (module-level, next to `autoGrowTextarea`) returning `{ captureScroll, blurActiveElement, scheduleRestore }` -- `scheduleRestore(mode)` (`"restore"` re-applies the captured position, for reorder/removal; `"scrollToBottom"` scrolls to the new bottom, for append) bumps a tick consumed by one shared `useLayoutEffect`, replacing four independently-hand-rolled call sites (this inconsistency, per the review, is exactly *why* `addStep` was missing the blur in the first place -- centralizing is what stops a third recurrence). `moveStep`/`removeStep`/`addStep`/the two textareas' `onBlur` all route through this now; the old inline `captureStepsScroll`/`restoreStepsScroll`/`preservedStepsScrollTopRef` are gone.

No new automated tests (pure client-side interaction/timing behavior plus a racy-save fix, consistent with how this same feature area was verified all session: live browser only). `npm test`: unchanged at **508/508** in this worktree (the 3 failures a full run shows live entirely in `.claude/worktrees/vigilant-haslett-05b0d0/` -- a separate concurrent session's git worktree, not touched, see the "SPEC_AUTO_APPROVE" entry above for the same note). `tsc --noEmit` clean on `apps/web` after every step, not just at the end. Verified live in a browser with concrete measurements, not just visual inspection: scrolled a real DRAFT case's step editor (Lorem-Ipsum-sized content, `scrollHeight` ~2400px) to the very top and clicked "+Add Step" -- landed at `scrollTop` exactly equal to `scrollHeight - clientHeight` (no gap, unlike the ~48px shortfall observed pre-fix); focused a field, typed, and Tab'd to the adjacent field mid-list -- `scrollTop` was measured identical (bit-for-bit) immediately before the blur, immediately after, and after the autosave resolved, i.e. zero movement, not just "no visible jump"; reproduced the stale-save race directly (focused a field with an unsaved edit, clicked Move-up on a *different* row without blurring first, reloaded the case from the server) and confirmed the reorder persisted correctly rather than reverting.

## Fixed: execution notes were discarded on Pass/Skip verdicts (2026-09-25)

Elliot reported that typing a note and then clicking Pass didn't save the note. Root cause: `submitVerdict`'s `resolvedNotes` computation (`apps/web/src/App.tsx`) only carried the Notes field's content through for `FAILED`/`BLOCKED` verdicts -- `PASSED`/`SKIPPED` explicitly discarded it (`null`), an unstated assumption from whenever this route was first built that notes were failure-reason-only. The Notes field itself was never actually scoped that way -- it's a single general-purpose textarea (placeholder: "Type execution details or notes here...") always visible regardless of which verdict is about to be recorded, so the restriction was a real oversight, not an intentional constraint worth preserving.

Fixed by dropping the verdict check entirely: `resolvedNotes` now carries whatever's in the Notes field (if non-empty) through for every verdict -- `const resolvedNotes = notes || (failureNotes.trim() ? failureNotes : null);`. No other changes needed -- the Pass/Skip button handlers already called `submitVerdict(verdict)` with no explicit `notes` argument, so they pick up the fix automatically; Fail/Block were already correct and are unaffected.

No new automated tests (this route has no existing test coverage for the notes field specifically, and the fix is a one-line removal of an incorrect condition). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 508/508 in this worktree. Verified live end-to-end: typed a note, clicked Pass, confirmed the status bar recorded `PASSED`, navigated back to the same case and saw the note still showing, then confirmed directly against the server (`GET .../test-plans/:id/cases`) that `latest_verdict: "PASSED"` and `latest_notes` both persisted correctly -- not just a client-side optimistic-update artifact.

## Fixed: Run dropdown never refreshed in Specification mode; a related stale-selection bug in ExportModal (2026-09-25)

A recent same-session fix made the header's Run dropdown correctly react to Project/Plan switches while in Execution mode. Elliot noticed it was still broken in Specification mode and asked for a general investigation of the Project/Plan/Run dropdowns, not just a quick patch. Used plan mode -- direct code reading validated by an independent Plan-agent review -- before touching any code.

**Root cause**: `apps/web/src/App.tsx` has exactly one function, `refreshExecutionWorkspace`, that ever fetches a plan's real builds from the server and populates `runsList`/`selectedRunId`. The single effect that triggers refreshes on Project/Plan/mode change only called it `if (workspaceMode === "EXECUTION")` -- in Specification mode nothing ever repopulated the Run dropdown's data at all, so it stayed frozen at whatever it last showed in Execution mode. The Run `<select>` itself is part of the always-rendered shared header (not gated by mode), so it was visible and interactive in Spec mode, just fed stale data. A separate mode-agnostic effect already correctly *clears* `runsList`/`selectedRunId` whenever `selectedPlanId` becomes empty, which is why switching to a planless project/plan looked like it "worked" -- masking that switching between two plans that both have real runs showed completely stale data. Confirmed already correct and unaffected: the Project dropdown (`loadProjects`) and Plan dropdown (`loadPlans`, has its own `plansRequestSeq` guard from an earlier fix) -- both mode-agnostic already. Confirmed sufficient for a lightweight fix: `selectedRunId` has exactly 4 read sites in the file and nothing Spec-mode-specific depends on it; `refreshSpecTree`'s own route only ever takes `plan_id`.

- **New `refreshRunsList` function**, `apps/web/src/App.tsx`, a lighter sibling of `refreshExecutionWorkspace` that hits the lightweight `GET /api/v1/projects/:projectId/plans/:planId/builds` route (`apps/server/src/routes/exports.ts`, already built for `ExportModal.tsx`'s own Build picker -- confirmed to return the exact same `Build` shape via the same `BuildRepository.findByTestPlan` call, no new backend code needed) instead of the heavy `/test-plans/:planId/cases` endpoint Execution mode needs (which also fetches the full case/step queue Spec mode has no use for). The shared refresh effect now does `if (workspaceMode === "EXECUTION") { refreshExecutionWorkspace(); } else { refreshRunsList(); }` -- exactly one of the two runs per trigger, no double-fetch in either mode.
- **`executionWorkspaceRequestSeq` renamed to `runsListRequestSeq`** and is now shared by both functions, not just `refreshExecutionWorkspace`. This matters because a stale in-flight call from *either* function must be able to invalidate a newer one from *either* -- e.g. switching Spec (plan A) -> Execute (still A) -> a different plan B while still in Execute mode must not let plan A's now-abandoned Spec-mode fetch resolve later and silently overwrite plan B's freshly-loaded runs. One seq per logical resource being protected (`runsList`/`selectedRunId`), not one per function, matching how `plansRequestSeq`/`specTreeRequestSeq` are already scoped. `refreshRunsList` bumps it before its own early-return, mirroring `refreshExecutionWorkspace`'s existing fix for the identical race (documented in that function's own comment) -- skipping this would have reintroduced the exact bug class in the sibling function.
- **`apps/web/src/components/ExportModal.tsx` -- a second, related bug found during the same investigation**: the modal's own Project `<select>` never cleared its (entirely separate, modal-local) `selectedPlanId`/`selectedBuildId` state when the project changed, unlike `ReportingModal.tsx`'s identical picker, which already resets both correctly. Fixed by adding the same two-effect pattern `ReportingModal.tsx` already uses: one clearing `selectedPlanId`/`selectedBuildId`/`plans`/`builds` whenever `targetProjectId` changes, and the existing Build-picker effect now also unconditionally clears `selectedBuildId`/`builds` at its top before conditionally refetching (a build is plan-scoped, so a stale selection from a previous plan must never survive into a newly-selected one).

Edge cases confirmed already covered by this design, no extra code needed: rapid Spec/Execute mode-toggling mid-fetch (closed by the shared seq counter); initial mount and full-page-reload always start in Execution mode (`workspaceMode` isn't persisted), so this fix only changes in-session mode-switch behavior; Run CRUD racing an in-flight refresh is a pre-existing, already-accepted low-probability race unrelated to this fix (CRUD handlers already do direct/optimistic `setRunsList` calls with no seq check, in both modes, today).

No new automated tests (same class of client-side interaction/timing behavior verified live-only all session, mirroring how the Execution-mode version of this exact fix was verified). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 508/508 in this worktree. Verified live in a browser: created a plan with a distinct run, confirmed the Run dropdown showed it correctly in Spec mode; switched to a different plan (same project) while staying in Spec mode and confirmed the Run dropdown updated to that plan's own runs, not the stale one; switched project entirely while in Spec mode and confirmed both Plan and Run cascaded correctly to the new project's own data; switched to a project/plan with zero runs and confirmed it blanked correctly; stress-tested rapid back-to-back project switching with no waits between and confirmed no staleness; opened the Export modal, picked a plan in one project, switched the modal's own Project dropdown, and confirmed the Plan/Build selects reset instead of showing a stale cross-project selection.

## Fixed: Ctrl+Enter flipped a Skipped verdict to Failed; moved the case-detail Edit button next to Delete, removed its duplicate "+ Add to Plan" (2026-09-27)

Two more Spec/Execution-mode requests. Both in `apps/web/src/App.tsx`.

- **Root cause of the verdict flip**: `pendingVerdictRef` (the ref `onSubmitNotes`/Ctrl+Enter reads to decide which verdict to resubmit alongside notes) was only ever explicitly set to `"FAILED"`/`"BLOCKED"` -- everywhere else it defaulted to `"FAILED"`, including the per-case reset effect that runs whenever the active case changes (`pendingVerdictRef.current = activeCase?.latest_verdict === "BLOCKED" ? "BLOCKED" : "FAILED"`, unconditionally defaulting PASSED/SKIPPED/UNTESTED alike to FAILED). So navigating to an already-SKIPPED case, adding a note, and pressing Ctrl+Enter silently resubmitted it as FAILED -- confirmed by reproducing live (verdict flipped even though nothing but a note was touched) before fixing. Also latent in the hotkey path: `onVerdict` only updated `pendingVerdictRef` for FAILED/BLOCKED, and the Pass/Skip mouse buttons never updated it at all -- harmless in the common case (both auto-advance to the next case, which re-runs the per-case reset effect and re-derives the ref from the new case's own data) but exposed on the very last case in a plan, where neither button advances and the stale ref would survive into a later Ctrl+Enter.
- **Fix**: the per-case reset effect now preserves whatever verdict a case already has (`activeCase.latest_verdict`) whenever it's a real one, only defaulting to FAILED when the case is genuinely `UNTESTED` -- so a note-only Ctrl+Enter always resubmits the existing verdict unless the user explicitly chose a different one. `onVerdict` (the hotkey handler) now updates `pendingVerdictRef` for every verdict, not just FAILED/BLOCKED (the auto-focus-notes side effect stays FAILED/BLOCKED-only, unchanged). The Pass and Skip mouse buttons now also set `pendingVerdictRef` explicitly, closing the last-case edge case.
- **Case-detail header cleanup**: the "Edit" button (relabeled from "Create New Draft" in an earlier entry above) moved from beside the version/status badge down to the header's right-side action row, next to the delete button, per direct request. The "+ Add to Plan"/"✓ In Plan" toggle that used to live in that right-side slot was removed entirely -- it duplicated the identical per-row toggle every case already has in the case list (`SpecCaseListGrid`'s `onToggleInclusion`, sharing the same `handleToggleCaseInclusion`/`pendingToggleId` state, confirmed still wired and unaffected) -- and Edit now occupies that slot instead. The "✓ Approve" button (shown for DRAFT cases) was left in its original place beside the badge -- only Edit was asked to move.

No new automated tests (pure client-side interaction/state-derivation logic and a JSX relocation, no new backend surface -- consistent with how this whole feature area was verified live-only all session). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 508/508 in this worktree (3 unrelated failures remain confined to the separate `.claude/worktrees/vigilant-haslett-05b0d0/` session, per the recurring note above). Verified live in a browser: pressed 's' to skip a case (correctly auto-advanced, as designed), navigated back to it, added a note, pressed Ctrl+Enter, and confirmed via a direct server fetch that both `latest_verdict: "SKIPPED"` and the new note persisted -- not flipped to FAILED; opened an APPROVED case in Spec mode and confirmed Edit now sits beside Delete (not near the badge) with no "+ Add to Plan" button present, clicked Edit to create a draft and Approve to lock it again, confirming both still work correctly from the new position.

## Added: required custom fields gate auto-approve and explicit approve; checkbox styling and edit-mode gating (2026-09-27)

Four requests closing gaps in the custom-fields/auto-approve interaction introduced earlier this session: a case with an unfilled required custom field was being silently auto-approved anyway, and there was no way to block an explicit Approve either; the CHECKBOX custom field's checkmark glyph was too small at 16px; and custom field values stayed editable regardless of whether the case itself was locked.

- **New shared pure function** `findUnsatisfiedRequiredFields(definitions, values)` in a new `packages/core/src/custom-fields/requiredFieldsCheck.ts` (9 unit tests) -- returns every definition that's required, has no `default_value`, and has no real value recorded (`null`/`undefined`/`''`, matching `customFieldValidator.ts`'s own `isEmpty` semantics; an explicit `false` on a CHECKBOX someone actually toggled off correctly counts as provided, not missing, since `getValuesForEntity`/`readCustomFieldValue` already distinguish "never set" from "explicitly unchecked" -- confirmed by reading the validator before assuming, not guessed). A required field *with* a default_value is always considered satisfied, even with no value row yet -- the default effectively provides it. Deliberately a minimal duck-typed interface (not importing `packages/db`'s `CustomFieldDefinition`/`CustomFieldValueEntry` types directly) to avoid a circular workspace dependency from `packages/core`.
- **`POST /api/v1/projects/:projectId/test-cases`** (`specEditing.ts`): the SPEC_AUTO_APPROVE gate now also checks `findUnsatisfiedRequiredFields(await customFieldRepo.listVisibleToProject(projectId, 'TestCase'), [])` (empty `values` array is exactly right for a brand-new case -- nothing's been recorded yet, so any required field with no default is unconditionally unsatisfied) -- if anything's unsatisfied, the case is created `DRAFT` regardless of the permission, same as before SPEC_AUTO_APPROVE existed.
- **`POST .../test-case-versions/:versionId/approve`**: now runs the identical check against the case's *actual* recorded values (`customFieldRepo.getValuesForEntity('TestCase', owningCase.id, projectId)`) before flipping DRAFT→APPROVED, rejecting with a new `sendRequiredCustomFieldsMissingError` (`errors.ts`, 422, names every missing field by label) if anything's still unsatisfied. This is a real, previously-open gap -- nothing gated Approve on custom fields at all before this.
- **`CustomFieldEditor.tsx`'s CHECKBOX rendering**: dropped the `✓` glyph entirely (was rendered as the button's text content at 10px inside a 16px square, illegible) -- the green fill + border when checked is the only on/off signal now, matching how the request framed it ("just leave it filled green when checked").
- **Custom field values in the Spec-mode case detail pane now follow the same DRAFT-only editability as everything else in that pane** (`App.tsx`): `disabled={!(isDraft && hasPlanManagePermission)}` (was `!hasPlanManagePermission` alone), with a `disabledTitle` that names the actual reason (locked vs. missing permission). Deliberately a **frontend-only** gate -- the backend `PUT .../custom-field-values/:definitionId` route is untouched and still accepts writes regardless of version status, preserving the explicit, already-tested design decision from the original custom-fields feature ("values are never version-locked," see that entry above) rather than silently reversing it. `isDraft` is the same variable the summary/preconditions/steps editors already key off of, already in scope in the same block.

New tests: `packages/core/tests/requiredFieldsCheck.test.ts` (9), two new cases in `apps/server/tests/spec_editing.test.ts` (a required-field-no-default case walking through create→DRAFT→422-on-approve→set-value→200-on-approve, and a required-field-WITH-default case confirming it auto-approves normally). `npm test`: **519/519** in this worktree (508 + 11 new; the usual 3 unrelated failures stay confined to the separate `.claude/worktrees/vigilant-haslett-05b0d0/` session). `tsc --noEmit` clean on all four workspaces. Verified live in a browser end-to-end: created a required "Severity" TEXT field with no default and a non-required "Automated OK" CHECKBOX field via the Admin Panel; created a new case as Admin (a SPEC_AUTO_APPROVE holder by default) and confirmed it stayed DRAFT instead of auto-approving; confirmed the checkbox renders as a plain colored square with no glyph, and both fields were live-editable while DRAFT; clicked Approve with Severity still empty and got the new inline error naming it by label; filled in Severity, approved successfully; confirmed both custom field controls immediately became genuinely `disabled` (checked via `element.disabled`, not just visually) with the new "Editable only while in Draft" tooltip once the case was locked.

## Fixed: TEXT custom fields didn't wrap, leaked values across cases/suites, and ignored their default on new cases (2026-09-28)

Three more custom-fields bugs from the same live-testing session as the required-fields-gate entry above, all specific to TEXT-type fields (though two of the three root causes turned out to affect NUMBER/DATE too): a long value didn't wrap or grow the box, just scrolled horizontally; switching from case A to case B showed case A's text still sitting in case B's field; and a TEXT field's configured `default_value` was never applied to a newly created case.

- **Wrapping/auto-grow**: `CustomFieldEditor.tsx`'s TEXT case was a single-line `<input type="text">` -- switched to a `<textarea>` with the same `autoGrowTextarea` ref+`onInput` pattern `App.tsx`'s Summary/Preconditions fields already use (reset height to `auto` then set it to `scrollHeight`), `resize: none`, `rows={1}`. Same `onBlur`-commits-the-value semantics as before, just wrapped/growing instead of clipped.
- **Default value now applied when unset**: new `resolveDefaultValue(fieldType, defaultValue, opts)` in `packages/core/src/custom-fields/customFieldValidator.ts` -- coerces a definition's free-text `default_value` (stored as one generic string regardless of type, see `AdminPanelModal.tsx`'s single "Default Value" input) into the same JS-value shape `readCustomFieldValue()` returns, type-aware but lenient (a default that doesn't cleanly coerce for its type, e.g. a non-numeric NUMBER default, resolves to `null` rather than throwing). Wired into `CustomFieldRepository.getValuesForEntity`/`getValuesForEntities` (`packages/db`) as the fallback when no `custom_field_values` row exists, replacing the old unconditional `: null`. This is a **read-time** fix, not a write-time seed at case creation -- deliberately, since it's simpler, needs no change to the create routes, and applies uniformly to every entity (new or pre-existing, TestCase or TestSuite) that's never had the field touched, which is exactly the same "no row yet" state a genuinely-new case is in. Already consistent with `findUnsatisfiedRequiredFields`'s existing rule that a `default_value` satisfies a required field with no value row.
- **Cross-entity value leak, root-caused properly rather than patched once and declared done** -- three real bugs stacked, found by reproducing live in the browser after an initial one-line fix didn't hold up:
  1. `CustomFieldEditor`'s TEXT/NUMBER/DATE inputs are uncontrolled (`defaultValue`, committing on blur) but were keyed only by `entry.definition.id` in both render sites (`App.tsx`'s case detail, `SuiteCustomFieldsPanel.tsx`) -- since the same field definition is shared across every case/suite, switching entities never changed the key, so React reused the same mounted DOM input and a changed `defaultValue` prop had no effect on its live value. Fixed by keying on `${specSelectedCaseId}-${entry.definition.id}` / `${suiteId}-${entry.definition.id}` instead, forcing a real remount per entity.
  2. That alone wasn't sufficient: the key change fires *before* the newly-selected entity's fetch resolves, so the freshly-remounted input's `defaultValue` snapshots whatever `specCaseCustomFieldValues`/`values` state still happens to hold at that instant -- the *previous* entity's data, since the fetch is async. Because it's uncontrolled, once mounted with that stale snapshot, the correct data arriving moments later via the same fetch has no way to update it either. Fixed by clearing the values state to `null` **synchronously at the top of the fetch effect**, before the `fetch()` call -- so there's nothing (or a brief empty gap) to snapshot until the fresh data is actually in hand, in both `App.tsx` and `SuiteCustomFieldsPanel.tsx`.
  3. A separate, genuine data-corruption race in the *save* path: `handleCustomFieldValueChange`/`SuiteCustomFieldsPanel.handleChange`'s optimistic `setSpecCaseCustomFieldValues`/`setValues` update after a successful PUT blindly patched whatever the *current* state array was, keyed only by `definitionId` -- if a blur-triggered autosave for entity A was still in flight when the user switched to entity B, A's late-arriving response would patch entity B's now-current array with entity A's saved value (the PUT itself was harmless, always hitting A's real endpoint -- only the client-side display got corrupted). Fixed with a ref (`specSelectedCaseIdRef`/`suiteIdRef`, mirrored from the corresponding state/prop via a `useEffect`) that the async handler checks *after* its request resolves, skipping the optimistic display update if the user has since navigated to a different entity.
  All three fixes were required together -- reproduced and confirmed each one still broken after only the previous fix(es) were in place, rather than assuming the first attempt was sufficient.

No new automated tests (pure client-side interaction/timing behavior for the leak fixes, consistent with how this whole feature area was verified live-only all session; the default-value fallback is a small, obvious repository change covered indirectly by existing `getValuesForEntity`/`getValuesForEntities` tests, none of which assert `default_value` interacts with a null value row). `npm test`: unchanged at 519/519 in this worktree (the same 3 unrelated failures stay confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on all four workspaces. Verified live end-to-end against a real running dev server: created a TEXT field with a long default value and confirmed a brand-new case immediately showed it, wrapped across multiple lines with the box auto-expanded, no code touching it; created a second case with an explicit distinct value; switched back and forth between the two cases five times in rapid succession (including a batch of clicks with no waits between) and confirmed each settled on its own correct value every time, with no leakage in either direction; typed a long value live into a DRAFT case's TEXT field and watched it wrap/grow in real time; confirmed the value persisted and rendered already-wrapped/expanded after a full page reload.

## Changed: the app now starts in Specification mode by default (2026-09-28)

Elliot asked for the app to open in Spec mode rather than Execution mode. Simple on the surface (`workspaceMode`'s `useState` initial value, `apps/web/src/App.tsx`), but flipping it surfaced a real, previously-latent bug: `workspace` (the Execution-mode queue/build data structure -- distinct from `specData`, which drives Spec mode) started as `null` and was only ever populated by `refreshExecutionWorkspace()`, which the mode-driven bootstrap effect only calls `if (workspaceMode === "EXECUTION")`. With Spec mode now the default, that fetch never fires on a fresh load, so `workspace` stayed `null` forever -- and the top-level `if (!workspace) return <Loading...>` gate (guarding the entire authenticated app shell, not just Execution-mode UI) never resolved, leaving the app stuck on "Loading High-Density Workspace..." indefinitely. Confirmed live before fixing, not assumed: a fresh login hung on the loading screen.

First attempt (reverted): a one-time bootstrap effect that force-called `refreshExecutionWorkspace()` once on mount regardless of mode. This interacted badly with the shared `runsListRequestSeq` guard (see the "Run dropdown never refreshed in Specification mode" entry above) -- the bootstrap's request used the still-fake seed project/plan ids, 404s while its stale-response fallback logic was in flight, and by the time it tried to apply the fallback, subsequent legitimate `refreshRunsList()` calls (from Spec mode's own bootstrap, racing the same seq counter) had already bumped the sequence number past it, so the guard correctly-but-unhelpfully treated the bootstrap's own fallback write as stale and dropped it -- leaving `workspace` permanently `null` since the one-time ref never allowed a retry. Reproduced and confirmed dead before abandoning the approach.

**Actual fix**: `workspace`'s `useState` now initializes directly to `DEFAULT_FALLBACK_WORKSPACE` (the same placeholder object `refreshExecutionWorkspace()` itself already falls back to on a no-plan-selected/failed fetch) instead of `null`. This needed no change to any fetch/effect logic at all -- `passedCount`/`failedCount` and the other unconditional `workspace.cases` reads (`App.tsx` lines ~2035-2085) turned out to already be used only inside Execution-mode-gated UI branches (confirmed by reading every call site, not assumed), so briefly holding placeholder data is invisible to a user who starts in and stays in Spec mode; the moment they actually switch to Execution mode, the existing mode-driven effect fetches real data exactly as it always has. The `if (!workspace)` loading gate is now effectively dead code (nothing ever sets `workspace` back to `null`), left in place as a harmless no-op rather than restructured, to keep the diff minimal.

No new automated tests (a `useState` initial-value change plus a one-line `if` gate becoming unreachable; no new backend surface). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 519/519 in this worktree (same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`, per the recurring note elsewhere in this file). Verified live in a browser: a fresh login now lands directly in Specification mode with the Suite Tree, case list, and Run dropdown all correctly populated with real data (not stuck loading, not showing fallback placeholders); switching to Execution mode from there correctly fetches and displays the real case queue and Pass/Fail counts, not lingering placeholder data.

## Changed: custom fields moved under the steps, shown in Execution mode; required fields must have a default (2026-09-28)

Three requests, all around custom fields.

- **Position**: in Spec mode's case detail (`apps/web/src/App.tsx`) the custom-fields block moved from between Preconditions and the steps to *below* the steps (after the step table/editor). Because content now sits under the step list, "+ Add Step" can no longer scroll to the container's true bottom (that would push the new row off-screen behind the custom fields) -- `useStepsScrollPreserved` now takes an optional end-of-steps anchor (`stepsEndAnchorRef`, a zero-height div right after the "+ Add Step" button) and scrolls just far enough (never upward) to bring it into view. Two real bugs surfaced while measuring this live: (1) `CustomFieldEditor`'s TEXT textarea used an inline `ref` that re-ran `autoGrowTextarea` (height -> auto -> scrollHeight) on every commit, momentarily collapsing the field and, with it now at the tail of the scroll container, snapping `scrollTop` to 0 right after an add -- fixed with the same mount-only guard (`!el.style.height`) the step textareas already use; (2) `saveSteps`' `finally` schedules a `"restore"` that re-applies the `scrollTop` captured at the preceding blur, which silently undid every *second and later* add (the first add sits at the captured position anyway) -- the hook now updates its captured position after an append scroll so a later restore lands where the append put it. Verified: five consecutive adds each advanced `scrollTop` by exactly one row (48px) with the new focused row visible every time.
- **Execution mode**: the active case's custom field values now render, read-only (disabled `CustomFieldEditor`s, tooltip pointing to Spec mode), between the step table and the drawer/Notes. New `execCaseCustomFieldValues` state + a fetch effect keyed on `[workspaceMode, activeCase.case_id]`, same clear-before-fetch discipline as the Spec-mode fetch (the editors are uncontrolled). Read-only is a deliberate reading of "shown" -- easy to make editable if wanted.
- **Required fields need a default**: `POST /api/v1/admin/custom-fields` and `PUT .../:id` (`apps/server/src/routes/customFields.ts`) now return `422 REQUIRED_FIELD_NEEDS_DEFAULT` when the resulting field would be required with no usable default -- blank default, or one that doesn't coerce for the field type (`resolveDefaultValue` returns null, e.g. a non-numeric NUMBER default or a SINGLE_SELECT default that isn't one of its options). The message tells the admin that existing test cases/suites need an initial value, provided via the Default Value field (defaults are applied read-time to every record with no value row -- see the 2026-09-28 TEXT-field entry). PUT evaluates the merged state, so flipping an optional field to required, or clearing a required field's default, is blocked too; the Admin Panel already displays `data.error`. The repository itself stays permissive (import/AUTO_CREATE and tests can still build legacy states), which is why the older "required, no default blocks auto-approve/approve" server checks remain as defense in depth -- the existing `spec_editing.test.ts` case now builds that state through `CustomFieldRepository` directly.

New tests: `custom_fields_admin_and_values.test.ts` +1 (create/update matrix: no default, invalid NUMBER default, valid default, optional->required, clear default). `tsc --noEmit` clean. Verified live: the API returns the message; clearing the default in the Admin Panel and saving shows it inline; a pre-existing case showed the field (default applied) under its steps in Spec mode and read-only under its steps in Execution mode.

## Refined the same-day required-default rule to create-only; CHECKBOX field settings simplified (2026-09-28)

Four follow-up corrections to the entry immediately above, from the same session.

- ~~**The required-default check is now create-time only.**~~ **Reverted the next day (2026-09-29) -- see "Reverted: required-default check is enforced on update again" below.** Elliot's framing at the time: a required field only needs a default *at creation*, so pre-existing records get a real value from day one -- once the field exists, there's no equivalent gap to protect against, so an update should never be blocked on this. `PUT /api/v1/admin/custom-fields/:id` (`apps/server/src/routes/customFields.ts`) no longer called `requiredFieldDefaultError` at all; only `POST` (create) did. Concretely: flipping an already-existing optional field to required with no default succeeded, and clearing an already-required field's default succeeded too -- both previously blocked. This turned out to be a misstatement of the actual intent (a required field must *always* have a default, not just at creation) and was corrected the next day.
- **Message reworded** to Elliot's exact wording at the time: *"Creating a required custom field must include a default value. Otherwise preexisting test cases and suites will have an empty required field. You may remove the default after creation."* -- also superseded by the 2026-09-29 revert below, since "you may remove the default after creation" is no longer true.
- **CHECKBOX fields have no "Required" option.** `AdminPanelModal.tsx`'s field-editor form now hides the Required toggle entirely when `fieldType === "CHECKBOX"` (both for a new field and when editing an existing one), and switching a new field's type to CHECKBOX clears any already-set `is_required` so a stale value can't be silently submitted. A `false` CHECKBOX value already reads as "explicitly provided" everywhere in this codebase (see `findUnsatisfiedRequiredFields`'s established `null`-vs-`false` distinction) -- the practical effect of "required" on a boolean field was always marginal, and Elliot asked for it gone rather than reasoned about.
- **CHECKBOX's Default Value is now a checkbox, not a text box.** Same `AdminPanelModal.tsx` form: when `fieldType === "CHECKBOX"`, the Default Value row renders the same colored-square toggle `CustomFieldEditor.tsx`'s CHECKBOX control already uses (no free-text "type true/1" affordance) instead of the shared text input every other type still uses. Storage is unchanged -- still the one generic `default_value: string | null` column, just written/read as the literal strings `"true"` or `""` (empty = no default, mapped to `null` on save) instead of admin-typed text; `resolveDefaultValue`'s existing CHECKBOX coercion (`"true"`/`"1"` -> `true`) needed no changes.

New tests: `custom_fields_admin_and_values.test.ts`'s create/update-matrix test rewritten to assert the update-never-blocks behavior instead of the old blocked-update assertions it had one entry ago (making an existing optional field required with no default now expects `200`, not `422`; clearing an existing required field's default now expects `200` too). `tsc --noEmit` clean on `apps/server`/`apps/web`. Verified live in the Admin Panel and via curl: creating a required TEXT field with no default shows the exact new message and is rejected; creating one with a default succeeds; clearing that field's default via `PUT` afterward now returns `200` (previously `422`); selecting "Checkbox" as the field type hides the Required toggle and swaps the Default Value input for a checkbox that renders the same filled-green style as `CustomFieldEditor`'s own CHECKBOX control; created a real CHECKBOX field with a checked default and confirmed it round-trips correctly through the edit view after saving.

## Added: creating a custom field with a default now freezes that default into every pre-existing record (2026-09-28)

Elliot flagged a real, previously-unnoticed side effect of the create-time default requirement added earlier the same day: `getValuesForEntity`'s `resolveDefaultValue` fallback (see the "TEXT custom fields ... ignored their default on new cases" entry above) is computed fresh from the definition's *current* `default_value` every time it's read -- so an admin editing a field's default after the fact (even just to fix a typo) would silently change the *displayed* value for every pre-existing case/suite that had never been individually touched, rewriting what those records "had" at the moment the field was created.

- New `CustomFieldRepository.seedDefaultValueForAllEntities(definition)` (`packages/db`): called once, right after `createDefinition()`, never on update. Coerces the definition's `default_value` via the same `resolveDefaultValue()` the read-time fallback already uses, then bulk-inserts a real `custom_field_values` row for every existing entity the definition is visible to -- every `test_cases`/`test_suites` row project-wide for a global field (the only kind the Admin Panel creates), or just that project's own rows for a project-scoped one (the import wizard's `AUTO_CREATE` path). A no-op (returns `0`) with no default, or a default that doesn't coerce for the field's type -- nothing sensible to seed either way, matching the read-time fallback's own treatment of an unusable default as "no default." Wired into `POST /api/v1/admin/custom-fields` (`apps/server/src/routes/customFields.ts`) right after `createDefinition()` succeeds; the seeded count is included in both the audit log `diff` and the response body (`seeded_count`) and the create route stays the only caller -- `PUT` was deliberately left alone per the same-day "create-only" decision above, and there's no equivalent gap on update to protect against (an update can't retroactively affect what records looked like before it ran).
- **An entity created *after* the field already exists still gets today's read-time fallback**, unchanged -- there's no "pre-existing" data for a not-yet-created record to protect, so it continues to reflect whatever the default is at the moment it's read, exactly like before this fix. This is a deliberate asymmetry, not an oversight: freezing only applies to records that existed at creation time.
- **Frontend**: `AdminPanelModal.tsx`'s save-field success toast appends `" Default applied to N existing records."` when the create response's `seeded_count` is nonzero, so the effect (and its scale) is visible without requiring the admin to go check individual cases.

New tests: `packages/db/tests/custom_fields.repository.test.ts` gained a `describe('seedDefaultValueForAllEntities')` block (4 tests -- seeds and freezes a `TestCase`, no-op for no/invalid default, seeds `TestSuite` too, and confirmed project-scoped seeding never touches a different project's entities). `apps/server/tests/custom_fields_admin_and_values.test.ts` gained an end-to-end test: create with a default seeds every pre-existing seeded case (asserted against the real `seed.caseIds.length`), confirms the frozen value via the real value-read route, edits the definition's default via `PUT`, re-reads the same pre-existing case and confirms it's unchanged, then creates a brand-new case and confirms *that* one picks up the new default. `npm test`: **525/528** in this worktree (the usual 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on `packages/db`/`apps/server`/`apps/web`. Verified live end-to-end against the real running dev server: created a required TEXT field with a default via the API and confirmed `seeded_count` matched the real pre-existing case count (15); changed the definition's default via `PUT`; confirmed an already-existing case's value stayed at the original default while a brand-new case created afterward picked up the new one; created a second field through the actual Admin Panel UI and confirmed the toast read "✓ Custom field created. Default applied to 16 existing records."

## Reverted: required-default check is enforced on update again (2026-09-29)

Elliot flagged the "create-only" relaxation from the entry above as a mistake he'd asked for: the actual, corrected rule is that a required custom field must *always* have a usable default -- full stop, not just at the moment it's created. Reverted back to the original behavior from the very first "require a default" entry, with the create-only detour left in the doc history above (struck through) rather than silently erased.

- `requiredFieldDefaultError` (`apps/server/src/routes/customFields.ts`) is unchanged in shape but its doc comment now states the rule applies identically on create and update, and its no-default message dropped the now-false "you may remove the default after creation" framing, back to *"A required custom field must have a default value. Existing test cases and suites need an initial value for it, so provide one in the Default Value field."*
- `PUT /api/v1/admin/custom-fields/:id` calls `requiredFieldDefaultError` again, evaluated against the *merged* final state (existing definition's `is_required`/`default_value`/`options`, overridden by whatever the request body actually supplies) -- exactly the logic the create-only commit removed, restored verbatim from before it. Concretely, both now `422` again: making an already-existing optional field required with no default, and clearing an already-required field's default.
- The `seedDefaultValueForAllEntities` freeze-on-create feature (the very next entry above, same day) is untouched -- Elliot's correction was specifically about the create-only *validation* relaxation, not the freezing behavior, and the two are independent (freezing only ever runs from `POST`, which always required a default regardless of this back-and-forth).

Test reverted to match: `custom_fields_admin_and_values.test.ts`'s create/update test (renamed back to `'refuses to create OR update a required field without a usable default value'`) now asserts both blocked-update cases return `422` again, matching the test's shape from before the create-only commit.

`npm test`: 525/528 (a full run's 524/528 the same pass includes the already-documented flaky 1000-item batch timeout tripping this time, see "Fixed: stale Plan/Run dropdown..." above) -- all failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`, none in this session's own files. `tsc --noEmit` clean on `apps/server`. Verified via curl against the real running dev server: making an existing optional field required with no default now returns `422` again (was `200` the previous day); clearing an existing required field's default now returns `422` again too.

## Shortened the required-default error message (2026-09-29)

Per direct request: `requiredFieldDefaultError`'s no-default message (`apps/server/src/routes/customFields.ts`) trimmed from the two-sentence explanation to just *"A required custom field must have a default value."* -- the server string has no `⚠️` prefix itself; that's added by `AdminPanelModal.tsx`'s existing `⚠️ {errorMessage}` display wrapper, so the requested `"⚠️ A required custom field must have a default value."` renders exactly as asked without needing any frontend change.

No test changes needed -- `custom_fields_admin_and_values.test.ts`'s assertion was already the loose `toContain('default value')`, which still matches. `tsc --noEmit` clean on `apps/server`. Verified live: the Admin Panel shows exactly `⚠️ A required custom field must have a default value.` when creating a required field with no default.

## Confirmed already enforced: approve blocked on a missing required custom field; reworded the delete-in-use warning; suite click now shows a Suite Details pane (2026-09-29)

Three requests. The first needed investigation and verification rather than a code change; the other two are real changes.

- **"A test case should not be able to be approved if a required custom field is missing"**: investigated rather than assumed, and confirmed this is already fully implemented and enforced -- `POST .../test-case-versions/:versionId/approve` (`apps/server/src/routes/specEditing.ts`) has run `findUnsatisfiedRequiredFields` against the case's real recorded values since the "Added: required custom fields gate auto-approve and explicit approve" entry earlier this session, rejecting with `422 REQUIRED_CUSTOM_FIELDS_MISSING` (naming every missing field by label) if anything's unsatisfied, and the frontend (`handleApproveVersion` in `App.tsx`) already surfaces that message inline via `specEditError`. Re-verified the full route-level test for this still passes. Worth noting for context: since this same session separately re-enforced "a required field must always have a default value" (see the entries above), and a required field with a default is always treated as satisfied even before any explicit value is recorded (`findUnsatisfiedRequiredFields`'s deliberate `default_value !== null` bypass, from the original design), this gate is now closer to defense-in-depth for day-to-day use than something that fires in the ordinary create-a-field-then-approve-a-case flow -- it still fires for genuinely legacy/edge states (e.g. a definition somehow existing with `is_required: true` and no default, which every currently-reachable API path now refuses to create). No code changed here; flagged in case the distinction between "has a default" and "has been explicitly reviewed" matters to a future request.
- **Reworded the custom-field-delete-blocked message**: `sendCustomFieldInUseError` (`apps/server/src/errors.ts`) changed from *"...Pass force=true to delete it anyway and permanently discard that data."* to *"...Are you sure you want to delete them?"*, matching the phrasing already used for the equivalent Suite/Plan/Run in-use warnings. No frontend change needed -- `AdminPanelModal.tsx`'s two-step delete-confirmation banner already renders the server's `detail` string verbatim.
- **Suite click now shows a Suite Details pane in Pane 3, replacing the case-detail view**: `apps/web/src/App.tsx`'s Pane 3 (previously `specActiveCase ? <case detail> : <"Select a test case..." placeholder>`) gained a third branch, `specActiveSuite` (looked up from the nested spec-tree by `selectedSuiteId`, a new `findSuiteNode` helper generalizing the old name-only `findSuiteName`), shown whenever a suite is selected and no case is -- an always-editable Name field (same onBlur-save pattern as the case title editor, via a new `handleUpdateSuiteName`) plus the suite's custom field values, now editable inline instead of behind a separate button. Selecting a case still takes priority over a selected suite (unchanged: `onSelectSuite` already cleared `specSelectedCaseId`, and `onSelectCase` never touched `selectedSuiteId`, so the two ids were already mutually exclusive in practice -- this only changes what renders when a suite id is the one set). This makes the suite tree's old "✎ Fields" icon button (which opened a separate floating `SuiteCustomFieldsPanel`) redundant, per direct request -- removed the button, its `onOpenSuiteFields` prop from `VirtualizedSuiteTree.tsx`, and the now-fully-unused `SuiteCustomFieldsPanel.tsx` component file entirely (deleted, not left as dead code); its fetch/save logic (clear-before-fetch discipline, a `selectedSuiteIdRef`-guarded stale-response race check on save) was ported directly into `App.tsx` as `suiteCustomFieldValues`/`handleSuiteCustomFieldValueChange`, mirroring `specCaseCustomFieldValues`/`handleCustomFieldValueChange`'s existing shape exactly rather than inventing a new pattern.

No new automated tests for the suite-details UI (pure client-side view routing plus a straightforward reuse of already-tested fetch/save patterns, consistent with how this whole feature area has been verified live-only all session) -- `apps/web`'s existing test suite (33 tests, unrelated files) still passes untouched. `tsc --noEmit` clean on `apps/server`/`apps/web`. Verified live in a browser end-to-end: clicked a suite and confirmed Pane 3 switched to its name + "No custom fields defined for Test Suites yet."; created a TestSuite-entity custom field via the Admin Panel and confirmed it immediately appeared, editable, in the same pane; typed a value, blurred, and confirmed a real `PUT .../test-suites/:id/custom-field-values/:definitionId` saved it; renamed the suite via the new Name field and confirmed a real `PUT .../test-suites/:id` fired and the tree updated; clicked a case afterward and confirmed Pane 3 correctly switched back to case details while the suite stayed selected (still filtering the case list); confirmed the old "✎" icon button no longer appears anywhere in the tree; triggered the custom-field delete-in-use warning via curl and confirmed the new "Are you sure you want to delete them?" wording.

## Fixed: a required custom field's value never actually went blank, but the UI could LOOK blank after a rejected edit; closed a real MULTI_SELECT gap too (2026-09-29)

Elliot reported being able to approve a test case with a required field blank. The previous entry's investigation had concluded the server-side gate was already solid and left it there -- this time, reproduced live end-to-end (as a non-admin role, since only a role holding `PLAN_MANAGE` without `SPEC_AUTO_APPROVE` can actually exercise a DRAFT case with an editable required field -- no default role has that exact combination, so this needed a throwaway permission override to even set up) before writing any code, and found the real bug.

- **Root cause**: `CustomFieldEditor.tsx`'s TEXT/NUMBER/DATE inputs are uncontrolled (`defaultValue`-driven, committing on blur -- see the 2026-09-28 TEXT-field entry for why). Clearing a required field's value and blurring correctly gets rejected server-side (`422 REQUIRED_FIELD_MISSING` -- `setValue`'s existing `parseCustomFieldValue` call already throws on an empty required value, unchanged), but `handleCustomFieldValueChange`'s catch block only ever set an error message -- it never touched `specCaseCustomFieldValues` (which still correctly held the real, unchanged value) or forced the uncontrolled input to re-sync to it. The DOM kept showing whatever blank text the user had just typed, indefinitely, even though the actual stored value was never touched. A user who cleared the field, saw a small red error easy to miss, and then clicked Approve would see the box sitting empty and the approve succeed (correctly -- the real server-side value was still "Medium" the whole time) -- reading exactly like "the app let me approve with an empty required field," even though the field was never actually blank in the data.
- **Fix**: new `customFieldResetKeyById`/`suiteCustomFieldResetKeyById` state (`App.tsx`, one per entity type, mirroring every other per-definition state this pane already tracks), bumped in `handleCustomFieldValueChange`/`handleSuiteCustomFieldValueChange`'s catch blocks and folded into `CustomFieldEditor`'s `key` prop at both render sites -- a rejected save now forces the input to remount, snapping the display back to the last known-good value (which was never actually lost) instead of leaving a stale, misleading blank box on screen. The red error text was already there and unchanged; the fix is that the field visibly matches reality again once the user sees it.
- **A second, real, independent gap found via the same investigation**: `parseCustomFieldValue`'s `isEmpty()` check (`packages/core/src/custom-fields/customFieldValidator.ts`) only ever treated `null`/`undefined`/`''` as empty -- an empty array (`[]`) was not caught, so a required MULTI_SELECT field really could be saved with nothing selected (deselecting every pill in `CustomFieldEditor.tsx`'s MULTI_SELECT control submits exactly `[]`), with no rejection at all. Fixed by extending `isEmpty()` to also treat a zero-length array as empty. `findUnsatisfiedRequiredFields`'s own inline emptiness check has the identical blind spot (`value === null || value === undefined || value === ''`, same gap for `[]`) but was left alone -- fixing the write path means an empty selection can never be persisted for a required field in the first place, so the read-time check never needs to see one.

New tests: `packages/core/tests/customFieldValidator.test.ts` +1 (required MULTI_SELECT rejects `[]` with `REQUIRED_FIELD_MISSING`; a non-required field accepts it and reads back as `null`, matching every other "nothing here" value). No new tests for the frontend reset-key fix (pure client-side display-consistency behavior, consistent with how this whole feature area has been verified live-only all session). `npm test`: unchanged at 525/528 in this worktree (same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on `packages/core`/`apps/web`. Verified live end-to-end, as a real non-admin role: created a required TEXT field with a default, granted a Tester a `PLAN_MANAGE` override (no default role combines that with lacking `SPEC_AUTO_APPROVE`) to get a genuinely-editable DRAFT case, cleared the Severity field and blurred -- confirmed the box snapped back to "Medium" with the rejection error shown below it (not left blank), and confirmed via a direct API read that the case's real stored value was "Medium" throughout, never actually cleared.

## Fixed: a rejected custom-field save's error message leaked onto the next case/suite viewed (2026-09-29)

Elliot reported that the `REQUIRED_FIELD_MISSING` error from the entry immediately above stayed on screen after switching to a different test case, regardless of that case's own field state.

- **Root cause**: `customFieldErrorById`/`suiteCustomFieldErrorById` (`App.tsx`) are keyed only by `definitionId` -- the same field definition is shared across every case (or suite), so an error left over from a rejected edit on the *previous* entity kept showing against the *new* entity's field too, even though nothing was ever wrong with it there. Nothing cleared these dicts on an entity switch; only the fetched *values* were cleared/refetched, not the error state layered on top of them.
- **Fix**: both fetch effects (the one keyed on `specSelectedCaseId`, the one keyed on `selectedSuiteId`) now reset their respective error dict to `{}` at the very top, before anything else -- so a stale error can never survive past the entity it was raised on, matching the same "reassess per entity" discipline the values themselves already had.

No new automated tests (pure client-side state-scoping bug, consistent with how this whole feature area has been verified live-only all session). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 526/529 in this worktree (same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). Verified live end-to-end as a real non-admin role (same `PLAN_MANAGE`-override setup as the entry above, since no default role combines that with lacking `SPEC_AUTO_APPROVE`): cleared a required field on Case A, confirmed the `REQUIRED_FIELD_MISSING` error appeared; switched to Case B and confirmed no error was shown and its own Severity field correctly displayed its own default value, untouched by anything that happened on Case A.

## Fixed: clicking an already-selected suite deselected it (2026-09-29)

Per direct request. `onSelectSuite` (`App.tsx`, wired to `VirtualizedSuiteTree`) toggled `selectedSuiteId` to `null` when the clicked suite was already the selected one (`prev === suiteId ? null : suiteId`) -- a leftover from before Pane 3's Suite Details view existed (see the "Suite click now shows a Suite Details pane" entry above), when selecting a suite only ever filtered the case list and toggling it off had a real "clear the filter" use. Now that clicking a suite also drives what's shown in Pane 3, re-clicking the selected suite would blank that pane back to the empty placeholder for no reason. Changed to unconditionally set `selectedSuiteId(suiteId)` -- no longer a toggle, so a click on the already-selected suite is a no-op that leaves it selected. Every other path that clears `selectedSuiteId` (switching projects, deleting the selected suite) is untouched.

No new automated tests (pure client-side selection-state behavior). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 526/529 in this worktree (same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). Verified live in a browser: clicked a suite (Pane 3 switched to its details), clicked it two more times in a row and confirmed it stayed selected and Pane 3 kept showing the same suite's details throughout; clicked a different suite and confirmed selection still switches normally.

## Fixed: invisible date-picker calendar icon; DATE fields' Admin Panel default value is now a real date picker too (2026-09-29)

Three requests, all about DATE-type custom fields.

- **Invisible calendar icon**: every native `<input type="date">` in this app sits on a dark background, but the browser's built-in calendar glyph renders in black by default regardless of page theme -- nearly invisible against it. There's no way to recolor it via an inline `style` prop (it's not a regular pseudo-element reachable that way), so a global rule was added to `apps/web/index.html`'s existing `<style>` block (the only other place any non-inline CSS already lives in this app): `input[type="date"]::-webkit-calendar-picker-indicator { filter: invert(1); cursor: pointer; }`, the standard fix for this exact problem. Applies everywhere a date input exists -- `CustomFieldEditor.tsx`'s DATE control, the Admin Panel's new DATE default-value picker below, and (previously unnoticed, fixed for free) the API Tokens tab's "Expires" date field.
- **DATE fields now get a real date picker for their Default Value, not a free-text box** -- `AdminPanelModal.tsx`'s field-editor form gained a third branch (alongside the existing CHECKBOX-gets-a-checkbox one) for `fieldType === "DATE"`: an `<input type="date">` bound to `fieldDefaultValue` instead of the shared plain-text input every other type still uses. This closes the loop with `CustomFieldEditor.tsx`'s own DATE control, which already used a native date input -- the admin-facing default-value editor was the one place still asking for a date as typed free text.
- **Placeholder/format guidance**: a native date input's `placeholder` attribute is defined by the HTML spec to be ignored for this input type (every browser shows its own locale-formatted `mm/dd/yyyy` hint instead, unconditionally) -- so literally setting one would have had no visible effect. Added a small caption below the input instead ("Pick a date, or type one as YYYY-MM-DD."), matching this form's existing small-grey-caption convention, which is what actually satisfies "tell the admin the expected format" now that a real picker means most admins won't need to type it at all.

No new automated tests (pure CSS + a form-control swap, no new backend surface). `tsc --noEmit` clean on `apps/web`. `npm test`: unchanged at 526/529 in this worktree (same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). Verified the calendar-icon fix in isolation first (a throwaway static HTML page, side-by-side before/after, confirming the icon is genuinely a barely-visible dark blob without the fix and a crisp white calendar glyph with it) before confirming the same CSS rule is loaded in the running app (`document.styleSheets`); created a real DATE field with a default via the Admin Panel's new picker and confirmed the create response's `seeded_count` matched the real pre-existing case count, exactly like the create-time freezing behavior from the entries above.

## Simplified the custom-field Options editor to one input per option; SINGLE_SELECT's Default Value is now a live dropdown (2026-09-29)

Two requests about the SINGLE_SELECT/MULTI_SELECT Options editor in the Admin Panel.

- **One "Option" input, not separate Label/Value ones.** `AdminPanelModal.tsx`'s Options list used to have two text inputs per row (`option_label`/`option_value`), even though nothing in this app ever displays them differently -- `CustomFieldEditor.tsx` always renders `option_label` and stores `option_value`. Collapsed to a single "Option" input whose `onChange` sets both fields to the same typed text. Frontend-only -- the two columns are unchanged in the DB/repository/backend; editing an older field whose label/value happened to differ will overwrite the value to match on next edit, which is the intended effect of collapsing the concept.
- **SINGLE_SELECT's Default Value is now a real `<select>`**, built directly from the Options list already in component state, instead of a free-text box asking the admin to retype an option string by hand with no guarantee it matched. It updates live as options are added/renamed/removed, with no extra wiring needed. (MULTI_SELECT's default is unchanged -- still the shared text input, since its default is a JSON array of multiple values, out of scope for this pass.)

No new automated tests (pure Admin Panel form UI, no new backend surface). `tsc --noEmit` clean on `apps/web`. Verified live in a browser: created a throwaway SINGLE_SELECT field, confirmed the Options list only ever shows one input per row, typed "High"/"Low" into two option rows and watched the Default Value dropdown list exactly those two choices live, saved (seeded onto pre-existing records as usual), then deleted the field to clean up.

## Focus the newly-added row when adding a custom field option (2026-09-29)

Per direct request: clicking "+ Add Option" for a SINGLE_SELECT/MULTI_SELECT field left focus on the button itself, needing an extra click into the new row before typing. `AdminPanelModal.tsx`'s `addFieldOption` now records the new row's index (mirroring `App.tsx`'s `stepActionRefs`/`pendingStepFocusIndexRef` pattern for the step editor's "+ Add Step"), and a new `useLayoutEffect` focuses that row's input once it exists in the DOM.

No new automated tests (pure client-side focus behavior). `tsc --noEmit` clean on `apps/web`. Verified live: clicked "+ Add Option" twice in a row and confirmed `document.activeElement` was the newly-added row each time, with the previously-typed option's value left untouched.

## Fixed: a custom field that's set required after being left blank now switches those blank values to the field's default (2026-09-30)

Elliot reported that clearing a SINGLE_SELECT custom field's value and then flipping the field to required (which per this session's rule always requires a usable default) left the already-cleared value sitting blank instead of picking up the new default.

- **Root cause**: `CustomFieldRepository.getValuesForEntity`/`getValuesForEntities` only fall back to the definition's `resolveDefaultValue()` when there's no `custom_field_values` row at all for that entity+definition. Clearing a field explicitly (selecting "—", or blanking a TEXT/NUMBER/DATE box) while the field was still optional writes a real row with every typed column `null` -- a genuinely different state from "never touched," and one the read-time fallback was never designed to see past. Once the field becomes required with a default, that blank row is no longer a valid state to leave sitting in the DB, but nothing ever revisited it.
- **Fix**: new `CustomFieldRepository.applyDefaultToBlankValues(definition)` (`packages/db`) -- finds every existing value row for the definition that's blank (every typed column `null`, or -- for MULTI_SELECT -- `json_value` of `'[]'`, matching `@testify/core`'s own `isEmpty()` semantics) and updates it to the definition's coerced default. An entity holding a real, non-blank value (including an explicit `false` on a CHECKBOX) is never touched -- this only replaces a blank, never a deliberate choice. A no-op with no default_value or one that doesn't coerce for the field's type, same as its create-time sibling `seedDefaultValueForAllEntities`. `PUT /api/v1/admin/custom-fields/:id` (`apps/server/src/routes/customFields.ts`) calls it right after `updateDefinition()` whenever the update leaves the field required (a usable default is already guaranteed at that point by the existing `requiredFieldDefaultError` check), and returns the count as `applied_default_count` in both the response body and the audit log diff -- an entity with no row at all is untouched by this method and needs no backend action, since it already reads as the default live via the existing read-time fallback.
- **Frontend**: `AdminPanelModal.tsx`'s save-success toast now shows "Default applied to N existing records." on the update path too (previously only ever shown for a brand-new field's `seeded_count`), reusing the exact same message with `applied_default_count` as the source on an update.

New tests: a new `describe('applyDefaultToBlankValues')` block in `packages/db/tests/custom_fields.repository.test.ts` (5 tests -- switches an explicit-blank value to the default once required; never touches an entity with a real value or overwrites a no-row entity; treats an explicit `false` CHECKBOX as non-blank; treats a MULTI_SELECT `[]` as blank too; no-op with no/unusable default). `apps/server/tests/custom_fields_admin_and_values.test.ts` gained an end-to-end route test (blank a SINGLE_SELECT value while optional, flip the field to required-with-default via `PUT`, confirm `applied_default_count: 1` and the value reads back as the default). `npm test`: 532/535 in this worktree (the usual 3 failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on `packages/db`/`apps/server`/`apps/web`. Verified live end-to-end against the real running dev server: created a SINGLE_SELECT field, set a real case's value to "High" then explicitly back to "—" (confirmed via a direct API read the stored value was a real `null` row, not "no row"), flipped the field to required with default "High" via the Admin Panel (toast read "✓ Custom field saved. Default applied to 1 existing record."), and confirmed via a direct API read the case's value was now "High".

## MULTI_SELECT custom fields: default value is now a pill toggle, matching the test-case editor; required now needs at least one option (2026-09-30)

Four related requests about MULTI_SELECT custom fields, following the same pattern already built for SINGLE_SELECT (see the two 2026-09-29 Options-editor entries and the required-switches-to-default entry above).

- **Default Value is now a pill toggle row**, `AdminPanelModal.tsx`, replacing the free-text JSON-array box MULTI_SELECT still used after the SINGLE_SELECT dropdown work -- styled identically to `CustomFieldEditor.tsx`'s own MULTI_SELECT control (same colors, same "✓ Label"/"— Label" pill shape), built live from the Options list already in component state, exactly like the SINGLE_SELECT dropdown's live-updates-with-`fieldOptions` approach. The underlying storage is unchanged -- still the same JSON-array string `custom_field_values.json_value` already uses -- so no backend or repository changes were needed for this part. A stale option value no longer present in `fieldOptions` (e.g. after a rename) simply isn't rendered as a pill. (This entry originally left removing an option's own default-selection unpruned until the next pill toggle -- fixed the same day, see the entry directly below.)
- **A required MULTI_SELECT field now needs at least one option toggled on as its default.** `resolveDefaultValue()` happily parses `'[]'` as a syntactically valid (but practically empty) array, so `requiredFieldDefaultError` (`apps/server/src/routes/customFields.ts`) gained an explicit extra check: a `MULTI_SELECT` default that resolves to a zero-length array is treated the same as no default at all, both on create and on update.
- **A case/suite with nothing toggled on for a MULTI_SELECT field already gets switched to the default once the field is made required** -- this was already covered by `CustomFieldRepository.applyDefaultToBlankValues` (added in the entry directly above this one), which already treated a MULTI_SELECT's blank state (`json_value` null, matching how `parseCustomFieldValue`'s `isEmpty()` check stores an explicitly-cleared selection) as blank and in need of the default. No additional backend code was needed for this part -- confirmed by a new end-to-end test rather than assumed.

New tests: `apps/server/tests/custom_fields_admin_and_values.test.ts` gained two tests -- one confirming a `'[]'` default is rejected (both create and update) the same way a blank string is, and one confirming making a MULTI_SELECT field required-with-default switches a case with nothing toggled on to that default (`applied_default_count: 1`), reusing the `applyDefaultToBlankValues` machinery from the entry above with no code changes needed to make it pass. `npm test`: unchanged at 532/535 in this worktree (14/14 in the custom-fields test file, same 3 unrelated failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on `apps/web`/`apps/server`. Verified live in a browser: created a MULTI_SELECT field, watched the Default Value area show "Add options below first." with zero options, added two options and watched matching pills appear live, tried to create it required with no pill toggled and got the "⚠️ A required custom field must have a default value." error, toggled one pill on and created successfully (toast: "Default applied to 15 existing records.").

## Fixed: deleting a selected default option left it silently stuck in the stored default, breaking Save (2026-09-30)

Elliot reported: create a MULTI_SELECT field with a couple of options toggled on as the default, delete one of those options, and Save fails with `The default value '["farts","fire"]' is not valid for a MULTI_SELECT field, so existing records would still have no value. Provide a valid default value.` -- a real gap in the entry directly above this one: its pill-toggle Default Value control filters `fieldOptions` at *render* time (so a removed option's pill correctly disappears from view) but never actually touched the underlying `fieldDefaultValue` JSON string on removal -- that stale value only ever got pruned the next time some *other* pill was clicked. Save therefore submitted a default still naming the deleted option, and `resolveDefaultValue`'s all-or-nothing validation (any element not in the current option set invalidates the whole default) rejected it outright.

- **Fix**: `removeFieldOption` (`AdminPanelModal.tsx`) now actively deselects the removed option from `fieldDefaultValue` at the moment it's deleted, not just visually hiding it -- for `MULTI_SELECT`, the option's value is filtered out of the JSON array (clearing it to `""` if that was the last selected value); for `SINGLE_SELECT`, if the removed option *was* the current default, it's cleared to `""` too, closing the identical latent gap there (same class of bug, same all-or-nothing `resolveDefaultValue` check, just never reported since a SINGLE_SELECT default is a single string rather than an array that's easy to leave partially valid).

No new automated tests (pure client-side form-state bug, no new backend surface -- the backend-side validation this surfaced was already covered by the previous entry's tests). `tsc --noEmit` clean on `apps/web`. Verified live against the exact field from Elliot's own report (`multi`, options `fire/water/air/earth/blood/farts`, default `["farts","fire"]`): deleted the `farts` option and confirmed its pill vanished from Default Value immediately, leaving `fire` still correctly selected -- then Saved successfully with no error (previously failed with the quoted message). Also verified the SINGLE_SELECT side: created a field with one option selected as its default, deleted that option, and confirmed the Default Value dropdown reset to "No default" immediately rather than silently holding the deleted option's value.

## Fixed: deleting an option a test case/suite had selected permanently blocked further edits to that field (2026-09-30)

Elliot reported the same underlying bug as the entry directly above, one layer deeper: the Default Value fix only covered a field's own definition-level default -- deleting an option that a *real test case or suite* had selected still left that entity's stored value naming the deleted option, and the next edit to that field on that entity (even one that never touches the stale selection -- e.g. toggling a *different* MULTI_SELECT pill, which resubmits the full current array) got rejected with `INVALID_FIELD_VALUE: '{option}' is not one of this field's configured options`, effectively locking the field on that entity until someone re-edited the definition.

- **Fix**: `CustomFieldRepository.updateDefinition` (`packages/db`) now prunes stale option references out of every existing `custom_field_values` row for the definition whenever `input.options` is provided, in the same transaction as the options replace -- `SINGLE_SELECT`: a value naming a removed option is cleared to `null`; `MULTI_SELECT`: a removed option is filtered out of the stored array, keeping whatever's still valid (a *partial* prune -- exactly mirroring the Default Value pill toggle's own "keep what's still selected" behavior, not an all-or-nothing wipe). A value unaffected by the removal (references only options that still exist) is left completely untouched. `apps/server/src/routes/customFields.ts`'s `PUT` handler needed no changes -- it already calls `applyDefaultToBlankValues()` right after `updateDefinition()` whenever the field is required, so a value pruned down to fully blank by this fix is immediately re-applied to the field's default in the same request, same as any other blank row.

New tests: 6 new cases in `packages/db/tests/custom_fields.repository.test.ts`'s new `describe('updateDefinition: removing a selected option deselects it from real entity values')` block (SINGLE_SELECT cleared to null / left untouched when unaffected; MULTI_SELECT partial prune / cleared to null when nothing valid remains; TestSuite values pruned the same way, other entities/definitions left alone; a no-op when the update doesn't touch `options` at all). `apps/server/tests/custom_fields_admin_and_values.test.ts` gained 2 end-to-end tests: one reproducing Elliot's exact regression (toggle a still-valid option alongside a since-removed one, confirm `200` instead of the quoted error) and one confirming the SINGLE_SELECT + required-with-default combination (pruning leaves the value blank, and `applied_default_count` in the same response confirms the default was immediately re-applied). `npm test`: 542/545 in this worktree (16/16 in the custom-fields route test file, 35/35 in the repository test file; the usual 3 failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on `packages/db`/`apps/server`. Verified live end-to-end against a real case: set a MULTI_SELECT case value to `["fire","water"]`, deleted the "water" option via the Admin Panel, confirmed a direct API read showed the value already pruned to `["fire"]`, then toggled "air" on for that same case and confirmed the save succeeded (`200`, value `["fire","air"]`) -- the exact edit that previously failed with the `INVALID_FIELD_VALUE` error.

## Added: resizable Suite Tree / Spec-Queue Grid panes (2026-09-30)

Panes 1 (Suite Tree, `280px`) and 2 (Spec/Execution Queue Grid, `420px`) were hardcoded pixel widths; Pane 3 was already fluid (`flex: 1`). Elliot asked how hard resizing would be to add -- investigation found the suite tree and grid components already size fluidly off their parent (`width: '100%'`/`flex: 1`) and their hand-rolled virtualization depends only on height/`scrollTop`, never width, so this was a self-contained `App.tsx`-only change with no other files touched.

- **Roll-your-own, no new dependency** (decided with Elliot over adding a resizable-panels library) -- two new 4px `<div>` dividers inserted as plain flex siblings between the panes (no `position: relative`/offset-math overlay needed). Dragging uses `window`-level `mousemove`/`mouseup` listeners added on `mousedown` and removed on `mouseup` (a fast drag outruns a thin element, so page-level tracking is required, not an `onMouseMove` on the divider itself), plus an unmount-safety `useEffect` cleanup.
- **Clamping**: Suite Tree 200-480px, Queue Grid 260-600px, plus a dynamic `window.innerWidth`-based floor so Pane 3 never drops below 360px even with both dividers dragged toward each other -- recomputed fresh on every `mousemove` tick, so it also adapts if the window itself is resized between drags.
- **Not persisted** -- widths reset to the 280px/420px defaults every session/reload, per direct request (no new localStorage key; this app's only existing localStorage usage is the auth token).
- Divider idle color matches the border it replaces (`#1f2937`, so the layout looks unchanged at rest); hover/drag color reuses the existing blue accent (`#3b82f6`) already used for the active `workspaceMode` toggle and selected-row borders elsewhere in this file, not the cyan reserved for the Execution-mode active-suite highlight.

No new automated tests (pure client-side layout/interaction, no new backend surface). `tsc --noEmit` clean on `apps/web`.

## Fixed: Suite Tree rows shifted on resize; Spec-mode version badge shrunk to a colored box (2026-09-30)

Two more requests from the same session as the resizable-panes feature above.

- **Suite Tree no longer reflows on resize.** Previously each row used `overflow: hidden`/`textOverflow: ellipsis` to shrink long names as the pane narrowed -- since sibling rows truncate at different points depending on their own name length, this made buttons/indicators land at inconsistent x-positions row to row as the divider was dragged (the reported "suites... not aligned"). `VirtualizedSuiteTree.tsx` now never truncates or wraps a name (`whiteSpace: nowrap`, no ellipsis, `flexShrink: 0` on the name/icon group) -- a name or a deep subtree that doesn't fit widens the row instead, and the container (`overflow: 'auto'`, was `overflowY` only) grows a horizontal scrollbar rather than reflowing anything. Each row is wrapped in an inner `width: 'fit-content'; minWidth: '100%'` sizer so every row's own box spans the full scrollable width (not just its own content's width) -- required for the next part to work correctly for short-named rows too, not just the widest one.
- **Action buttons/indicators (the plan-inclusion toggle, +/✏️/🗑️, and the Execution-mode pass/fail pill) are now pinned to the pane's right edge via `position: sticky; right: 8px`**, regardless of horizontal scroll position, per direct request ("buttons... should always remain visible"). `marginLeft: 'auto'` gives it its resting position at the end of the (now full-width) row; an opaque `backgroundColor` matching the pane's base color masks the row's own name text sliding underneath it as the tree scrolls horizontally.
- **Specification pane's version badge is now a small solid-colored box** (10x10px) instead of a wide text pill (`SpecCaseListGrid.tsx`) -- green for `APPROVED`, grey for `DRAFT` (plus blue for `IN_REVIEW`, red for `DEPRECATED`, an empty outlined box for no version yet), matching the exact ask; the full status is still available via the existing hover tooltip. Frees ~54px per row, which goes straight to the case title column.

No new automated tests (pure client-side layout/styling, no new backend surface). `tsc --noEmit` clean on `apps/web`.

## Removed: the "DB VERIFICATION STATS" footer from the Suite Tree pane (2026-10-01)

Elliot questioned whether this was still needed -- it wasn't. `App.tsx`'s Pane 1 footer showed a raw "Immutable Executions" / "Audit Logs" row count, fetched via `verifyDatabase()` (`GET /api/v1/executions/verify`, no auth, no pagination -- it returns every execution/step/audit-log row in the database) on mount, after every verdict submission, and after login. It was a debug/dev-verification leftover from an early slice with no real end-user purpose, and nothing else in the frontend read `dbVerification`.

Removed the footer JSX, the `dbVerification` state, `verifyDatabase()` itself, and all three call sites (mount effect, `submitVerdict`'s success path, login success) -- a verdict submission no longer fires an extra whole-database-dump fetch just to refresh a count nobody was looking at. The backend route itself (`GET /api/v1/executions/verify`, `apps/server/src/server.ts`) is untouched -- it's still exercised directly by `apps/server/tests/core_loop_e2e.test.ts` to assert the immutable audit trail end-to-end, which is a real, independent use of the same endpoint.

No new automated tests (pure UI removal, the one real consumer of the backend route is an existing test, unaffected). `tsc --noEmit` clean on `apps/web`.

## Added: search & filter for suites/cases in both modes, fully API-driven (2026-10-01)

Elliot asked for a search box plus filters you add one at a time (pick a property, then its value, e.g. a custom MULTI_SELECT field and the options to match), in both Spec and Execute mode, light on the system and fully usable over the API. Found along the way: `App.tsx` already had a `searchQuery` state and a `/` hotkey focusing `searchInputRef`, but no input was ever rendered, so both did nothing; and `TestCaseQueueGrid` filtered its rows internally while `selectedIndex` still indexed the *unfiltered* `workspace.cases` -- a latent wrong-row-selected bug the moment any filter applied.

- **One evaluator, on the server.** New `packages/core/src/case-filter/` (`validateCaseFilterRequest`, `matchesCase`, pure): field keys `priority`/`execution_type`/`version_status`/`in_plan`/`verdict`/`cf:<defId>`/`suite_cf:<defId>`; ops `any_of`, `all_of` (MULTI_SELECT), `contains` (TEXT), `eq`/`gte`/`lte`/`between` (NUMBER/DATE), `is` (CHECKBOX/`in_plan`), and `is_empty`/`is_not_empty` for anything. Filters AND together; `q` matches external id or title. A `suite_cf:` filter matches if the case's own suite **or any ancestor** satisfies it. Every validation error names its `filters[i]` index.
- **Routes**, `apps/server/src/routes/caseSearch.ts` (`SPEC_VIEW`-gated, nested under `:projectId`, so API tokens and project overrides work): `GET .../case-search/fields` (the catalog: built-ins plus visible TestCase/TestSuite custom fields with options) and `POST .../case-search` (`{q, filters, plan_id?, build_id?}` → `{case_ids, suite_ids, total_cases}`; `suite_ids` includes every ancestor of a match). Fixed query count per request -- custom-field values, plan links, and latest verdicts are each loaded only when a filter needs them. 400 `INVALID_FILTER` for bad filters / `in_plan` without `plan_id` / `verdict` without `build_id`; 404 for a plan/build from another project.
- **Frontend**: new `CaseFilterPanel.tsx` in Pane 1 under the Execute/Spec toggle -- search input (now wired to `/`), "+ Filter" rows (`[property ▾] [value] [×]`, value control per type: pills, an any/all switch for MULTI_SELECT, text, min–max range, yes/no), "N of M cases", "Clear". Session-only. A row with no value yet is not sent; a row not applicable in the current context (Verdict in Spec mode, no plan/run selected) stays on screen dimmed rather than being deleted. App sends a debounced (250ms) request guarded by `caseSearchRequestSeq`, re-evaluated when `specData`/`workspace` change or after a custom-field value save (`filterDataTick`), and **narrows its already-loaded data to the returned ids** -- the existing spec-tree/plan-cases fetches are untouched. The tree is pruned to `suite_ids`. Filtering was removed from both grids, so it lives in exactly one place: Execute mode maps between "visible position" and `workspace.cases` index (`visibleCaseIndices`) for the grid, `j/k`, verdict auto-advance, the Pass/Skip buttons, and Ctrl+Enter's next-folder jump. A selected case/suite that a filter hides stays selected (Pane 3 keeps showing it); only the lists narrow. The panel stops Ctrl/Cmd+Enter from propagating, since the hotkey engine would otherwise treat it in any input as "submit notes and record a verdict".

New tests: `packages/core/tests/caseFilter.test.ts` (12), `apps/server/tests/case_search.test.ts` (7). `npm test`: 561/564 (the usual 3 failures confined to `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on all four workspaces. Both routes smoke-tested with curl against the live dev server; UI verification handed to Elliot.

Follow-up the same day: every custom-field filter row (case or suite field) now has a "(no value)" pill that sends `is_empty` -- the only way to find cases where an optional field was never filled in (an option pill, a range or `contains` can't match a blank, and a CHECKBOX's "never set" is distinct from an explicit `false`). It's exclusive with the regular value: picking it clears the value (text/number/date/checkbox inputs are replaced by the pill), and picking an option pill switches back out. Not offered for built-ins, which always have a value, nor (per direct request) for CHECKBOX fields, whose filter is just Yes/No. `is_not_empty` stays API-only, and `is_empty` on a CHECKBOX still works via the API.

Second follow-up: dropped the "Suite: " label prefix from suite fields in `GET .../case-search/fields` (the picker already groups them under "Suite fields"; `source` says it for API callers). Fixed suite CHECKBOX filtering, reproduced against live data: a box that was never set has **no value** (null), not `false` -- and that's every case/suite created while the field's default is unchecked, since the Admin Panel saves an unchecked default as no default (`default_value: null`), so `seedDefaultValueForAllEntities` seeds nothing and `getValuesForEntities` reads null. (Explicitly unticking in `CustomFieldEditor` does send and store a real `false`; an earlier draft of this note wrongly said unticking stored null.) "No" only matched explicit `false`, so it missed every never-set box. A CHECKBOX `is` filter now treats null as "No" (it displays unticked), for case and suite fields alike; `is_empty` still distinguishes unset from explicit `false` via the API. Suite CHECKBOX filters also no longer inherit from ancestors -- every suite shows a definite ticked/unticked box, so inheriting made a child that visibly shows unticked still match "Yes" through a ticked parent; every other suite field type still inherits. And when **only** suite filters are active (no text search), a suite matching on its own values is included in `suite_ids` even if it has no cases, so an empty unticked suite still shows under "No".

Not built: no searching summary/preconditions/step text (decided: ID + title only; suite names were added 2026-10-06).

## Changed: DRAFT version indicator is an outline, not a fill (2026-10-01)

Per direct request: in `SpecCaseListGrid.tsx`'s case list, the grey solid DRAFT square was hard to tell apart from APPROVED's solid green at a glance. DRAFT now renders as a 1.5px grey (`#9ca3af`) outline; APPROVED/IN_REVIEW/DEPRECATED stay solid fills, and "no version" stays the dimmer `#374151` outline. Both outlined boxes gained `box-sizing: border-box` so every indicator is exactly 10x10px. `tsc --noEmit` clean on `apps/web`; visual check handed to Elliot.

## Changed: approving a draft re-pins ACTIVE plans to it, so Execute mode shows the last approved version (2026-10-01)

Elliot reported draft changes showing in Execute mode. Reproduced via the API rather than assumed: a plan's case content (summary/preconditions/steps) was already pinned per plan (`test_plan_cases.test_case_version_id`), and Execute mode kept showing approved v1 while v2 was a draft. What Elliot actually saw (confirmed on retest) were the **unversioned** fields -- the title (deliberately unversioned, editable any time) and custom field values -- not version content. The real gap found alongside: approving a draft never moved any plan's pin, so Execute mode kept showing v1 forever, never the new approved version (`TestPlanRepository.updateCaseVersionPin` existed but nothing called it).

- New `TestPlanRepository.repinCaseInActivePlans(caseId, versionId)`: one UPDATE moving every pin of that case in an **ACTIVE** plan onto the given version. LOCKED/ARCHIVED plans keep their pin. Executions are untouched -- they reference the plan-case row and the old version's steps, which are never deleted.
- `POST .../test-case-versions/:versionId/approve` (`specEditing.ts`) now runs the status change and the re-pin in one transaction, and returns `repinned_plan_count` (also in the `CASE_VERSION_APPROVED` audit diff). Auto-approve-on-create needs nothing (a brand-new case isn't in any plan yet).

**Decided with Elliot: custom fields stay as they are.** Custom field values are unversioned on the backend (by the original custom-fields design) while the Spec-mode UI only lets you edit them while the case is a DRAFT -- so an edit goes live in every plan immediately, survives an abandoned draft, and isn't recorded on executions. Raised explicitly with the alternatives (make them editable any time, or version them per case version); Elliot chose to leave the current behavior. Don't "fix" this unprompted.

New test: `apps/server/tests/spec_editing.test.ts` (+1 -- draft v2 doesn't leak into Execute mode, approving re-pins the ACTIVE plan to v2 with v2's summary/steps, a LOCKED plan stays on v1). `npm test`: 563/567 -- the usual 3 failures in `.claude/worktrees/vigilant-haslett-05b0d0/` plus a load-related timeout in `batch_and_xml.test.ts` that passes 22/22 in isolation. `tsc --noEmit` clean on `packages/db`/`apps/server`.

## Changed: case/suite title fields fill their row; case priority/type moved to their own line (2026-10-01)

Per direct request, `App.tsx`'s Spec-mode detail pane. The case header's left block is now two rows: row 1 is the external id plus the title input, which stretches (`flex: 1; minWidth: 0`) all the way to the right-hand action buttons (Edit/Delete) instead of sitting at a fixed `minWidth: 200px`; row 2 is always its own line, holding priority, execution type, the version badge, and Approve. The Suite Details name input likewise stretches across its whole row (was `minWidth: 240px`). Layout only. `tsc --noEmit` clean on `apps/web`; visual check handed to Elliot.

## Changed: version lifecycle is now DRAFT / APPROVED / DEPRECATED -- dropped IN_REVIEW, added Deprecate and Restore (2026-10-01)

Elliot asked how to set a case to "In Review" or "Deprecated"; there was no way (the status column accepted both, `SpecCaseListGrid` even colored them, but the only status-changing route was DRAFT -> APPROVED). Decided with him: **IN_REVIEW removed entirely** (never written anywhere, so no data migration) -- dropped from `TestCaseVersionRepository`'s status unions, `caseSearch.ts`'s `version_status` options, the grid colors, and the `types.ts`/export-types comments.

- **New routes** (`specEditing.ts`, `SPEC_APPROVE`-gated like approve): `POST .../test-case-versions/:versionId/deprecate` (APPROVED -> DEPRECATED) and `.../restore` (DEPRECATED -> APPROVED). Both act only on the case's latest version (422 `VERSION_NOT_LATEST` otherwise) and only from the right source status (422 `VERSION_NOT_APPROVED`/`VERSION_NOT_DEPRECATED`) -- a DRAFT can never be deprecated, or Restore would turn never-reviewed content into APPROVED. Restore runs `repinCaseInActivePlans` in the same transaction. Audit rows `CASE_VERSION_DEPRECATED`/`CASE_VERSION_RESTORED`.
- **Editing a deprecated case is blocked**: create-draft returns 409 ("restore it before editing"), and the Edit button only ever shows for APPROVED -- otherwise a new draft would silently un-deprecate it.
- **Plans**: fixed `resolveCaseLinkability`, which returned `allowDraft` for any non-APPROVED status -- with `allow_draft_plan_linking: true`, a DEPRECATED case would have been linkable. DEPRECATED is now never linkable (also covers `batchExecution.ts`'s auto-link). Plans already containing the case keep it, with its run history, and it executes normally.
- **Hidden by default**: `GET .../spec-tree` omits cases whose latest version is DEPRECATED -- from the case list *and* the tree's `total_case_count`/`in_plan_count` -- unless `?include_deprecated=true`. The frontend's new "Show deprecated" pill (`CaseFilterPanel` footer, Spec mode only, session-only `showDeprecated` state in `App.tsx`) feeds that param through `refreshSpecTree`. Shown deprecated rows have **no** status box (an invisible same-size placeholder keeps id/title aligned) and are dimmed. Deprecating with the toggle off shows a toast saying where the case went, since it leaves the list and the detail pane.
- **The lifecycle button**: Elliot picked a split button, but with IN_REVIEW gone every status has exactly one next step, so it's a single context button in the Approve slot: DRAFT "✓ Approve" (unchanged), APPROVED "Deprecate" (muted red outline), DEPRECATED "↺ Restore" (grey outline). `handleVersionTransition` mirrors `handleApproveVersion` (incl. `handleAuthExpiry`).

New tests: `apps/server/tests/spec_editing.test.ts` (+3 -- full round trip incl. 409 on editing while deprecated and spec-tree hiding/counts with and without `include_deprecated`; draft/non-latest 422s and a Tester's 403; not linkable even with draft linking allowed). `packages/db/tests/repositories.test.ts` switched its one `IN_REVIEW` fixture to `DEPRECATED`. `npm test`: 567/570 (the usual 3 failures in `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on all four workspaces; UI verification handed to Elliot.

## Added: selecting a suite in Execute mode narrows the queue to that suite (2026-10-01)

Per direct request, `apps/web/src/App.tsx`. New `execSuiteFilterId` state, deliberately separate from Spec mode's `selectedSuiteId` (which also drives Pane 3's Suite Details), so browsing suites in one mode never silently narrows the other. In Execute mode, clicking a suite lists only that suite's own cases (direct cases, same rule as Spec mode's list); clicking it again -- or the new "📁 <suite> ✕" chip in the queue header -- shows everything again. Selecting a suite whose cases don't include the active case jumps to that suite's first case. Reset on project switch.

- `queueCaseIndices` (search/filter result narrowed to the suite) is what the grid and `j/k` now work against; the search/filter-only `visibleCaseIndices` and suite-tree-order `executionCaseOrderByCaseIndex` are unchanged.
- **Finishing a suite flows into the next one**: new `advanceToCase(target)` moves the active case and, when the queue is narrowed and the target is in a different suite, moves the suite selection with it. Used by Ctrl+Enter (already suite-order), the Pass/Skip buttons (`nextVisibleCaseIndex` now falls back to `crossSuiteNextCaseIndex` -- the next case in suite-tree order outside the current suite), and the `p`/`s` hotkeys via a new `useHotkeyEngine` option `onAdvancePastEnd`, called instead of doing nothing when a rapid verdict lands on the list's last case.
- Empty-state message when a selected suite has none of its cases in the plan.

No new automated tests (client-side selection/navigation, consistent with how this area has been verified). `tsc --noEmit` clean on `apps/web`; web tests 56/56. Manual verification handed to Elliot.

## Added: Close Run / Open Run, auto-close when every case has a result; fixed verdicts going to the wrong run (2026-10-02)

Per direct request. The server already refused executions on a `CLOSED` build (`server.ts`'s single route and `batchExecution.ts`, 422 `BUILD_CLOSED`) and already had `PUT .../plans/:planId/builds/:buildId` (`BUILD_MANAGE`) to change a run's status -- what was missing was any way to close one from Execute mode, auto-closing, and honoring "closed" in the UI.

- **Auto-close**: new `BuildRepository.closeIfComplete(buildId)` closes the build once every case in its plan has at least one execution in it (no-op if already closed or the plan has no cases). New `apps/server/src/buildAutoClose.ts` (`autoCloseBuildIfComplete`) runs it after both execution routes record, writes a `BUILD_AUTO_CLOSED` audit row when it fires, and both responses now carry `build_status` (`BatchExecutionResponse.build_status` added in `packages/core`). Reopening an already-complete run and recording another result closes it again straight away -- that's the rule as stated ("when all the test cases have results, the run closes").
- **UI** (`App.tsx`, `CaseFilterPanel.tsx`): a "Close Run"/"Open Run" button next to "+ Filter", Execute mode only, gated on `BUILD_MANAGE` (`hasBuildManagePermission`; disabled with a tooltip otherwise), calling the existing PUT route. While the selected run is `CLOSED` (`isRunClosed`): `submitVerdict` refuses with a toast, the four verdict buttons are dimmed and guarded, the Notes field is disabled, and the hotkey engine blocks `p/f/b/s` and Ctrl+Enter via a new `useHotkeyEngine` option `blockVerdictsReason` (j/k still work). When a recorded result auto-closes the run, the dropdown entry flips to closed and a toast says so.
- **Run dropdown label**: no more `[OPEN]`; only a closed run gets a suffix, `[CLOSE]` (Elliot's exact wording).
- **Fixed a real bug found while wiring this**: `submitVerdict` posted `build_id: workspace.build.id`, but `refreshExecutionWorkspace` always sets `workspace.build` to `builds[0]` (the plan's newest run) regardless of the dropdown -- so with an older run selected, results were displayed for that run but **recorded against the newest one**. It now posts `selectedRunId` (falling back to `workspace.build.id`).
- **Noticed, fixed next**: `submitVerdict` sent a fabricated random `execution_duration_ms` -- see "Changed: manual test execution is no longer timed" below.

New tests: `apps/server/tests/run_close.test.ts` (2 -- batch-all-but-one stays OPEN, the last single result auto-closes with an audit row, further results 422, reopen allows recording again; a manually closed run blocks results and a Tester gets 403 opening/closing). `npm test`: 569/572 (the usual 3 failures in `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on all four workspaces; UI verification handed to Elliot.

## Changed: auto-close is once-only; "[CLOSED]" suffix; results blocked when there's no run (2026-10-02)

Follow-ups to the entry directly above, per direct request:

- **Auto-close fires only the first time a run becomes complete.** `autoCloseBuildIfComplete` (`apps/server/src/buildAutoClose.ts`) now skips if a `BUILD_AUTO_CLOSED` audit row already exists for the build -- a run that auto-closed and was then reopened to change a result is never auto-closed again. The immutable audit row doubles as the once-only marker, so no schema change was needed. (Supersedes the previous entry's "reopening a complete run and recording again closes it again" note.)
- **Dropdown suffix is `[CLOSED]`**, not `[CLOSE]`.
- **No run, no results**: in Execute mode with no run selected (the plan has none), a yellow warning banner (the same amber style as "No test plan set") reads "Create a test run to record test execution.", and recording is blocked the same way a closed run is -- `App.tsx`'s new `verdictBlockReason` (`NO_RUN_MESSAGE` or `RUN_CLOSED_MESSAGE`) now drives the verdict buttons, Notes, `submitVerdict`, and the hotkey engine's `blockVerdictsReason`. `submitVerdict` posts `selectedRunId` only, dropping the `workspace.build.id` fallback (which was a fake placeholder id when no run existed).
- **Removed the "run was closed" toast** on auto-close; the dropdown entry still flips to `[CLOSED]`.

`apps/server/tests/run_close.test.ts` extended: after reopening a run that already auto-closed, recording another result leaves it `OPEN` and no second audit row is written. `tsc --noEmit` clean on `apps/web`/`apps/server`.

## Changed: manual test execution is no longer timed (2026-10-02)

Per direct request ("get rid of the time tracking/reporting completely for manual test execution"), following the finding flagged in the Close Run entry above: `App.tsx`'s `submitVerdict` sent `execution_duration_ms: Math.floor(Math.random() * 800) + 200` on every UI verdict -- a fabricated duration that made Reports' "Slowest" table noise for manually executed cases.

- `submitVerdict` no longer sends any duration.
- `POST /api/v1/executions` (`server.ts`, the single-result route the UI uses) now always stores `execution_duration_ms: null`, ignoring any supplied value, and `execution_duration_ms` was dropped from its body type. Durations come only from automated results via the batch route (`batchExecution.ts`, unchanged), which is all the "Slowest" ranking now reflects.
- `ReportingModal.tsx`: the column is labeled "SLOWEST (AUTOMATED)" with a tooltip explaining manual execution isn't timed; empty state reads "No automated results with durations yet." Flakiness is unaffected (it's verdict-based, not time-based).

New test: `apps/server/tests/reports.test.ts` (+1 -- the manual route stores null even when a duration is sent). `core_loop_e2e.test.ts` still sends durations to the manual route; harmless now (ignored, never asserted). `tsc --noEmit` clean on `apps/server`/`apps/web`.

## Changed: no sample projects on startup; real Project create/edit/delete (2026-10-05)

Elliot no longer wants the sample suites/cases/projects/plans/runs. Removing them exposed that **projects couldn't really be created** -- `EntityManagementModal`/`handleSaveEntity`'s PROJECT branch was the last client-only mock (the long-flagged gap below), so an empty database would have had no way to add one. Decided with Elliot: build real Project CRUD, keep the dev test users.

- **Seeding** (`apps/server/src/server.ts`): the core-loop sample project (SHOP suite/10 cases/plan/run) is seeded only when `NODE_ENV=test` (the test suite builds on its fixed ids via `serverInstance.seed`) or `SEED_SAMPLE_DATA=true`; otherwise `seed` is `null` and a dev/real server starts with **no projects**. `seed_dev_fixtures.ts` no longer creates the BANK/ADMN projects -- only the six role users and `override_tester`'s permission override; `project_admin` lost its per-project Admin role (no project to attach it to; assign one in the Matrix tab). The legacy `GET /api/v1/workspace` (hardwired to the sample project) now 404s when it isn't seeded, and the execution route's `EXECUTION_RECORDED` audit row now uses the run's real project instead of the hardwired `seed.projectId`.
- **New routes** (`apps/server/src/routes/projects.ts`): `POST /api/v1/projects` (`PROJECT_CREATE`; name required; prefix required, normalized to uppercase, `^[A-Z][A-Z0-9]{0,9}$`, unique -> 409), `PUT /api/v1/projects/:projectId` (`PROJECT_CREATE` -- the registry has no edit key; name/prefix/description; the **prefix is locked once the project has cases**, since it's part of their external ids -> 409), `DELETE /api/v1/projects/:projectId[?force=true]` (`PROJECT_DELETE`). Each writes a `PROJECT_CREATED`/`UPDATED`/`DELETED` audit row.
- **Delete** follows the plan/run warn-then-confirm shape: new `ProjectRepository.getContentCounts`/`deleteWithForce` (`packages/db`). Without `force`, a project with any suites/cases/plans/runs is untouched and `sendProjectInUseError` (409 `PROJECT_IN_USE`, `errors.ts`) names the counts. With `force`, one transaction deletes, in RESTRICT-safe order: executions (steps cascade) -> runs -> plan links (incl. any link to this project's cases) -> plans -> custom field values on its cases/suites and its project-scoped field definitions -> cases (versions/steps cascade) -> suites (`parent_suite_id` is RESTRICT, so the tree is detached first) -> the project (role assignments, permission overrides, API tokens cascade). Audit rows stay.
- **Frontend** (`App.tsx`): `projectsList`/`plansList` start empty (they used to start from fake placeholder projects/plans that never existed); `loadProjects` applies the real list even when empty; with no project, plans and the spec tree clear. ➕/✏️ call the real routes; 🗑️ now deletes directly via `handleDeleteProjectClick`, showing the same yellow "Confirm Deletion" banner as plans/runs (`deleteProjectPrompt`) when the project has content. `EntityManagementModal` validates the prefix client-side and no longer defaults it to `TLS`.

New tests: `apps/server/tests/projects_crud.test.ts` (4 -- create/normalize/validate/unique prefix; rename + prefix lock once cases exist; blocked-then-forced delete of the seeded project including a recorded result, verifying every child table is emptied and the audit row written; empty project deletes immediately, Tester gets 403). `npm test`: 574/577 (the usual 3 failures in `.claude/worktrees/vigilant-haslett-05b0d0/`). `tsc --noEmit` clean on all four workspaces. Verified live: a fresh dev server lists zero projects, the fixture users still log in, and the app renders its empty state after login with no failing requests.

## Fixed: imports over ~750 KB failed with "Unexpected end of JSON input" (2026-10-05)

Elliot hit this importing TestLink suites. The import wizard sends the file base64-encoded inside a JSON body (~1.33x the file size), and Fastify's default 1 MB `bodyLimit` rejected it mid-upload. The Vite dev proxy logged `EPIPE` and returned an empty 500, and `ImportWizardModal.tsx` then called `res.json()` on the empty body. Fixed both ends: `POST /api/v1/imports/dry-run` and `/execute` (`apps/server/src/routes/ingestion.ts`) now set a route-level `bodyLimit` of 140 MB (`IMPORT_BODY_LIMIT_BYTES`, sized to the existing 100 MB multipart file limit plus base64 overhead), and the wizard parses replies via `readJsonResponse` (empty/non-JSON -> `{}`) with `describeFailedResponse` producing a readable message (413 -> "The file is too large to import.", 5xx -> the status). New test in `batch_and_xml.test.ts`: a ~2 MB auto-detected TestLink XML dry-run returns 200.

## Added: import can create new single-/multi-select fields, with options taken from the file (2026-10-05)

Per direct request: an unmapped import column (e.g. TestLink's `automationStatus`, samples "N/A, No, Done, To Do") can now be created as a `SINGLE_SELECT` or `MULTI_SELECT` field -- previously both were disabled under "Create New" for lack of an options editor.

- **Options come from the file.** New `packages/core/src/ingestion/importFieldValues.ts`: `collectImportFieldOptions(suites, key, type)` returns every distinct non-empty value for the column across the whole parsed tree (case-insensitive key, first-seen order, trimmed); `MULTI_SELECT` first splits each value on commas via `splitMultiSelectValue`. `ingestion.ts`'s execute `AUTO_CREATE` passes these as the new definition's options.
- **Values are converted to match.** At execute time a `fieldTypeByDefId` map (every visible definition, so this also covers routing to an *existing* field) splits a `MULTI_SELECT` column's text into an array and trims a `SINGLE_SELECT` value before `setValue` -- previously routing a text column to an existing multi-select failed validation for every value.
- **Preview**: dry-run's `UnmappedCustomField` gained `distinct_values` (up to `MAX_DISTINCT_IMPORT_VALUES` = 200) and `distinct_values_truncated`. `ImportWizardModal.tsx` now offers both select types under "Create New" and lists the options a new field would get (split for multi-select), noting when the preview is capped -- the server always uses every distinct value in the file.

New tests: `packages/core/tests/importFieldValues.test.ts` (3), `apps/server/tests/batch_and_xml.test.ts` (+1 -- dry-run reports the distinct values; execute creates a SINGLE_SELECT with options N/A/Done/To Do and a MULTI_SELECT with ui/api/slow from comma-separated cells, with no skipped values, and a case reads back `'To Do'` / `['slow','ui']`).

## Added: drag-and-drop moving of suites and cases, with Shift/Ctrl multi-select (Spec mode) (2026-10-05)

Per direct request; decided with Elliot: move only (drop *into* a suite, or suites to the top level -- no reordering, since cases have no position column), Shift = range and Ctrl/Cmd = toggle, Spec mode only (`SPEC_EDIT`).

- **Route** `POST /api/v1/projects/:projectId/spec-move` (`specEditing.ts`): `{ suite_ids?, case_ids?, target_suite_id: string | null }`, one transaction, all-or-nothing. 404 for any id outside the project, 400 for an unknown target, cases to the top level (`test_cases.test_suite_id` is NOT NULL), or a suite into itself/its own sub-suite. Normalizes before moving: a selected suite inside another selected suite travels with its ancestor; a selected case whose suite is moving stays in it; already-there items are no-ops. Returns `{moved_suite_count, moved_case_count}`; one `SPEC_ITEMS_MOVED` audit row.
- `TestSuiteRepository.move` now uses a `runInTransaction` helper (same as `CustomFieldRepository`'s) instead of always opening its own transaction, so the route can call it inside one.
- **UI** (`App.tsx`, `VirtualizedSuiteTree.tsx`, `SpecCaseListGrid.tsx`): `specSelectedSuiteIds`/`specSelectedCaseIds` sets with range anchors; a plain click behaves exactly as before and resets the selection to that row; Shift ranges follow visible order (the expanded tree / the case list); a selection lives in one list at a time; Escape, mode or project switch clears it. Native HTML5 drag: dragging a selected row drags the selection, otherwise just that row; suite rows are drop targets (dashed outline on hover), and a "⤒ Move to top level" zone appears at the top of the tree only while suites are dragged. Invalid targets don't `preventDefault`, so the browser shows no-drop. `setDragPayload` is deferred out of `dragstart` (changing the DOM there can cancel the drag), and a window `dragend` listener clears drag state if a virtualized source row unmounted mid-drag. Success toasts "Moved N cases to <suite>" and refreshes the spec tree.

New tests: `apps/server/tests/spec_editing.test.ts` (+3 -- multi-case move; nested parent+child selection moves only the parent and the child's path follows; move to top level; 400s for a cycle, cases to top level and an unknown target; a partly unknown id list moves nothing; Viewer 403). Verified live in the browser: Shift-click highlights a range; a dispatched drag of the selection onto another suite is accepted and sends the move request.

## Reports overhaul, phase 1: one report engine behind a catalog-driven API (2026-10-06)

Elliot expects execution and case writing to become mostly automated/agent-driven, with reports read by QA engineers troubleshooting, by stakeholders, and by agents over the API or MCP. The original reporting feature (2026-09-21 entry above) was four GET routes and four cards that couldn't answer what broke since the last run, since when, with what error, or whether it's flaky. Its "flakiness" counted every verdict change, so a real fix counted as flaky. Planned with Elliot as three phases:
1. Engine + REST (this entry).
2. A full Reports view in the web app, replacing `ReportingModal`.
3. An MCP endpoint built into the API server.

v1 covers run summary + diff, case history, test health, and breakdowns & trends.

- **Result capture.** The batch API accepted `stack_trace` and `runner_info` (commit SHA, CI run id) but threw them away. It also stuffed environment tags into `executions.custom_fields_snapshot`, and the manual route wrote a fabricated `{environment: 'STAGING'}` there.
  - New nullable columns on `executions` (`001_initial_schema.ts`, edited in place): `failure_message`, `stack_trace`, `environment` (JSON), `runner` (JSON: name/run_id/job_name/commit_sha/url) and `source` (`UI` | `API`).
  - New index `idx_executions_case_time`.
  - `BatchExecutionItem` gained `failure_message`; `runner_info` gained `url`. Only known runner keys are kept.
  - `custom_fields_snapshot` is now `'{}'` on both execution routes. The execution-results export reads `environment` instead.
- **Queries** (`ExecutionRepository`). These replace `getLatestExecutionsForPlanAcrossBuilds` (per-build loop), `getAverageDurationByPlanCase`, `getVerdictVolatility` and `TestSuiteRepository.getCoverageByPlan`, all removed:
  - `getFinalResultsForRuns(planId, runIds)`: one query. Window over (run, plan case): latest execution, plus `attempts`/`had_pass`/`had_fail`.
  - `getCaseHistory`: across all plans, keyset-paginated.
  - `getCaseVerdictTimeline`, `getLastExecutedAtByCase`, `getActivity`.
  - `findByProjectWithLatestVersion`'s `latest_version` also carries `updated_at`, used for the draft age.
- **Pure engine** (`packages/core/src/reporting/`, rewritten):
  - `verdicts.ts`: buckets incl. OTHER for RETEST_REQUIRED/KNOWN_ISSUE; pass rate = passed / (total − untested − skipped); completion.
  - `runDiff.ts`: new_failure / fixed / still_failing / not_run / added / removed, plus failing-since.
  - `health.ts`: flip score `(transitions − 1) / (outcomes − 2)`, so a single break or fix scores 0; pass-after-retry; median/slowdown; consecutive failures.
  - `caseHistory.ts`, `breakdown.ts`, `trend.ts`, `csv.ts`.
  - `markdown.ts`: run summary for PR/chat comments.
  - `catalog.ts`: `REPORT_CATALOG` (each report's id, description, params as JSON Schema, formats), `REPORT_DEFINITIONS` (how every number is computed) and `validateReportParams`. The catalog is the single definition that the REST API, the coming MCP tools and the coming UI are driven by.
- **Flaky threshold.** A case counts as flaky at flip score ≥ 0.3, or if it both passed and failed within one run. Decided after seeing demo data: a case that broke for three runs and was then fixed scored 0.17 and was noise in the flaky list.
- **Case filter extracted.** `routes/caseSearch.ts`'s evaluation moved into `apps/server/src/services/caseFilterService.ts` (`fieldCatalog`, `evaluate`). Every report takes the same optional `filter: {q, filters}` as case search. The verdict filter now uses `getFinalResultsForRuns`.
- **Routes** (`routes/reports.ts`, replacing the four old GET routes; `SPEC_VIEW`):
  - `GET /api/v1/projects/:projectId/reports`: the catalog plus definitions.
  - `POST /api/v1/projects/:projectId/reports/:reportId[?format=json|markdown|csv]`: body = params.
  - Errors: 400 `INVALID_PARAMS` names each bad param; 404 for unknown reports or ids from another project.
- **`apps/server/src/services/reportService.ts`.** One method per report, shared with the coming MCP tools:
  - `overview`
  - `run_summary`: compares with the previous run of the plan by default, `compare_to` for any run, `null` for none.
  - `case_history`: takes an id or external id.
  - `plan_trend`
  - `test_health`: flaky / slowest / slowing (≥ 1.2×) / always failing (3+ runs) / stale.
  - `breakdown`: coverage without a run, verdicts per group with one. Groups by suite / priority / execution type / status / tester / case or suite custom field. Multi-select values put a case in several groups. Suite fields inherit like the suite filter.
- **Known simplification.** Run totals use the plan's current case list, so a case added later shows as untested in earlier runs. This is documented in `REPORT_DEFINITIONS`.
- **Fixed a real security gap found while doing this.** A project-scoped API token passed `requirePermission` on *any* project's `/projects/:projectId/...` route (reports, case search, exports, spec editing, plan CRUD...). Only `batchExecution.ts` and `ingestion.ts` checked the token's project, by hand. `authenticateApiToken` (`middleware/auth.ts`) now refuses a token whose bound project differs from the route's `:projectId` / `?project_id` with `403 TOKEN_PROJECT_MISMATCH`, once, centrally.
- **Demo data.** New `apps/server/scripts/report-demo.ts` (`npx tsx apps/server/scripts/report-demo.ts`, `TESTIFY_URL` to override). Through the public API it builds a "Report Demo" project with 12 cases and 8 runs: a regression, a fix, flip-flopping, pass-after-retry, a slowing case, always failing, not run in the latest run, never run, and manual results. It prints the project id and a `SPEC_VIEW`+`EXECUTE_RUN` token. Verified against a throwaway server instance.
- **Docs.** New `docs/reports_api_and_mcp.md` covers the API, definitions, and how to send results that make good reports.

**Tests:**
- `packages/core/tests/reporting.test.ts`: rewritten, 18 tests.
- `packages/db/tests/execution_reporting.repository.test.ts`: rewritten, 5 tests (multi-run window, created_at tie-break, cross-plan pagination, staleness/activity).
- `apps/server/tests/reports.test.ts`: rewritten, 16 tests. A fixed 3-run fixture covers every report incl. Markdown/CSV, filter scoping, explicit/no comparison, 400/404/403/401, token own-project vs. other-project, and result capture. The 3 duration regression tests are kept.
- The `getCoverageByPlan` repository test was removed with the method.

**Results:**
- `npm test`: 594/597. The 3 failures are the usual ones in `.claude/worktrees/vigilant-haslett-05b0d0/`.
- `tsc --noEmit` is clean on all four workspaces.
- The old `ReportingModal` called the removed routes until phase 2 (below) replaced it.

## Reports overhaul, phase 2: a full Reports view replaces the modal (2026-10-06)

Per the plan agreed with Elliot (see phase 1 above), the 960px `ReportingModal` is deleted. **📊 Reports** in the header now switches the app into a full-width Reports view in place of the three panes (`appView: "WORKSPACE" | "REPORTS"` in `App.tsx`). Execute/Spec state is kept for when you come back ("← Back to workspace"), and the header's Project / Plan / Run pickers stay visible as the view's scope.

- **Components** (`apps/web/src/components/reports/`):
  - **Data.** `shared.tsx` has `runReport`, `downloadReportCsv`, the `useReport` hook (refetches on param change, ignores superseded responses), plus formatting and small UI pieces.
  - **`ReportsView.tsx`.** Sidebar with four tabs, a "Limit to cases" filter and "Copy link". Main area for the active tab.
  - **`OverviewTab`.** Active-plan cards (pass rate, verdict bar, new failures / fixed; click one to open its run), KPI tiles, an activity chart (automated vs. by people), and the drafts waiting longest.
  - **`RunTab`.** KPIs, verdict bar, commits/CI links, and a "Compare to" picker (previous run / nothing / any run of the plan). Clickable diff buckets with before → after verdicts. The failures table puts NEW first and shows flaky badges, failing-since, error, and who ran it. "Copy as Markdown" (`format=markdown`) and CSV.
  - **`TrendsTab`.** Plan trend as stacked bars plus a pass-rate line, with a per-run table (new failures / fixed). Breakdown: group by built-ins or any case/suite custom field from the case-search field catalog; "Results of the selected run" vs. "Plan coverage"; chart, table and CSV.
  - **`HealthTab`.** Run window and stale-days controls. Flaky / always failing / slowest / getting slower / stale tables, plus CSV.
  - **`CaseHistoryDrawer`.** Opens from any case in any tab. Stats, then a timeline: verdict, run, plan, version, 🤖/👤 tester, duration, commit + CI link, environment, error/notes, an expandable stack trace, and "Load older results". "Open in Spec" switches to Spec mode with the case selected. Escape closes it.
- **The case filter.** The existing `CaseFilterPanel` is reused as-is (it's controlled) for "Limit to cases". It feeds every report's `filter` param, debounced 300ms. The Overview ignores it, and says so.
- **Shareable links.** The view keeps the URL hash in sync (`#/reports/<tab>?project=&plan=&run=&case=&compare=`, `parseReportsHash` / `buildReportsHash`). Opening such a link starts the app in that view with that scope: `App.tsx` seeds `appView` / `selectedProjectId` / `selectedPlanId` / `selectedRunId` from a module-level `INITIAL_REPORTS_LINK`, and the loaders already keep a valid previous selection. Leaving the view clears the hash.
- **Hotkeys.** `useHotkeyEngine` gained a `disabled` option, set while Reports is open. Otherwise a stray `p` / `f` could record a verdict on a case that isn't even on screen.
- **Charts.** Recharts, dark tooltips (light label text), and the subtle bar-hover fill Elliot asked for earlier.

**Verification:**
- `tsc --noEmit` is clean on `apps/web`; web tests 56/56.
- Checked live against the running dev server (old API, so data calls 404 as expected): a `#/reports/overview` link opens the view after login; tabs switch and the hash follows; "← Back to workspace" returns to Spec mode and clears the hash; no render errors.
- The data-filled views need the API server restarted on the phase 1 code.

## Reports overhaul, phase 3: MCP endpoint built into the API server (2026-10-06)

The third phase of the reports plan (see phases 1 and 2 above): agents can read every report, and look up cases, over MCP, with nothing to install.

- **Transport.** New `apps/server/src/mcp/mcpServer.ts` mounts `POST /mcp`: Streamable HTTP, stateless (a fresh SDK `Server` + `StreamableHTTPServerTransport` per request, `enableJsonResponse`), via `reply.hijack()`. `GET` / `DELETE /mcp` return 405.
  - New dependency: `@modelcontextprotocol/sdk` (`apps/server`). It pulls in its own Express/Hono/zod.
  - The low-level `Server` is used deliberately rather than `McpServer`, so tool input schemas are plain JSON Schema taken straight from `REPORT_CATALOG`; nullable params become `type: [t, 'null']`.
  - The server sends `instructions` explaining the domain and the typical tool flow.
- **Auth.** The same `authenticateRequest` as REST (JWT or `tf_ci_` token; 401 otherwise). Each tool call then checks `SPEC_VIEW` on the project it's asked about:
  - A token must match its bound project.
  - A user goes through `RoleRepository.evaluatePermissions(user, projectId)` (project overrides apply; `SYSTEM_ADMIN` passes).
  - Failures come back as MCP tool errors (`isError`), not HTTP errors.
- **Tools** (all `readOnlyHint`):
  - `list_projects`: only projects the caller can read.
  - `list_plans_and_runs`: archived plans hidden unless asked for.
  - `search_cases`: `CaseFilterService`.
  - `get_case`: latest version, steps, custom fields.
  - `list_report_fields`: the field catalog plus an operator guide.
  - One `report_<id>` per catalog entry, run through the shared `ReportService`. List limits default to 25 for agents; `report_run_summary` also takes `format: "markdown"`.
  - Results are compact JSON text only. No duplicate `structuredContent`, to keep agent context small.
- **ReportService helpers.** `describeCases` and `findCase` (id or external id) were added for the case tools.
- **Docs.**
  - `docs/reports_api_and_mcp.md` gained an MCP section (connect command, tools, example question).
  - `docs/rfc_04_rbac_security_matrix.md` gained threat vector #7, "Aggregate Data Exposure via Reports & MCP". It records what's implemented (per-project `SPEC_VIEW`, central token binding, read-only tools) and the gaps (no rate limiting, report reads not audit-logged). This closes the "worth a 7th entry" note in the 2026-09-21 reporting entry.

**Tests.** New `apps/server/tests/mcp.test.ts` (5 tests):
- 401 without auth; 405 on GET.
- `initialize` returns the server info and instructions.
- `tools/list` has all 11 tools, schemas from the catalog, and every tool read-only.
- A token sees only its own project; `report_run_summary` matches the REST numbers, with Markdown; another project or bad params give tool errors.
- `search_cases` / `get_case` / `list_report_fields` work.
- A user whose role lacks `SPEC_VIEW` sees no projects and gets a tool error.

**Verification.** Also verified over a real HTTP socket with the SDK's own `Client` against a throwaway server instance filled by `report-demo.ts`: 11 tools, instructions, project listing, Markdown run summary.

## Changed: Reports explanations moved into hover bubbles (2026-10-06)

Per direct request, the explanatory text in the Reports view (tab descriptions, section subtitles like "Draft versions not yet approved...", KPI hints like "passed ÷ executed") no longer sits on screen. It appears in a small speech bubble after hovering a title for ~400ms.

- **`InfoTip`.** New component in `apps/web/src/components/reports/shared.tsx`: a bright panel with dark text and a tail pointing at its anchor, placed `bottom` or `right`.
  - It's positioned `fixed` from the anchor's bounding box, so the sidebar and scroll containers can't clip it.
  - Anchors get a faint dotted underline and a `help` cursor, so you can tell they have one.
- **`Section` and `Kpi`** gained an `info` prop. `subtitle` / `hint` are kept for data-bearing text, e.g. "Plan X · open" or "4 automated · 2 by people".
- **Sidebar.** The "Same numbers via the API" footer and the "overview always covers the whole project" note moved into bubbles on the "Reports" and "Limit to cases" labels.

## Fixed: "new failures" / "still failing" toggles in the Run report showed nothing (2026-10-06)

`RunTab.tsx` deliberately skipped those two buckets when expanded (their cases are also in the Failures table below), so clicking "1 still failing ▸" looked broken. Every diff bucket now expands. Failing cases also show their error message and flaky badge. The headings now read "Run: run4" / "Plan: plan2 · open" and "Changes since: run3", per direct request.

## Changed: search also matches suite names (2026-10-06)

Per direct request, the free-text search (`q`) now matches a case's external id, title, **or the name of its suite or any suite above it**. Searching "Login" finds every case anywhere under a Login suite.
- **Empty suites match too.** When every filter is a suite filter (or there are none), a suite whose own or ancestors' name matches is listed in `suite_ids` even with no cases, so an empty "Login / Lockout" still shows in the tree.
- **Case filters still apply.** A case-property filter narrows the suite-name match as usual.
- **Where it lives.** `CaseFilterRecord` gained optional `search_text` (`matchesCase` matches `q` against it). `CaseFilterService.evaluate` fills it with the suite chain's names, so the UI, every report's `filter`, and MCP `search_cases` all get it.
- **Custom field values are deliberately not searched.** Elliot asked for them first, then retracted.
- **Wording.** The placeholder reads "Search ID, title or suite". The catalog and MCP descriptions were updated to match.

Tests: `caseFilter.test.ts` +1; `case_search.test.ts` +1 (parent-name match, sibling excluded, empty sub-suite listed, case filter still applies).

## Added: emailing reports to stakeholders -- scheduled digests and "Email this report" (2026-10-06)

Per direct request. Decided with Elliot:
- Scheduled (daily/weekly) and manual sends; not on run close.
- SMTP settings configured in the Admin Panel.
- Any recipient address; stakeholders don't need an account.
- An outbox that captures every email for dev testing.

An email is one or more **sections**, each a catalog report plus params, produced by the same `ReportService` as the UI/REST/MCP.

- **Data** (`001_initial_schema.ts`, in place):
  - New `report_schedules` table: sections / recipients as JSON; DAILY/WEEKLY + weekday + `HH:MM` + IANA time zone; `only_when_new_run`; `enabled`; `next_run_at`; last status/error/sent-run ids. `project_id` cascades on project delete.
  - New `email_outbox` table: every email sent, captured or failed. `project_id` / `schedule_id` are set to null on delete, so the log survives.
  - SMTP settings live in the previously-unused `system_settings` table, under keys `email.smtp_*`, `email.from`, `app.public_url`. The password is stored as entered (no encryption-key infrastructure yet) and the API never returns it, only `has_password`.
  - Repositories: `SystemSettingsRepository`, `ReportScheduleRepository` (incl. `findDue` and a compare-and-set `claim`), `EmailOutboxRepository` (`packages/db/src/repositories/report_email.repository.ts`).
- **Core** (`packages/core/src/reporting/`):
  - `email.ts`: `renderReportEmail(sections, {projectName, title?, message?, sentBy?})` produces `{subject, html, text}`. Light, inline-styled, table-based HTML (no scripts or images); verdict bars as coloured cells.
    - Renderers for overview / run_summary / test_health / plan_trend / breakdown (`EMAILABLE_REPORTS`). Long lists are capped with "…and N more — see all in Testify".
    - Every user/CI string goes through `escapeHtml`.
  - `schedule.ts`: `nextRunAt` (wall-clock time in the schedule's zone via `Intl` offsets, so it's DST-correct) and `validateScheduleTiming`.
  - `emailAddress.ts`: `parseRecipients` (split, lower-case, dedupe, invalid list, 50 cap).
- **New permission `REPORT_EMAIL`** (registry 18 → 19 keys), held by Admin and Test Lead by default. It's separate from `SPEC_VIEW` because it sends project data outside Testify.
- **Server:**
  - `services/mailer.ts`: `loadEmailSettings`, plus `sendEmail`. With no SMTP host it only captures (`CAPTURED`); with one it sends via **nodemailer** (new dependency, `SENT` or `FAILED` plus the error). Every attempt goes to the outbox. `setTransportFactoryForTests`.
  - `services/reportEmailService.ts`:
    - `ReportEmailService.build` validates each section against the catalog. Links come from `app.public_url` plus the Reports hash format.
    - `resolveScheduleSections`: `latest_run` resolves to the plan's newest run at send time; overview = last 7 days; health / trend = last 10 runs.
    - `sendSchedule`: re-checks the creator is active and still has REPORT_EMAIL + SPEC_VIEW (or SYSTEM_ADMIN) on the project, otherwise FAILED; honors `only_when_new_run` (SKIPPED); writes a `REPORT_EMAILED` audit row.
    - `runDueSchedules(db, now)` claims each due schedule (`UPDATE … WHERE next_run_at = <old>`), so concurrent instances never double-send. `server.ts` runs it every 60s outside tests.
  - `routes/reportEmail.ts` (REPORT_EMAIL, nested under `:projectId`):
    - `POST .../report-emails` (`preview: true` returns `{subject, html}` without sending).
    - Schedule CRUD and `.../send-now`.
    - 400s name the field.
  - `routes/emailAdmin.ts` (SYSTEM_ADMIN): `GET` / `PUT` `/api/v1/admin/email-settings` (password: left out = keep, `""` = clear), `.../test`, `/api/v1/admin/email-outbox[/:id]`.
  - New audit actions were added to `admin.ts`'s `securityActions` allowlist in the same change: `REPORT_EMAILED`, `REPORT_SCHEDULE_CREATED` / `UPDATED` / `DELETED`, `EMAIL_SETTINGS_UPDATED`.
- **Web:**
  - Reports sidebar "✉ Email this report" opens `EmailReportDialog.tsx` (recipients, note, Preview, Send). It sends the current tab's report(s) with the exact params on screen; each tab reports them via `useEmailContext`, e.g. Trends sends plan_trend + breakdown with the chosen group-by.
  - New "Scheduled Emails" Reports tab, `SchedulesTab.tsx`: list with next/last status, Send now / Pause / Edit / Delete, and an editor (sections, plan, weekly/daily, time, time zone with an `Intl` list, recipients, note, "only when there's a new run").
  - New Admin Panel "✉ Email" tab, `EmailSettingsPanel.tsx` (SYSTEM_ADMIN only): SMTP form, app address (pre-filled with the browser's origin), "Send test email", and the outbox with previews.
  - Previews use `EmailPreviewModal`: a sandboxed iframe whose links open in a new tab.
  - App passes `canEmail` (REPORT_EMAIL or SYSTEM_ADMIN) and the plan list to `ReportsView`.
- **Bug found while verifying.** SchedulesTab's request helper sent `Content-Type: application/json` on body-less POST/DELETE, which Fastify 400s ("Body cannot be empty..."). This is the same class as the 2026-09-16 plan-toggle bug; the helper now only sets it with a body.
- **Not built** (documented in docs and the RFC 04 threat model):
  - Sending on run close.
  - Unsubscribe links.
  - Encrypting the SMTP password.
  - Rate limiting beyond the 50-recipient cap.
  - MCP stays read-only.

**Tests:**
- `packages/core/tests/reportEmail.test.ts` (10): DST in New York and London, weekly/daily, escaping of `<script>`/`<img onerror>`, subjects, recipients.
- `apps/server/tests/report_email.test.ts` (7):
  - The password is never returned.
  - Captured, sent and failed via test transports.
  - Preview writes nothing; a send writes the outbox and an audit row.
  - Validation, Tester/Viewer 403, cross-project token 403.
  - Due schedules are sent once and advanced; a stale claim loses.
  - `only_when_new_run` skips; a disabled creator gives FAILED.
- Permission-count tests bumped to 19.

**Verification.** Verified live in the browser: a rendered run-summary email, creating a schedule and Send now (captured), and the Admin Panel Email tab and outbox.

## Fixed: the scheduled-email time zone field only offered one zone (2026-10-07)

`SchedulesTab.tsx` used an `<input list>` + `<datalist>`. A datalist only suggests entries matching what's already typed, and the field was pre-filled with the browser's zone, so the list showed only that one. It's now a `<select>`:
- Your own zone first, then UTC.
- Every zone from `Intl.supportedValuesOf('timeZone')` grouped by region in `<optgroup>`s, with a short fallback list for older browsers.
- A saved zone this browser doesn't list still shows.

## Changed: the email outbox log became a single "Last email" (2026-10-07)

Per direct request (no outbox log):
- **Storage.** The `email_outbox` table is now `last_email` (`001_initial_schema.ts`, in place): one row, replaced by every send. `LastEmailRepository.record` inserts, then deletes every other row; `find()` reads it back.
- **API.** `GET /api/v1/admin/email-outbox[/:id]` became `GET /api/v1/admin/email-last` (`{ email | null }`, with HTML for preview). Send responses return `email` instead of `outbox`.
- **Admin Panel.** The Email tab shows a "Last email" section instead of the table: When / Subject / To / Status, plus Preview and Refresh.
- **Containing long errors** (as asked):
  - The section is a `max-content | minmax(0, 1fr)` grid, and values use `overflowWrap: anywhere`.
  - A failure message sits in its own box (`pre-wrap`, max 160px tall, scrolls).
  - The same wrapping applies to errors in the "Email this report" dialog and the schedules list.
- **Verified live** with a failed send whose 265-character error contained an unbroken 240-character host name: it wrapped within the section, and no horizontal overflow appeared in the modal or page.
- **Wording.** "Captured in the outbox" now reads "Captured, not sent -- no mail server is set up yet (Admin Panel → Email)".

Every send is still recorded in the Security Audit Log (`REPORT_EMAILED`).

## Added: removing an executed test case from a plan retires it -- old runs keep its results (2026-10-07)

Per direct request. Before this, a case with results couldn't be removed from a plan: `executions.test_plan_case_id` references the `test_plan_cases` link with `ON DELETE RESTRICT`, so you got a hard 422 `CASE_HAS_EXECUTIONS`. Now removal **retires** the link instead of deleting it.

Decided with Elliot:
- Old runs keep the case only where it has a result.
- It's read-only from then on.
- Anyone with `PLAN_MANAGE` can do it, after a confirmation.

**Data** (`001_initial_schema.ts`, in place):
- `test_plan_cases` gained `removed_at` / `removed_by`.
- The unique `(test_plan_id, test_case_id)` constraint became a partial unique index, `uq_plan_case_active ... WHERE removed_at IS NULL`. Re-adding a removed case creates a fresh link, a new version of its membership, while the retired link keeps its results.

**The one rule for what a run contains** lives in `ExecutionRepository.getFinalResultsForRuns`:
- Every active link, plus a retired link only in runs where it has a result.
- One row per case per run: if a case was removed and re-added, the link with a result in that run wins, otherwise the active one.
- Rows carry `removed_from_plan`.

The run summary, trend, diff, overview, breakdown-with-run, case-search `verdict` filter (now set for every case the run contains) and the Execute-mode queue all follow it.

**Repositories:**
- `TestPlanRepository.getPinnedCases` / `getPinnedCase` / `updateCaseVersionPin` / `repinCaseInActivePlans` only touch **active** links. Every "is it in the plan" check means current membership; a retired link keeps the version its results were recorded against.
- `removeCases(planId, caseIds, actorId, {force})`:
  - Cases with no results are deleted.
  - Without `force`, cases with results block, and their counts come back (`cases_with_results`, `result_count`, `run_count`).
  - With `force`, they're retired.
- `removeCasesBulk` only hard-deletes active links.
- `BuildRepository.closeIfComplete` counts active links only, so a retired case never holds a run open.

**Server:**
- **Single-case remove:** `DELETE /api/v1/test-plans/:planId/cases/:caseId[?force=true]` returns 409 `CASE_HAS_RESULTS` (`sendCaseHasResultsError`, e.g. "SHOP-12 has 14 results in 3 runs. Remove it from this plan anyway? Those results stay…") until forced. It then retires the link and writes a `PLAN_CASE_RETIRED` audit row, which is on the admin allowlist.
- **Suite cascade remove:** works the same way with `force: true` in the body, and returns `retired`. The old `HAS_EXECUTIONS` skip reason is gone.
- **Execution queue:** `GET /api/v1/test-plans/:planId/cases?build_id=` uses the run rule. It no longer issues a query per case for the latest result, and it adds `removed_from_plan`.
- **Recording is refused for retired links:**
  - `POST /api/v1/executions` returns 422 `CASE_REMOVED_FROM_PLAN`. It now also checks that the plan case belongs to the run's plan at all, which it never verified before.
  - The batch API resolves against active links only and returns a per-item 422 for a case retired from the plan, instead of auto-linking it back.
- The legacy `/api/v1/workspace` query filters retired links.

**Web:**
- Spec-mode case and suite toggles show an amber "⚠️ Confirm Removal" banner with the server's message and "Remove anyway", which retries with force. The banner clears if the plan changes.
- Execute mode: `TestCaseQueueGrid` shows a "REMOVED" tag. A per-case `verdictBlockReason` disables the verdict buttons, Notes and hotkeys, and Pane 3 shows "Removed from plan · read-only".

**Tests:**
- `execution_reporting.repository.test.ts` (+2): block / force / re-add, run membership, auto-close.
- `spec_and_plan_curation.test.ts`: the old 422 test was replaced by a full-lifecycle test (409, retire, audit, old vs. new run, manual and batch refusals, run summary, re-add) plus a cascade test.

**Results:**
- `npm test`: 620/624. All 4 failures are in `.claude/worktrees/vigilant-haslett-05b0d0/`, whose route code now also breaks on the removed `removeCase` method because it resolves `@testify/db` to this repo.
- Verified live: confirm banner → remove → DEMO-2 is "+ Add" in Spec, and still listed with its result, tagged and read-only, in run 1.0.7.

## Changed: Reports say "run", not "build"; no bubble on "Changes since" (2026-10-07)

Per direct request:
- **Run names.** Reports now show run names with the same rule as the header's Run picker: a name starting with "Build" displays as "Run …". The helper is `runLabel` in `reports/shared.tsx`, used in the Run tab title, "Changes since", failing-since, the Overview cards, the trend chart and table, test health and case history.
- **Demo data.** `report-demo.ts` now names its runs "Run 1.0.x".
- **Bubble removed.** The info bubble on the "Changes since" heading is gone.

Also answered (no code change): "Not run this time" only lists cases that **had a result in the compared run** and have none in this one. A brand-new case (untested in both runs) and a case skipped now but untested before both count as "unchanged", so they appear in no bucket.

## Changed: a re-added case can be tested again in older runs; clearer suite-removal toast (2026-10-07)

Per direct request, after testing the retire feature (entry above). A case removed from a plan and then added back used to stay "REMOVED" and read-only in older runs, because their results belonged to the retired link.

`ExecutionRepository.getFinalResultsForRuns` now builds one row per case per run:
- The row shows the case's **latest result in that run from any of its links**.
- It carries the case's **active** link whenever the case is in the plan, so new results are recorded against current membership, even in an old run.
- Only a case that's currently out of the plan is `removed_from_plan` (read-only).
- `attempts` / `had_pass` / `had_fail` combine across the case's links in that run.

`BuildRepository.closeIfComplete` likewise counts a case as covered if any of its links has a result in the run.

The suite-removal toast now reads e.g. "4 removed from the plan (3 keep their results in earlier runs)", or "(all keep their results…)", instead of "4 removed, results kept in earlier runs for 3".

**Tests:**
- The db test now asserts that the old run's row carries the fresh link with the earlier result, and that recording on it becomes the latest result (`attempts` 2, pass+fail).
- The server lifecycle test re-records in the old run after re-adding and checks case history shows both links' results.

**Verification.** Verified live: remove → re-add DEMO2-2. Run 1.0.7 showed it Passed with no REMOVED tag and active buttons; Skip recorded and replaced it as the latest result.

## Fixed: the schema can be applied more than once -- real migration tracking (2026-10-07)

Audit item 1 (`docs/audit_2026-10-07.md`). `createServer` used to call `migration001.up(db)` on every start. That is plain `createTable` with no record of what had run, so against any persistent database the second start crashed ("relation "projects" already exists", reproduced). Schema changes also had no way to reach an existing database, since every change was edited into 001.

- **New `packages/db/src/migrations/index.ts`** wraps Kysely's built-in `Migrator`:
  - `MIGRATIONS` is the ordered registry (today just `001_initial_schema`).
  - `migrateToLatest(db)` runs only migrations not yet recorded in `kysely_migration`, and returns the names it applied.
  - Concurrent starts are serialised by the Postgres advisory lock Kysely takes.
  - It throws a clear error naming any migration that failed.
  - It's exported from `@testify/db`; `server.ts` now calls it instead of `migration001.up`.
- **Adoption of older databases.** A database built by the old startup (all tables, no `kysely_migration`) has 001 recorded as applied, if it matches the current schema (spot-checks `last_email`, `report_schedules`, `test_plan_cases.removed_at`). Otherwise startup stops with "created by an older Testify build ... recreate it".
- **`createServer(connectionString?, { db? })`** can reuse an existing database, so tests can do a real restart. Every startup seed was already idempotent; the restart test now proves it.
- **New convention, replacing the old "edit 001 in place" precedent used by many entries above:** never edit a migration that has shipped. Add `packages/db/src/migrations/00N_<name>.ts` (with `up` and `down`) and register it in `MIGRATIONS`. 001 is frozen as of this entry.

**Tests:**
- `packages/db/tests/migrations.test.ts` (4): fresh build, then two no-op re-runs; adopting a pre-tracking database with its data kept; refusing an incomplete old one; registry order with up/down present.
- `apps/server/tests/server_restart.test.ts` (1): start, create a project, start a second server on the same database. No duplicated users or roles, the project survives, and login still works.

`npm test`: 625/629. The 4 failures are all in the stale `.claude/worktrees/vigilant-haslett-05b0d0/`.

## Fixed: a missing DATABASE_URL no longer silently uses a throwaway database (2026-10-07)

Audit item 2 (`docs/audit_2026-10-07.md`). With `DATABASE_URL` unset the server used to fall back to an in-memory PGlite database without a word, so a deployment that forgot to set it looked healthy and lost all its data on the first restart.

- New `apps/server/src/config.ts` (`resolveDatabaseConfig`, `ConfigError`): `postgres://`/`postgresql://` URLs connect to Postgres; the literal `memory` selects the in-memory database, and is refused when `NODE_ENV=production`; unset, blank or any other value (e.g. a typo) is a `ConfigError` naming what to set. The startup code at the bottom of `server.ts` prints `[testify] <message>` and exits with code 1, before opening any database; with `memory` it prints a warning that data is lost when the server stops.
- `npm run dev --workspace=apps/server` now runs `src/dev.ts`, which sets `DATABASE_URL=memory` only if it's unset and then loads `server.ts`. This keeps local dev zero-setup without an env-var prefix in the npm script, which wouldn't work on Windows. `npm start` (still `tsx src/server.ts`) requires `DATABASE_URL`. `.claude/launch.json` uses `npm run dev`, so it needed no change.
- `createServer(connectionString?)` and `createDbClient()` are unchanged: with no connection string they still use in-memory PGlite. That's the programmatic API the tests use; the strictness lives only in the startup path that reads the environment.

New tests: `apps/server/tests/database_config.test.ts` (5 -- unset/blank refused, Postgres URLs accepted and trimmed, `memory` allowed except in production, non-Postgres values rejected, and a real `tsx src/server.ts` child process with no `DATABASE_URL` exits 1 with the message). Verified: the dev server starts through `src/dev.ts` with the in-memory warning in its log.

## Fixed: no more well-known admin password; the first admin must change a generated one (2026-10-07)

Audit item 3 (`docs/audit_2026-10-07.md`), and item 25 along with it. Every database got an `admin` / `password` user, the login page printed those credentials twice (under the form and in the "Forgot password" dialog), and nothing made anyone change them. Login also called `seedInitialAdmin()` on every attempt.

- **Choosing the first admin's password** (`resolveInitialAdminPassword`, `apps/server/src/config.ts`), used only when the database has no users at all:
  - `ADMIN_PASSWORD` set: that password. It must meet the password policy, otherwise startup stops with a `ConfigError`. Not forced to change, since the operator chose it.
  - In-memory database (`npm run dev`, tests): still `admin` / `password` -- that data is thrown away, and every test logs in with it.
  - Otherwise (a real `DATABASE_URL`): a random 24-character password, printed once in a banner in the server log, and flagged so it must be changed at first sign-in.
- **`UserRepository.seedInitialAdmin({ password, mustChangePassword? })`** has no built-in default any more. New `hasAnyUser()` and `isCurrentPassword()`. Setting a new password through `updateCredentials` clears the flag.
- **Migration `002_password_change_required`** adds `users.must_change_password` (boolean, default false) -- the first migration added under the new tracking rule. The `packages/db` tests now build their schema with `migrateToLatest` instead of running 001 directly, so they get every migration.
- **Enforced on the server**, not just the UI: `authenticateRequest` (`middleware/auth.ts`) answers `403 PASSWORD_CHANGE_REQUIRED` for a user with the flag on every route except `GET /api/v1/auth/me` and `PUT /api/v1/auth/credentials` (this covers MCP and `requirePermission` too; API tokens are unaffected). On that PUT such a user must send a new password (`400 PASSWORD_CHANGE_REQUIRED` otherwise) that differs from the current one (`400 PASSWORD_UNCHANGED`). Login, `/auth/me` and the credentials response include `must_change_password`; the `CREDENTIALS_CHANGED` audit diff records `password_changed`.
- **Login no longer seeds an admin** (audit item 25).
- **Web**: `LoginPage.tsx` lost both credential hints; the form is pre-filled with `admin` / `password` only in the Vite dev build (`import.meta.env.DEV`; new `src/vite-env.d.ts`), never in a production build. New `ForcedPasswordChange.tsx` replaces the whole app while `currentUser.must_change_password` is set (new password + confirm, Sign out), and `App.tsx` doesn't load projects until it's done.

New tests: `apps/server/tests/initial_admin.test.ts` (6 -- the three password sources incl. a weak `ADMIN_PASSWORD`; a flagged user is blocked from `/projects` and MCP but can reach `/auth/me`, can't skip, reuse or weaken the password, then works with the new one and the old one stops working; login doesn't recreate an admin; and a "real database" start prints a generated password that logs in flagged, seeds no dev fixtures, and prints nothing on restart). `packages/db/tests/user_and_rbac.test.ts` +1, `migrations.test.ts` updated for 002. All of this repo's tests pass (`npx vitest run --exclude '.claude/**'`; an earlier draft of this note said 589, which wrongly counted the old worktree's passing tests too); the old `.claude/worktrees/vigilant-haslett-05b0d0` copy now fails 52 (its server calls `seedInitialAdmin()` the old way) -- audit item 35.

## Removed: the unauthenticated `GET /api/v1/executions/verify` route (2026-10-07)

Audit item 4 (`docs/audit_2026-10-07.md`). The route needed no login and returned every execution, step result and audit log row in the database. Nothing in the app used it since the "DB verification stats" footer was removed (2026-10-01); only `apps/server/tests/core_loop_e2e.test.ts` called it. Deleted from `server.ts` rather than put behind a permission -- audit logs are already available to admins through `GET /api/v1/admin/audit-logs`. The test now reads those tables directly (`readExecutionTables`), and a new case asserts the route returns 404. This also covers the `executions/verify` half of audit item 34; the other legacy route, `GET /api/v1/workspace`, is still there.

## Fixed: USER_MANAGE could be used to make yourself (or anyone) an admin (2026-10-07)

Audit item 5 (`docs/audit_2026-10-07.md`). Every admin route only checked `USER_MANAGE`, so anyone holding it could create a role containing `SYSTEM_ADMIN`, give themselves the Admin role, add a `SYSTEM_ADMIN` override, or demote/disable the real admins -- including the last one.

New `apps/server/src/services/adminGuard.ts` (`AdminGuard`, `AdminGuardError`) applies three rules to every change of who-can-do-what in `routes/admin.ts`:

1. **Ceiling** (`403 PERMISSION_CEILING`, lists the permissions): a change can't give anyone a permission the person making it doesn't hold at that scope (global, or the project involved) -- their own account included. Checked up front for the keys in a new/edited role, a role given to a new user, and granted overrides (`assertCanGrant`), and also by comparing every affected user's effective permissions before and after the change, so it holds however a permission arrives (e.g. clearing a deny override, or editing a role that others hold).
2. **Rank**: you can't change a user who has permissions you don't (`403 TARGET_OUTRANKS_ACTOR`) -- status, roles or overrides -- nor edit or delete a role that grants more than you have (`403 ROLE_OUTRANKS_ACTOR`). Your own account is exempt, so lowering your own access still works.
3. **Last admin** (`409 LAST_ADMIN`): no change may leave zero active users holding `SYSTEM_ADMIN` -- disabling or demoting yourself, a deny override, or removing `SYSTEM_ADMIN` from the Admin role.

`AdminGuard.run` does the before/after comparison and the last-admin check inside one transaction and rolls the change back on any violation. That needed `RoleRepository`/`UserRepository` to work on a transaction they're given: both gained the `runInTransaction` helper `CustomFieldRepository` already had (it runs directly on the caller's transaction instead of nesting). New `RoleRepository.getRoleHolders(roleName)` and `hasActiveSystemAdmin()`. A `SYSTEM_ADMIN` holder's ceiling is the whole registry, so admins can still grant anything. Unknown permission keys still get the existing 400 (the ceiling check skips them).

`AdminPanelModal.tsx`'s Activate/Disable toggle used to swallow every error; it now shows the server's message (e.g. the last-admin refusal) in the panel's error banner. The other save handlers already did.

New tests: `apps/server/tests/admin_privilege_guard.test.ts` (4 -- a user manager can't escalate through a SYSTEM_ADMIN role, the Admin role globally or per project, a SYSTEM_ADMIN override globally or per project, creating an admin account, adding keys to their own role, or clearing an admin's deny override on themselves; can't disable, demote or override an admin, or edit/delete the Admin role, but can manage users at their own level; the last admin can't be disabled, demoted, denied SYSTEM_ADMIN or have it removed from the Admin role, and every attempt is rolled back; with a second admin the first can step down; an admin can still grant SYSTEM_ADMIN). 486/486 tests in this repo pass.

## Fixed: project scoping could be bypassed on routes not nested under a project (2026-10-07)

Audit item 6 (`docs/audit_2026-10-07.md`). The API-token project check and per-project permission evaluation both read the project only from `:projectId` / `?project_id`. Routes without one -- `POST /api/v1/executions`, `GET`/`POST`/`DELETE /api/v1/test-plans/:planId/cases[/:caseId]`, the suite cascade, `GET /api/v1/test-cases/:caseId/latest-version`, and the case/suite custom-field-value routes -- therefore let a token for project B read and change project A, and evaluated users' permissions globally, ignoring per-project roles and overrides.

- New `resolveRequestProject(request, db)` (`middleware/auth.ts`), called once by `authenticateRequest` for every request. An explicit project (`:projectId`, `?project_id`, or an import's `target_project_id` in the query or JSON body, or `project_id` in a JSON body) wins; nested routes already check their other ids belong to it. Otherwise the project comes from the ids the route names: `:planId`, `:buildId`, `:caseId`, `:suiteId`, and `build_id`/`plan_id` in the query or JSON body. Ids that belong to different projects get `400 PROJECTS_DIFFER`; unknown ids are ignored (the route then 404s); a request naming no project (e.g. `GET /api/v1/projects`) behaves as before.
- That project now drives both the token binding (`403 TOKEN_PROJECT_MISMATCH`) and `evaluatePermissions(user, projectId)`, so `requirePermission` honours per-project roles/overrides on these routes too.
- Imports: a multipart upload's project field isn't read until the handler runs, so `ingestion.ts`'s dry-run/execute now check `IMPORT_DATA` after resolving the target project, via the new `permissionsInProject(user, projectId, db)` (an API token's capabilities as-is; a user re-evaluated in that project).

New tests: `apps/server/tests/project_scoping.test.ts` (3 -- a project-B token gets 403 on all eight project-A routes and changes nothing, while still working on its own project; a Tester gains plan curation through a per-project Test Lead role and loses result recording through a per-project deny override; a cascade naming a plan and a suite from different projects gets 400). All three fail on the previous middleware. 489/489 tests in this repo pass.

## Fixed: Admin Panel access for non-admin managers; Matrix tab saves as you go; louder "Not permitted" when recording a result (2026-10-07)

Reported: a user with a custom "User Manager" role (`USER_MANAGE`) couldn't manage users. Reproduced against the live dev database: the role existed, but the user had never actually been given it -- the audit log had no `ROLE_ASSIGNED` entry, only a save of that user's (empty) overrides. The Matrix tab had two save buttons in one panel ("Save Privilege Delegation" for the role dropdowns, "Save Overrides" for the grid below), so changing the role and clicking the lower button showed a green "saved" message and silently dropped the role change. A user who really holds `USER_MANAGE` did see and use the panel fine.

- **Matrix tab saves each change immediately** (`AdminPanelModal.tsx`): `saveRoleChange` sends only what changed (`{global_role}` or one `{project_id, role}`, where `""` removes the project role -- removing a project role was never actually sent before) and puts the dropdown back if the server refuses (e.g. an `AdminGuard` rule). Override toggles save the scope's full set on each click through a serialized queue (`overrideSaveQueue`), refetching on refusal. Both save buttons are gone; a line under the heading says changes save as you make them.
- **The panel is no longer `USER_MANAGE`-only**: Test Leads hold `API_TOKEN_MANAGE` by default but had no way to reach the API Tokens tab; same for `CUSTOM_FIELD_MANAGE`. `App.tsx`'s new `hasAdminPanelAccess` shows the button for any of `USER_MANAGE`/`CUSTOM_FIELD_MANAGE`/`API_TOKEN_MANAGE`/`SYSTEM_ADMIN`. Inside, each tab is shown only with its permission (Roster/Matrix/Role Templates/Audit Log: `USER_MANAGE`; Custom Fields: `CUSTOM_FIELD_MANAGE`; API Tokens: `API_TOKEN_MANAGE`; Email: `SYSTEM_ADMIN`), the panel opens on the first tab you can use, and only those lists are fetched. `GET /api/v1/admin/permissions` (just the permission names, used by the token-capability and override grids) now needs only a login instead of `USER_MANAGE`.
- **"Not permitted" is a yellow banner** (`executionDenied` in `App.tsx`, same amber style as "No test plan set", with OK), shown when the server refuses a result (403, e.g. a per-project deny override) or the app blocks a verdict because you lack `EXECUTE_RUN` at all. Cleared on a successful record or a project switch.
- **Fixed: a refused result still showed as recorded.** `submitVerdict` updates the grid before the server answers; on a 403, other error, or network failure it now puts the case's previous verdict and notes back (`revertOptimisticUpdate`), so the counts and the P/F letter match what was saved.

Test: `admin_roles_and_overrides.test.ts` now asserts the permission list is readable by any signed-in user (and not anonymously). 489/489 tests pass. Verified live in a separate browser origin: a Test Lead sees only API Tokens with a populated capability grid; a custom-field-only user sees only Custom Fields; changing a role in the Matrix saves immediately; a Viewer pressing `p` and a Tester with a project-scoped deny both get the yellow banner, and the case stays untested.

## Fixed: read routes only checked login, not SPEC_VIEW; removed the login-free legacy workspace route (2026-10-08)

Audit item 7 (`docs/audit_2026-10-07.md`). These reads accepted any signed-in user, whatever their access to the project: a project's plans, a plan's runs, the spec tree, a case's latest version, a plan's cases (the Execute queue), and case/suite custom-field values. `GET /api/v1/projects` listed every project to everyone.

- **The seven reads now use `requirePermission('SPEC_VIEW')`.** Since every request resolves its project (`resolveRequestProject`, see the 2026-10-07 project-scoping entry), that check is per project: per-project roles and overrides apply, and an API token only reads its own project.
- **`GET /api/v1/projects` lists only projects the caller can read**, via the new `canViewProject(user, projectId, db)` (`middleware/auth.ts`: SPEC_VIEW there or SYSTEM_ADMIN; a token only its own project). The MCP server's private `canView` now delegates to it, so `list_projects` and the REST list agree.
- **Two ownership checks the explicit `:projectId` was hiding:** `GET /projects/:projectId/plans/:planId/builds` never checked the plan belonged to the project (so a caller allowed on A could list B's runs by putting B's plan under A's path), and `GET .../spec-tree?plan_id=` didn't either. Both now 404 for a plan from another project.
- **Removed `GET /api/v1/workspace`**: it needed no login at all and only served the test-only sample project; the app hasn't used it since the per-plan routes existed. `core_loop_e2e.test.ts` now reads the spec tree and the plan's cases instead. This closes the rest of audit item 34's "legacy routes".

New tests: `apps/server/tests/read_permissions.test.ts` (4 -- a role without SPEC_VIEW gets 403 on all seven reads and an empty project list while a Viewer reads them all; a per-project SPEC_VIEW deny hides just that project; a token lists only its own project; another project's plan 404s through this project's path). All four fail on the previous code. `spec_and_plan_curation.test.ts`'s plan-cascade test now expects the 404 for a deleted plan's runs and checks the rows directly (its comment had flagged exactly this ownership gap). 493/493. Full-suite runs on this machine sometimes time out a different heavy test each run under load (they pass alone); the heaviest new test and the migrations test got 30s timeouts.

## Fixed: weak sessions -- real server-side sessions, sign-out ends them, a password change needs the current one (2026-10-08)

Audit item 8 (`docs/audit_2026-10-07.md`). A login token was valid until it expired no matter what: sign-out only cleared the browser (the web app didn't even send the token), nothing could revoke one, a password change left every other sign-in working, and changing the password didn't ask for the current one -- so a stolen token was enough to take the account over.

- **Migration `003_sessions`**: a `sessions` table (`id`, `user_id` → users cascade, `created_at`, `expires_at`, `revoked_at`). New `SessionRepository` (`create`, which also clears that user's expired/revoked rows; `findActive`; `revoke`; `revokeAllForUser(userId, exceptSessionId?)`).
- **Login** (`routes/auth.ts`) creates a session and signs its id into the token as `sid`; token and session share `SESSION_LIFETIME_SECONDS` (1 hour). **`authenticateRequest`** requires a live session matching the token's `sub` and `sid` -- otherwise `401 "this session has ended"` -- and exposes it as `request.user.session_id`. Tokens issued before this change have no `sid`, so everyone signs in once more.
- **Sign-out** (`POST /api/v1/auth/logout`) revokes the caller's session; it always answers 200 (no token or an already-dead one is still "signed out"). `App.tsx`'s `handleLogout` now sends the token.
- **Password change** (`PUT /api/v1/auth/credentials`) needs `currentPassword`: `400 CURRENT_PASSWORD_REQUIRED` / `403 CURRENT_PASSWORD_INCORRECT` (checked before anything changes). On success every *other* session of the account ends (the one making the change stays); the `CREDENTIALS_CHANGED` audit diff records `other_sessions_ended`. Changing only the email/username needs neither and ends nothing. The profile modal (`AuthModal.tsx`) shows a "Current password" field once a new password is typed and says other sessions were signed out; `ForcedPasswordChange.tsx` asks for the current password too. `AuthModal`'s unreachable login form also lost its `admin`/`password` defaults.
- **Disabling a user** (`PUT /admin/users/:id/status`) ends all their sessions, inside the AdminGuard transaction, so re-enabling them doesn't bring old tokens back.
- **Test cleanup**: the `packages/db` tests tore their schema down with 001's `down`, which can't drop `users` now that `sessions` references it. New `migrateDownAll(db)` (`migrations/index.ts`, exported from `@testify/db`) rolls back every applied migration newest-first via Kysely's `migrateTo(NO_MIGRATIONS)`; the tests use it, so every migration's `down` is now exercised.

New tests: `apps/server/tests/sessions.test.ts` (4 -- sign-out ends only that session and is idempotent; a password change needs the right current password, refusals change nothing, success ends the other session but not the caller's, email-only changes end nothing; a correctly signed token with no `sid`, an unknown `sid`, or another user's `sid` is refused; disabling then re-enabling a user leaves their old token dead). The two existing password-change tests now send `currentPassword`. 497/497.

Not done here: there's still no "sign out everywhere" button or a list of your active sessions (the table makes both easy to add), and nothing limits how often the current password can be guessed through this route -- that's audit item 9 (login rate limiting).

## Fixed: no limit on password guessing -- account lockout and a per-address limit (2026-10-08)

Audit item 9 (`docs/audit_2026-10-07.md`). Nothing limited sign-in attempts, so a password could be guessed at full speed; the same was true of the "current password" check added to the password-change form the same day.

- **Per account** (migration `004_login_lockout`: `users.failed_login_count`, `users.locked_until`; `UserRepository.recordFailedLogin`/`resetLoginFailures`): 20 wrong passwords in a row (`ACCOUNT_LOCK_THRESHOLD`; first shipped as 5, raised to 20 the same day per Elliot) lock the account for 15 minutes (`ACCOUNT_LOCK_SECONDS`). While locked, sign-in is refused before the password is even checked -- `429 ACCOUNT_LOCKED` with `Retry-After` and "Try again in N minutes, or ask an administrator to unlock it". The count isn't cleared by the lock expiring, so each further wrong password re-locks; a successful sign-in resets it. Wrong current passwords on `PUT /auth/credentials` count the same way, and a locked account can't change its password either. Each lock writes an `ACCOUNT_LOCKED` audit row (actor `SYSTEM`, with the real `request.ip`).
- **Per client address** (`IpFailureLimiter`, in memory per server process): 50 failed sign-ins in 15 minutes (`IP_FAILURE_LIMIT`/`IP_WINDOW_SECONDS`; raised from 20 alongside the account threshold, and kept above it on purpose -- otherwise someone locking their own account from one address hits the address block first, which an admin's Unlock can't clear), across any usernames, block further sign-in attempts from that address -- `429 TOO_MANY_ATTEMPTS` -- until the oldest failure leaves the window. Attempts against a locked account count too. New `TRUST_PROXY=true` (Fastify `trustProxy`) so this sees the real client behind a reverse proxy rather than limiting everyone behind it together. With several server instances each keeps its own count; the account lock is in the database and shared.
- All of it lives in `apps/server/src/services/loginThrottle.ts` and the login/credentials routes in `routes/auth.ts`.
- **Admin Panel**: `GET /admin/users` returns `locked_until` while a lock is active; the roster shows "🔒 LOCKED" (until-time in the tooltip) and an **Unlock** button. Unlock is `PUT /admin/users/:id/status {status: 'ACTIVE'}`, which now always clears the failure count and lock, logging `ACCOUNT_UNLOCKED` instead of `USER_ACTIVATED` when there was a lock. `ACCOUNT_LOCKED`/`ACCOUNT_UNLOCKED` are on the Security Audit Log allowlist.
- **Login page**: shows the server's message for a 429 instead of the generic "email and/or password are not correct".

New tests: `apps/server/tests/login_throttle.test.ts` (5 -- the limiter's window arithmetic; 20 wrong passwords lock even the right one, the admin sees and clears the lock, both audit rows appear; a success resets the count and an expired lock lets the right password in and resets; wrong current passwords lock the account; 50 failed usernames block the address, even for a correct admin sign-in; the reset test uses a separate `remoteAddress` per phase so the address limit stays out of the way). 502/502.

Known trade-off: an account lock can be triggered deliberately by anyone who knows a username (that's inherent to lockouts); the per-address limit and the 15-minute expiry keep it bounded, and an admin can unlock at once.

## Fixed: server errors exposed internals (2026-10-08)

Audit item 10 (`docs/audit_2026-10-07.md`). Fastify's default 500 reply carried the error message -- for a database failure that's SQL, table and constraint names -- and six routes returned `err.message` in their own 500s (`admin.ts` create user / create role / update role, `customFields.ts` create / update, `auth.ts` credentials). A few catch-all 400s did the same (spec moves, import dry-run/execute, custom-field value saves, import value warnings).

- **The rule** (`errors.ts`): `isPublicError(err)` is true only for a plain `Error` -- what this code throws on purpose with a readable message ("PASSWORD_POLICY_VIOLATION: ...", "Cannot move a suite into itself", a parser's line error). Database driver errors, `TypeError`s and every other subclass are unexpected, and their messages stay in the server log. `publicErrorMessage(err, fallback, request?)` applies it and logs what it hides; `logServerError` writes `[testify] Unexpected error <method> <url> (request <id>): ...` (silent under `NODE_ENV=test`).
- **Global handler** (`server.ts`, `app.setErrorHandler`): an error with a 4xx `statusCode` (Fastify's own -- bad JSON, body too large, ...) keeps its status and message; anything else is logged and answered `500 {error: INTERNAL_ERROR_MESSAGE, code: 'INTERNAL_ERROR', request_id}`. The request id matches the log line, so a user's report can be traced.
- **Routes**: the six `err.message` 500s now `throw err` to the handler. The catch-alls keep a message only when `isPublicError`, otherwise rethrow (spec moves in `specEditing.ts`, both import routes, both custom-field value routes); import value warnings use `publicErrorMessage(..., 'Could not save this value')`. Scheduled report emails record a `ReportError`'s message ("run not found" etc.) or a public one, otherwise "Could not build the email (see the server log)" -- that text shows in the schedules list.
- Deliberately kept: SMTP errors stored in "Last email" (visible only to `SYSTEM_ADMIN`, and needed to fix mail settings), `ReportError`s in the reports and report-email routes, and MCP tool errors (only `ToolError`/`ReportError` are returned; anything else already propagated).

New tests: `apps/server/tests/error_handling.test.ts` (4 -- the public/hidden rule; a test-only route hitting a missing table and one throwing a TypeError both get the generic 500 with a request id and none of the details; a real route (`GET .../report-schedules`) after its table is dropped hides the table name and SQL; bad JSON and a password-policy error still explain themselves). The two leak tests fail without the handler. 506/506.

## Fixed: CORS allowed any origin (2026-10-08)

Audit item 11 (`docs/audit_2026-10-07.md`). `createServer` registered `@fastify/cors` with `origin: '*'`, so any web page could read API responses with a token it obtained. Nothing needed it: the web app calls `/api` on its own address (Vite's proxy in development), and API tokens, CI, MCP clients and curl aren't browsers.

- **Default: no cross-origin access** -- the CORS plugin is only registered when `CORS_ORIGINS` lists origins, so a request from another origin gets no `Access-Control-Allow-*` headers and the browser blocks it.
- **`CORS_ORIGINS`** (`resolveCorsOrigins`, `config.ts`): a comma-separated list of exact origins for a deployment that serves the web app from a different address than the API. Entries are trimmed, a trailing slash is dropped, duplicates removed. `*`, a value with a path, a non-http(s) scheme, or something that isn't a URL is a `ConfigError`, so the server won't start with it.
- In development the browser-facing CORS headers you may see on `localhost:3000/api/...` come from Vite's dev server, not Testify.

New tests: `apps/server/tests/cors.test.ts` (3 -- parsing and refusals; by default a foreign origin gets no allow header on a request or a preflight; with `CORS_ORIGINS` set, exactly that origin is allowed and others still aren't). 509/509.

## Fixed: API tokens outlived their issuer's access (2026-10-08)

Audit item 12 (`docs/audit_2026-10-07.md`). A token kept its mint-time capabilities forever (no expiry by default) and kept working after the admin who issued it was disabled or demoted. Decided with Elliot: rather than forcing every token to expire, a token lasts as long as its issuer could still issue it.

- **Bound to the issuer, checked on every use** (`apiTokenIssuerAccess`, `middleware/auth.ts`, called from `authenticateApiToken`): the issuer (`api_tokens.created_by`) must be active and still hold `API_TOKEN_MANAGE` (or `SYSTEM_ADMIN`) on the token's project -- per-project roles and overrides included -- otherwise `401 TOKEN_ISSUER_INACTIVE` (`sendTokenIssuerInactiveError`, reason disabled vs. lost access). The token's permissions are its capabilities **intersected with the issuer's current permissions** there, so narrowing the issuer narrows their tokens immediately. A demotion only suspends: give the permission back and the token works again.
- **Disabling the issuer revokes their tokens for good** (`ApiTokenRepository.revokeAllIssuedBy`, in the same AdminGuard transaction that ends their sessions; the `USER_DISABLED` audit diff records `api_tokens_revoked`), since disabling is usually offboarding and re-enabling shouldn't revive them.
- **No expiry stays the default**; the optional expiry date still works. That's acceptable now because a token can never exceed what an active, authorised person currently has, and it can be revoked in one click with its last-used time visible.
- **List/UI**: `GET .../api-tokens` adds `issued_by`, `issuer_active`, `inactive_reason`, `effective_capabilities`. The API Tokens tab shows "INACTIVE · issuer disabled / issuer lost access" and "EXPIRED" badges (dimmed like revoked), "Created … by <user>", strikes through capabilities the issuer no longer has, and explains under the expiry field what leaving it empty means.

New tests: `apps/server/tests/api_token_issuer.test.ts` (3 -- a demoted issuer's token gets 401 and is listed inactive, works again when the role is restored, and a per-project `API_TOKEN_MANAGE` deny also stops it; an issuer losing `EXECUTE_RUN` leaves the token able to read but not record, with `effective_capabilities` showing it; disabling the issuer revokes the token, which stays revoked after re-enabling, and the audit row counts it). 512/512.

## Changed: execute-only users can find their plan and run; BUILD_MANAGE renamed RUN_MANAGE (2026-10-08)

Two requests.

**1. A user with only `EXECUTE_RUN` could do nothing** -- since the read-permission fix earlier the same day, every read needed `SPEC_VIEW`, so they saw no projects, plans or runs. Now the reads that executing tests needs accept either:
- New `requireAnyPermission(keys)` and `EXECUTION_READ_PERMISSIONS = ['SPEC_VIEW', 'EXECUTE_RUN']` (`middleware/auth.ts`), used by a project's plans, a plan's runs, a plan's cases (the queue), a case's custom-field values (shown read-only in Execute mode), and case search plus its field catalog (the queue's search/filters). `canViewProject` takes an `anyOf` list; `GET /api/v1/projects` lists projects you can view **or** execute in (the MCP server still requires `SPEC_VIEW`).
- `GET .../spec-tree` (which also drives Execute mode's suite tree) accepts them too, but without `SPEC_VIEW` returns only the selected plan's cases and the folders containing them (empty with no `plan_id`), so the rest of the spec stays hidden.
- Still `SPEC_VIEW`-only: a case's full content (`latest-version`), suite custom-field values (Suite Details), and Reports. Changing plans, runs and projects still needs `PLAN_MANAGE`/`RUN_MANAGE`/`PROJECT_*`.
- **Web**: without `SPEC_VIEW` the app switches to Execute mode and the Spec toggle is disabled (tooltip "Your role can't view test specifications"). The ➕/✏️/🗑️ buttons beside Project, Plan and Run were shown to everyone (the server refused the change); they now show only with `PROJECT_CREATE` (add/edit) / `PROJECT_DELETE`, `PLAN_MANAGE`, and `RUN_MANAGE` respectively.

**2. `BUILD_MANAGE` is now `RUN_MANAGE`**, matching the app's "test run" wording, with the description "Create, edit, close and delete test runs in a test plan." Migration `005_rename_build_manage` renames the stored permission (role bundles and overrides reference its id, so they follow) and rewrites `BUILD_MANAGE` inside `api_tokens.capabilities`. Code, tests, `docs/rfc_04_rbac_security_matrix.md` and `docs/MASTER_ARCHITECTURE_BLUEPRINT.md` use the new key; `App.tsx`'s flag is `hasRunManagePermission`. Older entries in this file still say `BUILD_MANAGE`.

New tests: `apps/server/tests/execute_only_access.test.ts` (3 -- an `EXECUTE_RUN`-only user sees the project, plans, runs and queue and records a result; their spec tree holds only the plan's 9 cases (one was taken out of the plan) and nothing without a plan, while an admin sees all 10; they get 403 on case content, suite fields, reports, and every plan/run/project change). `migrations.test.ts` +1 (005 renames the key and a token's capability in a database built up to 004). `read_permissions.test.ts` and `case_search.test.ts` now use an export-only role as their "no access" example. 516/516. Verified live as an `EXECUTE_RUN`-only user: the app opens in Execute mode with project/plan/run selected and the queue loaded, no add/edit/delete buttons.

## Fixed: CSV exports didn't neutralise spreadsheet formulas (2026-10-08)

Audit item 13 (`docs/audit_2026-10-07.md`). A CSV cell starting with `=`, `+`, `-` or `@` runs as a formula when the file is opened in Excel, LibreOffice or Google Sheets, so a case titled `=HYPERLINK("http://evil.example","Click")` (or a CI failure message) became live in whoever opened the export.

- New `packages/core/src/export/spreadsheetFormula.ts` (exported from `@testify/core`): `neutralizeSpreadsheetFormula` prefixes an apostrophe to text starting with `=`, `+`, `-`, `@`, tab or carriage return -- spreadsheets then show it as text -- but leaves plain numbers (`-5`, `+3.2`, `1e5`) alone. `restoreNeutralizedFormula` undoes exactly that.
- Used by both CSV writers: `CsvExportSerializer` (definitions and execution-results exports) and `reporting/csv.ts`'s `toCsv` (every report CSV; numeric cells are written as-is).
- The native CSV importer (`CsvParser`) restores each cell, so a definitions export still re-imports exactly (the existing export-then-import test in `exports.test.ts` still passes). The TestRail CSV parser is untouched -- those files come from TestRail.
- Edge case, accepted: a value that genuinely starts with an apostrophe followed by a formula character (e.g. `'=x`) loses that apostrophe on import from a CSV.

New tests: `packages/core/tests/spreadsheetFormula.test.ts` (4 -- which values get prefixed and which don't; restore is the exact inverse; a report CSV neutralizes text but not numbers; a definitions export with formula-like suite name, title, summary, preconditions and step text contains no live formula and re-imports unchanged). 520/520.

## Fixed: the SMTP password was stored in plaintext (2026-10-08)

Audit item 14 (`docs/audit_2026-10-07.md`). The Admin Panel's SMTP password sat in `system_settings` as entered, so anyone with a database dump or backup had the mail account.

- **Encrypted at rest** with AES-256-GCM (`apps/server/src/services/secrets.ts`, `SecretBox`), keyed by HKDF-SHA256 of a new **`SECRETS_KEY`** setting that never touches the database. Stored as `enc:v1:<iv>:<tag>:<ciphertext>`; a fresh IV per save. The box is set once at startup (`setSecretBox`, in `createServer`) because the scheduler sends mail outside any request.
- **`resolveSecretsKey`** (`config.ts`): `SECRETS_KEY` (32+ characters, else a `ConfigError` stops startup) is used when set. Unset on the in-memory database: a random per-process key (that data is thrown away anyway). Unset on a real database: no key -- `PUT /admin/email-settings` refuses a password with `400 SECRETS_KEY_REQUIRED` ("set SECRETS_KEY ... and restart it"); the server still starts, since many installs never send email.
- **Mailer** (`loadEmailSettings`) decrypts when sending. A password that can't be decrypted (key missing or changed) isn't used: `sendEmail` records the send as FAILED with `SMTP_PASSWORD_UNREADABLE_MESSAGE` ("... Re-enter the password in Admin Panel -> Email") instead of authenticating with garbage.
- **Existing plaintext passwords** (saved before this) are encrypted at startup by `encryptStoredSmtpPassword` once a key is available; without one they're left as they were and a warning is logged.
- **API/UI**: the settings response adds `password_unreadable` and `can_store_password` (the password itself is still never returned). The Email tab shows a yellow note when the server has no `SECRETS_KEY`, or when the saved password can't be read and must be entered again; the password placeholder says "saved, encrypted".
- **Key rotation isn't built**: changing `SECRETS_KEY` makes the stored password unreadable, and an admin enters it again (the UI says so).

New tests: `apps/server/tests/secrets.test.ts` (6 -- `SecretBox` round-trip, fresh IVs, wrong key and tampering refused; `resolveSecretsKey`'s three cases and the length check; a saved password is stored encrypted, never returned, and decrypted only for the SMTP transport; a legacy plaintext password is encrypted on restart; after the key changes the settings say "unreadable" and a send fails without touching the transport; a real database without `SECRETS_KEY` refuses to store one). 526/526.

## Fixed: the web app's sign-in token no longer lives in localStorage (2026-10-09)

Audit item 15 (`docs/audit_2026-10-07.md`). The web app stored its login JWT in `localStorage["auth_token"]` and sent it as a Bearer header, so any script running on the page (an injected one included) could read and copy it.

- **Sign-in is an HttpOnly cookie** (`apps/server/src/sessionCookie.ts`): `testify_session`, `HttpOnly; SameSite=Strict; Path=/api; Max-Age=3600`, plus `Secure` when the request came over HTTPS (behind a proxy, `TRUST_PROXY=true` makes `request.protocol` see that). The web app asks for it with `POST /api/v1/auth/login {..., session: "cookie"}`; the token is then left out of the response. Without `session: "cookie"` (curl, scripts, tests) login returns the token as before and sets no cookie.
- **`authenticateRequest`** (`middleware/auth.ts`) takes `Authorization: Bearer` first and falls back to the cookie (`requestCredential`). The cookie must hold a sign-in JWT -- an API token (`tf_ci_...`) in it is refused -- and still goes through the same session/must-change-password checks.
- **CSRF**: a cookie-authenticated request that changes something (anything but GET/HEAD/OPTIONS) must carry `X-Testify-Client: web`, else `403 CSRF_HEADER_MISSING`; cookie-mode login needs it too (so another site can't sign a browser into an account). Another origin can't add a custom header without a CORS preflight, which fails unless it's in `CORS_ORIGINS` -- so this holds even for sibling subdomains that SameSite treats as "same site". Bearer requests don't need it.
- **Sign-out** (`POST /auth/logout`) reads the session from the header or the cookie, ends it, and clears the cookie (`Max-Age=0`).
- **CORS**: `CORS_ORIGINS` now registers with `credentials: true`, so a listed origin on the same site can use the cookie.
- **Web**: new `apps/web/src/utils/session.ts` (`authHeaders()` returns `{ "X-Testify-Client": "web" }`); every former `localStorage.getItem("auth_token")` helper in `App.tsx` and 11 components now uses it, and the browser sends the cookie itself. `fetchCurrentUser` just calls `/auth/me` (no stored-token check) and removes any `auth_token`/`user_id` left by older builds. `onLoginSuccess` no longer takes a token. Nothing in the web app reads or writes a token any more.
- `apps/web/src/tests/auth_flow.test.ts` lost its two tests that only exercised a mocked `localStorage`.

New tests: `apps/server/tests/session_cookie.test.ts` (4 -- cookie attributes incl. `Secure` over https, token absent from a cookie login but present for a plain one; cookie reads work, a cookie change without (or with a wrong) client header is refused and creates nothing, with it succeeds, a Bearer header wins over a bad cookie; cookie login without the header is refused, an API token or garbage in the cookie gets 401; sign-out clears the cookie and the old value stops working). `secrets.test.ts`'s server-starting tests got 30s timeouts (one timed out under full-suite load). 528/528. Verified live in a separate browser origin: sign in, `document.cookie` is empty and `localStorage` holds nothing, `/auth/me` works and survives a reload, a header-less POST gets 403, recording a result in Execute mode works, sign-out returns to the login screen and `/auth/me` then 401s. Everyone is signed out once by this change (old localStorage tokens are discarded).

## Fixed: imports accepted 140 MB JSON bodies held in memory (2026-10-09)

Audit item 16 (`docs/audit_2026-10-07.md`). The import wizard sent the file base64-encoded inside a JSON body, so both import routes accepted bodies up to 140 MB. Fastify buffers such a body as one string, `JSON.parse` copies it, and base64-decoding copies it again -- several times the file's size in memory per request, sent twice per import (preview, then execute), with no limit on how many ran at once.

- **The wizard uploads multipart/form-data** (`ImportWizardModal.tsx`): it keeps the chosen `File` (no more `FileReader`/base64) and sends `format`, `target_project_id`, `configuration` (JSON) and `file` via `FormData`. Fastify reads that as a stream. Files over 50 MB are refused in the browser before uploading (`MAX_IMPORT_FILE_BYTES`); 413 and 429 replies get readable messages.
- **Limits** (`apps/server/src/routes/ingestion.ts`, exported):
  - `IMPORT_JSON_BODY_LIMIT_BYTES` = 5 MB: a JSON body with `file_content` (scripts, tests) still works, but only for small files. Over it, `413 IMPORT_TOO_LARGE` says to use multipart (a route-level `errorHandler`, since the body is refused before the handler runs).
  - `IMPORT_MAX_FILE_BYTES` = 50 MB (was 100 MB), one file, at most 20 fields of up to 1 MB each (`IMPORT_FIELD_LIMIT_BYTES`), set on the multipart registration in `server.ts` (only imports use multipart). Over the size, `413 IMPORT_TOO_LARGE` naming the limit; a second file, `413 "Send one file per import."`.
  - `MAX_CONCURRENT_IMPORTS` = 2 per server process, shared by dry-run and execute: more get `429 IMPORT_BUSY` with `Retry-After`. The slot is taken in an `onRequest` hook -- before the body is read, so a refused request never buffers its file -- and only after authenticating, so anonymous requests can't hold slots. It's given back on `onResponse` or `onRequestAbort`.
- **Still true:** the uploaded file and its parsed tree are held in memory while importing (the parsers take a stream, but the routes buffer the file to sniff its format and parse it twice). That's what the caps bound. `docs/rfc_03_api_and_xml_contracts.md` §6.3 and the blueprint's requirement #13 describe streaming 100 MB+ TestLink exports in bounded memory; that isn't built, and files over 50 MB are refused.
- **Tests:** new root `vitest.config.ts` sets a 30s test/hook timeout. Server tests each start a server on a fresh in-memory database, and under a full parallel run some exceeded the 5s default at random (this pass it was `cors.test.ts`).

New tests: `apps/server/tests/import_limits.test.ts` (3 -- a multipart dry-run and execute import a case, and a file larger than the JSON limit imports fine as multipart; an oversized JSON body, a file over 50 MB and two files each get the 413; two held-open uploads fill the slots so a third gets 429, three anonymous requests before them took none, and a later upload succeeds once they finish). 531/531. Verified live in a separate browser origin: the wizard's preview and import go up as multipart and import the case, and a 51 MB file is refused in the browser with "huge.xml is too large to import (the limit is 50 MB)."

## Fixed: an ended sign-in showed "Unauthorized: Invalid signature" instead of the login screen (2026-10-09)

Reported: importing a TestLink file that used to work failed with "Unauthorized: Invalid signature". The file was fine (preview: 179 suites, 724 cases; import: 723 cases plus a second version of one case the file lists twice). The sign-in wasn't. The dev API server signs with a random key per start, so after a restart the browser's session cookie no longer verifies. But the app only checks the sign-in on load, so it still looked signed in, and the import dialog showed the server's raw 401.

- **Server** (`middleware/auth.ts`): a JWT that fails to verify (wrong key, expired, malformed) and a token whose session has ended both answer `401 {error: "Unauthorized: your sign-in has ended -- please sign in again", code: "SESSION_ENDED"}`; the verify failure keeps the detail in `reason` (e.g. `Invalid signature`).
- **Web**: `watchForEndedSession(onEnded)` (`utils/session.ts`) wraps `window.fetch` while someone is signed in. Any `/api/...` reply of 401, other than login, logout and `/auth/me` (handled where they're called), triggers `handleAuthExpiry`, which signs out locally. `App.tsx` installs it in an effect keyed on the user. So every screen and dialog (import, admin panel, reports, ...) goes back to the login screen instead of showing the error. `LoginPage` gained a `notice` prop: "Your sign-in has ended. Please sign in again." in an amber box, cleared on sign-in. `handleAuthExpiry` used to toast "Session expired", but toasts don't show on the login screen; it now sets the notice instead.

Test: `session_cookie.test.ts` +1 (a cookie signed with another key gets 401 `SESSION_ENDED` with `reason: "Invalid signature"`). 532/532. Reproduced live and confirmed fixed: signed in, restarted the API server, clicked Preview Import, and the app returned to the login screen with the notice instead of the raw error.

## Fixed: custom-field validation patterns could freeze the server (2026-10-09)

Audit item 17 (`docs/audit_2026-10-07.md`). A TEXT custom field's validation pattern is a regular expression an admin types in, and `parseCustomFieldValue` ran it with `new RegExp(pattern).test(value)`. A catastrophically backtracking pattern (`^(a+)+$`, `^(a|a)*$`) on the right value runs for minutes or longer, and a JavaScript regex can't be interrupted, so one value save (or import row) would freeze the whole server. Patterns also weren't checked when saved: one that didn't compile was stored, and then every value save for that field threw a `SyntaxError` -- a 500.

- **New `packages/core/src/custom-fields/validationPattern.ts`**:
  - `checkValidationPattern(pattern)`: refuses a pattern that doesn't compile, or is over `MAX_VALIDATION_PATTERN_LENGTH` (500 characters).
  - `matchesValidationPattern(pattern, value)`: runs the match in a `node:vm` context with a `VALIDATION_PATTERN_TIME_LIMIT_MS` (50 ms) timeout. A vm timeout does stop a running regex (verified); a normal match costs about 0.06 ms. Running out of time throws `VALIDATION_PATTERN_TIMEOUT_MESSAGE` ("INVALID_FIELD_VALUE: checking this value ... took too long, so it was refused. Ask an administrator to simplify the pattern."), a plain `Error` on purpose so the routes show it (`isPublicError`) as a 422. A stored pattern from before this fix that doesn't compile is refused with a clear `INVALID_FIELD_VALUE` instead of a 500.
  - `parseCustomFieldValue` uses it, which covers every path that saves values: Spec-mode case/suite values, imports, and defaults seeded or applied.
- **Checked on save**: `CustomFieldRepository.createDefinition`/`updateDefinition` throw `INVALID_VALIDATION_PATTERN: ...`, which `POST`/`PUT /api/v1/admin/custom-fields` answer as `400 {code: 'INVALID_VALIDATION_PATTERN'}` (message without the code prefix, shown by the Admin Panel).
- **Admin Panel**: the "Validation Regex" input is capped at 500 characters, with a caption saying it's a JavaScript regex and that values whose check takes too long are refused.
- **Deliberately not used**: a "safe regex" heuristic. `safe-regex2` (already installed via Fastify) was tried: it misses `^(a|a)*$` and rejects the safe, useful `^([a-z0-9]+\.)*[a-z]+$`. The time limit is what actually holds, so a slow-but-compiling pattern can still be saved; it just can't hang anything.

New tests: `packages/core/tests/validationPattern.test.ts` (4 -- save-time checks incl. the length boundary; normal matches; `^(a+)+$` is stopped well under 2s and the next check still works; `parseCustomFieldValue` uses it, incl. a stored pattern that doesn't compile). `custom_fields_admin_and_values.test.ts` +1 (a pattern that doesn't compile, or is too long, gets 400 on create and update; a catastrophic pattern can be saved but a value that would hang it gets 422 "took too long" in under 3s, and ordinary values still save). 537/537.

## Fixed: Execute mode showed two fake test cases (2026-10-09)

Audit item 18 (`docs/audit_2026-10-07.md`). `App.tsx`'s `DEFAULT_FALLBACK_WORKSPACE` held two made-up cases (TFY-101 "Verify initial superuser admin login...", TFY-102) under a fake project/plan/build. It was the workspace's initial value and what `refreshExecutionWorkspace` fell back to whenever no plan was selected or the plan's cases failed to load. So Execute mode could show cases that don't exist, and pressing a verdict key on one posted against ids the server didn't know.

- Replaced by `EMPTY_WORKSPACE` (no cases, blank project/plan/build -- only `workspace.cases` is read anywhere).
- New `execWorkspaceStatus` state (`NO_PLAN | LOADING | READY | ERROR`), set by `refreshExecutionWorkspace`. Switching to a different plan shows `LOADING`; refreshing the same plan keeps its cases on screen (compared through a `workspaceRef`).
- Pane 3 in Execute mode used to render nothing when there was no active case. It now says why:
  - "There are no projects yet."
  - "Select or create a test plan to start executing tests."
  - "Loading test cases…"
  - "Couldn't load this test plan's cases." with a Retry button.
  - "This test plan has no test cases yet. Add some in Spec mode." (the second sentence only with SPEC_VIEW)
  - "No test case selected."

No new automated tests (client-side state). Web tests 54/54; `tsc --noEmit` clean. Verified live in a separate browser origin: a project with no plans, an empty plan, and the demo plan (its 12 real cases, no TFY-10x anywhere) each show the right thing. A simulated failed load of the plan's cases shows the error with Retry, and Retry loads the 12 cases.

## Fixed: the single-result route stored any verdict string, and an unknown step id was a 500 (2026-10-09)

Audit item 19 (`docs/audit_2026-10-07.md`). `POST /api/v1/executions` (what Execute mode's verdict buttons and hotkeys call) took its body as-is. Any `verdict`/`status` string was stored, and reports then counted the result as "OTHER" or not at all. Step results were inserted unchecked, so an unknown `test_step_id` hit a foreign key and came back as a 500. A step from another case, or a wrong `step_number`, was stored silently. The result, its steps and its audit row were separate inserts, so a failure part-way left a partial result.

- **New `packages/core/src/execution/results.ts`** (exported from `@testify/core`): `EXECUTION_VERDICTS` (PASSED, FAILED, BLOCKED, SKIPPED, RETEST_REQUIRED, KNOWN_ISSUE), `EXECUTION_STATUSES` (COMPLETED, IN_PROGRESS, ABORTED), `STEP_VERDICTS` (PASSED, FAILED, BLOCKED, SKIPPED, UNTESTED), `MAX_RESULT_NOTES_LENGTH` (20,000), and `is...` guards. These are the values the DB columns' comments already listed; the batch route (audit item 21) can reuse them.
- **New `apps/server/src/services/resultValidation.ts`** (`validateManualResult`): checks every field at once:
  - `build_id` and `test_plan_case_id` are present.
  - `verdict` and `status` (status defaults to COMPLETED) are known values, exact case.
  - `notes` is text within the limit.
  - `step_results` is a list of objects, each with a unique `test_step_id`, an optional positive whole `step_number`, a known step `verdict`, and text `actual_result`.

  Failures answer `400 INVALID_RESULT` (problem details) with every problem in `invalid_params`.
- **The route** (`server.ts`) then checks each step id against the steps of the version the case is pinned to in the plan (`test_plan_cases.test_case_version_id`): `400` "isn't a step of this test case", or "is N for this step" for a mismatched `step_number`. A step's stored number now always comes from the step itself, so `step_number` is optional. The execution, its step results (one multi-row insert) and the audit row are written in one transaction.

New tests: `apps/server/tests/execution_validation.test.ts` (3 -- unknown verdict/status, non-text notes, a bad step verdict and a non-object step all named in one 400, missing ids, a lowercase verdict refused; an unknown step id, another case's step, a wrong step number and a duplicate step each get 400 and nothing is stored; a valid KNOWN_ISSUE result with steps sent out of order stores the right numbers, and status defaults to COMPLETED). 540/540.

## Fixed: EXECUTE_OVERWRITE was only checked by the verdict hotkeys (2026-10-09)

Audit item 20 (`docs/audit_2026-10-07.md`). Elliot couldn't reproduce "anyone with `EXECUTE_RUN` can overwrite results", and re-checking explained why: the web app's verdict hotkeys (`p/f/b/s`, `useHotkeyEngine` via `useFocusFSM.canOverwrite`) do refuse a user without `EXECUTE_OVERWRITE` once a case has a result. Two other paths didn't check it at all:
- The Pass/Fail/Block/Skip buttons only checked `EXECUTE_RUN`.
- The server never checked it, for `POST /api/v1/executions` or the batch route.

Reproduced against the dev server: the fixture `tester` (Tester role, no `EXECUTE_OVERWRITE`) re-recorded DEMO-1 in an open run and got 201.

- **The rule** (new `apps/server/src/services/resultOverwrite.ts`): recording a result for a test case that already has one in the run needs `EXECUTE_OVERWRITE` (or `SYSTEM_ADMIN`). Results are never edited -- a new row becomes the case's verdict -- so that's what overwriting means.
  - **Exception:** re-recording your own latest result with the same verdict (adding notes). That's the web app's Ctrl+Enter "submit notes" after picking a verdict, which `useHotkeyEngine` deliberately allows Testers.
  - **Which result counts:** `latestResultsInRun` takes the latest result per test case across all of the case's links to the plan, by `execution_timestamp` then `created_at` -- the same order reports use.
- **Single-result route** (`server.ts`): refused with `403 RESULT_OVERWRITE_NOT_PERMITTED` (problem details); nothing is stored.
- **Batch route** (`batchExecution.ts`): the check is against results recorded before the request, and several results for one case within a request are retries, not overwrites. A refused item gets a per-item 403; in all-or-nothing mode the whole batch is refused with a 403 and nothing is recorded. The Automation Service role doesn't hold `EXECUTE_OVERWRITE` by default, matching RFC 04's matrix: a CI token that should change earlier results in the same run needs the capability.
- **Batch ordering fix, found by the tests:** items without `executed_at` all got the same `execution_timestamp` and `created_at`, so which of a failure and its retry was "latest" was arbitrary -- for this check and for reports alike. Each item's `created_at`/`updated_at` is now the request time plus its index in milliseconds, so later items are later.
- **Web** (`App.tsx`): the four verdict buttons now refuse like the hotkeys (`!fsm.canOverwrite`). `executionDenied` became a message (`string | null`), so the yellow "Not permitted" banner says which permission is missing: `RUN_DENIED_MESSAGE`, or `OVERWRITE_DENIED_MESSAGE` for the buttons, the hotkeys' refusal, or a server `RESULT_OVERWRITE_NOT_PERMITTED`.

New tests: `apps/server/tests/result_overwrite.test.ts` (2):
- A Tester records a first result and adds notes to it, but can't change it. A Test Lead and an admin can, after which the Tester can't re-record even the same verdict, since the latest result is no longer theirs. Refusals store nothing.
- A batch token with only `EXECUTE_RUN` records a failure and its retry in one request, gets a per-item 403 for changing it in a later request while other items still record, may resend the same verdict, and in atomic mode gets a whole-batch 403 with nothing recorded. A token with `EXECUTE_OVERWRITE` may change it.

542/542. The demo script still loads fully: test health shows the same flaky, slowing and always-failing cases and SSO login's passed-on-retry run.

## Fixed: batch results -- no transaction, leftover auto-links, guessed steps, unchecked verdicts (2026-10-09)

Audit item 21 (`docs/audit_2026-10-07.md`). `POST /api/v1/test-plans/:planId/builds/:buildId/executions/batch` (CI and API tokens):
- inserted results and step results one row at a time with no transaction, so a failure part-way left a partial batch, and a big batch was slow -- the 1,000-item test was the suite's usual timeout;
- in all-or-nothing mode it returned the rejection after it had already linked cases to the plan;
- recorded a step result with an unknown `step_number` against step 1, and stored the request's `step_number` rather than the step's;
- stored any verdict or status string.

- **Every item is validated up front** (`validateBatchItem`, `apps/server/src/services/resultValidation.ts`):
  - a case identifier (`external_id`, `by_uuid` or `by_path_title.title`);
  - verdict and status from `@testify/core`'s `EXECUTION_VERDICTS`/`EXECUTION_STATUSES` (status defaults to COMPLETED);
  - `duration_ms` a whole number ≥ 0, `executed_at` a date-time (stored normalised to ISO);
  - `notes`, `failure_message` and `stack_trace` text within limits;
  - `environment_tags` an object of up to 50 text values;
  - each step result with a `test_step_id` or `step_number` and a `STEP_VERDICTS` verdict.

  `executions` must be a list of 1 to `MAX_BATCH_RESULTS` (5,000) items, else `400 INVALID_RESULT`. Not atomic: an invalid item gets a per-item 400 with `code` and `invalid_params`. Atomic: every invalid item is reported in one 400, before anything touches the database.
- **Steps are matched exactly**: by `test_step_id` or `step_number` against the version the case runs at in the plan. An unknown step, a mismatched number, or a step repeated within an item refuses the item with `422 UNKNOWN_STEP`. The stored step number is the step's own.
- **One transaction** for the whole request: auto-links, results, step results and the audit row. Results and step results go in as multi-row inserts in chunks of 500. Not atomic: accepted items are saved together and refused ones reported. Atomic: a refused item throws `AtomicRejection` inside the transaction, so everything rolls back, auto-links included, and the error is returned as problem details.
- **A case is linked to the plan only once its item has passed every check** (resolved, overwrite rule, steps), so even outside atomic mode a refused item never leaves a link behind; the link is then reused by later items in the same request.
- **Per-item results** gained `code` (`INVALID_RESULT`, `CASE_NOT_FOUND`, `CASE_REMOVED_FROM_PLAN`, `RESULT_OVERWRITE_NOT_PERMITTED`, `UNKNOWN_STEP`) and `invalid_params` (`BatchExecutionSingleResult` in `@testify/core`). An unresolvable case is now coded `CASE_NOT_FOUND` (was `VALIDATION_FAILED` in atomic mode); `batch_and_xml.test.ts` was updated. `BatchExecutionItem.status` no longer lists `UNTESTED`.

New tests: `apps/server/tests/batch_results.test.ts` (4):
- Invalid verdict, status, duration/date, step verdict and a missing case identifier each get a per-item 400 naming the field. In atomic mode all problems come back in one 400 with nothing stored. An empty, non-list or missing `executions` gets a 400.
- Steps by number and by id are stored with the right ids and numbers. An unknown step number, another case's step, a mismatched number and a repeated step each get 422 `UNKNOWN_STEP`.
- A rejected atomic batch leaves no link, result or audit row. A non-atomic item refused for its steps doesn't link its case. An accepted case appearing twice is linked once.
- 2,000 results are recorded in one request (about 1.5 s; the old 1,000-item test now takes about 2 s).

546/546. The demo script reloads with identical report results (flaky, slowing, always failing, stale).

Found while testing: creating a case whose step has no `step_number` failed with a 500 -- fixed right after, see the next entry.

## Fixed: creating a case with an unnumbered step was a 500 (2026-10-09)

Found while testing batch results (above). `POST /api/v1/projects/:projectId/test-cases` and `PUT .../test-case-versions/:versionId` (saving a draft) passed `steps` straight to `TestCaseVersionRepository`. A step without `step_number` hit the column's NOT NULL constraint, and the request failed with a generic 500. The same happened with:
- a missing `action`/`expected_result`;
- a duplicate `step_number` (the `uq_step_order` constraint);
- a client-supplied step `id` that collided.

The web app always sends numbered steps, so this only affected API callers. Imports were already safe (they number by position).

- **New `apps/server/src/services/stepValidation.ts`** (`validateStepsInput`):
  - `steps` must be a list of at most 500 objects.
  - `step_number` is optional and defaults to the step's position; given, it must be a positive whole number, unique within the list.
  - `action`/`expected_result` must be text up to 20,000 characters (missing means empty).
  - `execution_type` must be MANUAL or AUTOMATED if given.
  - Step ids are always assigned by the server; a client `id` is ignored.
- **Both routes** check steps before changing anything, answering `400 INVALID_STEPS` (problem details, every problem in `invalid_params`). Creating a case no longer leaves a case with no version behind, and a refused draft save changes neither its steps nor its summary/preconditions.

New test: `spec_editing.test.ts` +1:
- unnumbered steps are numbered 1, 2 and a missing expected result is empty;
- a non-list, a non-object, non-text action, a 0 or fractional number, a clash between a positional number and an explicit one, and an unknown execution type each get 400 naming the field, and no case is created;
- a draft save with a duplicate number is refused with "2 is already used by steps[0]" and leaves the draft untouched;
- an unnumbered step saves as step 1.

547/547.

## Added: administrators can reset another user's password (2026-10-09)

Audit item 22 (`docs/audit_2026-10-07.md`). The login page's "Forgot password?" dialog tells people to ask an administrator, but there was no way for one to help: `USER_MANAGE` could create, disable and re-role users, not reset a password.

- **`POST /api/v1/admin/users/:userId/reset-password`** (`USER_MANAGE`, `routes/admin.ts`):
  - Sets a temporary password, generated (24 characters, `randomBytes(18)` base64url) unless the body gives one, which must pass the password policy (`400 PASSWORD_POLICY_VIOLATION`).
  - The user must change it at next sign-in: `must_change_password`, the same flow as the first admin's generated password.
  - All of their sessions end, and any sign-in lock is cleared (`UserRepository.resetPassword`).
  - The response includes `temporary_password` only when it was generated; it's never stored anywhere else.
  - Writes a `PASSWORD_RESET` audit row (`generated`, `sessions_ended`; never the password), shown in the Security Audit Log.
- **Guards**:
  - Not for your own account: `400 CANNOT_RESET_OWN_PASSWORD`, since the profile form asks for the current password.
  - Not for someone with permissions you don't have: `AdminGuard`'s rank rule, `403 TARGET_OUTRANKS_ACTOR`, checked globally and in every project where the user has a role or override. Otherwise `USER_MANAGE` could take over an admin's account, even one that's only an admin in one project.
  - API tokens the user issued are untouched (they follow access, not the password).
- **Admin Panel → User Roster**: a "Reset Password" button on every row but your own. It asks for confirmation in an amber banner ("Reset X's password? They'll be signed out everywhere..."), then shows the temporary password once in a green panel with Copy and Dismiss, styled like a new API token. It's cleared when you leave the tab or close the panel. A refusal shows the server's message in the panel's error banner.

New tests: `apps/server/tests/password_reset.test.ts` (3):
- A locked-out Tester's reset gives a 24-character temporary password, ends their old session, refuses the old password, and lets the temporary one in (lock cleared). Until they choose their own password they get 403 elsewhere; afterwards they're in. The audit row has no password and shows in the Security Audit Log.
- A chosen password is checked against the policy and not echoed.
- Your own account gets 400 and an unknown user 404. A user manager holding a Tester's permissions can reset a Tester, but gets 403 for the admin and for a Viewer who is Admin in one project, both of whom keep their passwords. A Tester without `USER_MANAGE` gets 403.

550/550. Verified live in a separate browser origin: the roster shows Reset Password on other users but not your own row, the confirmation and the once-only password appear, and signing in as that user with it lands on "Choose a new password".

## Fixed: case ids could collide -- concurrent creation, and random ids in imports (2026-10-09)

Audit item 23 (`docs/audit_2026-10-07.md`).
- **Creating a case**: `POST /api/v1/projects/:projectId/test-cases` read the highest PREFIX-n (`getNextExternalId`) and inserted separately. Two cases created at once against a real Postgres (connection pool) could pick the same id, and one failed on `uq_test_case_external` with a 500. The case and its first version were also separate transactions, so a failure in between left a case with no version.
- **Imports, worse**: a case without an id got a random `PREFIX-1000..9999`. In a file of a few hundred unnumbered cases two are very likely to clash (birthday problem), failing the whole import with a 500. A random id could also hit an existing one. A duplicate imported with "create new" reused the original's id, which collided every time.

The fix:
- **`TestCaseRepository.lockExternalIds(projectId)`**: takes `pg_advisory_xact_lock(0x7e57, hashtext(projectId))` until the transaction ends. Being a Postgres advisory lock, it serializes id assignment per project across server instances too. It must be called inside a transaction.
- **Creating a case** now locks, picks the id, and inserts the case and its first version in one transaction. `TestCaseVersionRepository` gained `runInTransaction` (as other repositories have), so `create`/`updateSteps` run inside a caller's transaction instead of opening a nested one.
- **Imports** (`routes/ingestion.ts` execute) hold the lock for the whole import transaction. A new case keeps the file's id unless it's already taken; otherwise -- no id, or a "create new" copy -- it gets the next PREFIX-n after the highest in the project, skipping ids taken in the project and ids the file itself uses later.

Numbering stays "highest + 1". In the core-loop seed (SHOP-101…109, SHOP-1010) new cases start at SHOP-1011.

New tests: `apps/server/tests/external_ids.test.ts` (2):
- 12 cases created at once all succeed with consecutive ids, each with its version. This test can't reproduce the race itself: the in-memory database has one connection, so the transactions run one after another, and it passes without the lock too. A real Postgres wasn't available to show the overlap.
- An import of 300 unnumbered cases, plus one using SHOP-1012 and a "create new" copy of SHOP-101, imports all 302 with no duplicates and no gaps. The file's SHOP-1012 is kept, and the copy gets a fresh id. This test fails with a 500 on the old code.

552/552.

## Fixed: audit log entries recorded a fake address and made-up client names (2026-10-09)

Audit item 24 (`docs/audit_2026-10-07.md`). Nearly every `audit_logs` insert hard-coded `ip_address: '127.0.0.1'` and a `user_agent` such as `'TestifyAdminService'`, so the Security Audit Log couldn't say where any action came from. A few report-email entries used `null`, and the sign-in lockout recorded the real address but a made-up agent. 30 inserts in 15 files.

- **New `apps/server/src/audit.ts`**: `requestOrigin(request)` returns `{ ip_address, user_agent }` -- `request.ip` (which follows `TRUST_PROXY`, so behind a reverse proxy it's the forwarded client) capped at 45 characters (the column, the longest textual IPv6), and the `User-Agent` header trimmed and capped at 500. `NO_ORIGIN` (both null) is for actions with no request behind them.
- **Every audit insert** now spreads `...requestOrigin(request)`. Helpers that write audit rows take the origin from their caller:
  - `insertAuditLog` (spec editing) and `audit()` (report emails) take it as a parameter;
  - `writeProjectAudit` now takes the request;
  - `recordAccountFailure` (sign-in lockout) takes an origin instead of an ip;
  - `autoCloseBuildIfComplete(db, buildId, actor, origin = NO_ORIGIN)` records the request whose result completed the run;
  - `ReportEmailService.sendSchedule(schedule, trigger, origin = NO_ORIGIN)` records the request for "Send now", and nothing for scheduled sends.
- **Admin Panel → Security Audit Log** gained a "From" column: the address, with the User-Agent in a hover tooltip, or "scheduled" when there was no request.
- Older rows keep the values they were written with.

New tests: `apps/server/tests/audit_origin.test.ts` (2):
- Project, custom field and case creation, a data export, a single result, a batch, and an account lock -- all sent from one address with one User-Agent -- each write audit rows carrying exactly that address and agent.
- With `TRUST_PROXY=true` the `X-Forwarded-For` client is recorded instead of the proxy, and a 2,000-character User-Agent is stored as 500.

554/554. Verified live: an action from the browser records the browser's User-Agent, and the demo script's actions record `node`. Behind Vite's dev proxy the address is genuinely 127.0.0.1.

Noticed, not changed: creating, editing and deleting test plans and runs writes no audit entry at all (projects, cases, plan membership, results and admin changes do).

## Fixed: the Security Audit Log cut resource ids to 8 characters (2026-10-09)

Per direct request. The Resource ID column showed `resource_id.substring(0, 8)...`, so the id couldn't be read or copied, and there's no way to widen columns. `AdminPanelModal.tsx`'s audit table now shows the full id on one line, selectable as a whole (`userSelect: all`), with its `resource_type` in small text above it. The Diff Payload column wraps (`wordBreak: break-all`, min 160px) instead of squeezing the other columns. The table fits the panel (774px in 788px) with no sideways scroll.

## Fixed: an open case kept showing old custom-field values after an admin changed the field (2026-10-09)

Audit item 26 (`docs/audit_2026-10-07.md`, first flagged in the 2026-09-18 custom-fields entry). The custom-field value fetches in `App.tsx` re-ran only when the selected case, suite or mode changed. After an admin created, edited or deleted a field in the Admin Panel, the case or suite already open kept its old values and labels -- a deleted field stayed editable, and a renamed one kept its old name -- until something else was selected or the page reloaded. Field changes can also rewrite stored values (a removed option is deselected, a required field fills blanks with its default), so the values themselves could be out of date too.

- `AdminPanelModal` gained an `onCustomFieldsChanged` prop, called after a field is created or saved, deleted, or force-deleted with its data.
- `App.tsx` counts these in `customFieldDefsVersion`, which is now a dependency of the three value fetches: the Spec-mode case, the Execute-mode case (read-only), and the selected suite. The open case's or suite's values reload as soon as the change is saved. The editors are uncontrolled and keyed by field, and the fetch clears values first, so they remount with the new labels and values.
- The same signal reloads the search filter's field list (a deleted field's filter row drops out) and re-runs the current search.
- Limitation: this covers changes made in the same browser tab. A change by another admin elsewhere still shows after the next case or suite switch or a reload; nothing pushes changes from the server.

No new automated tests (client-side state; web tests 54/54, `tsc` clean). Verified live in a separate browser origin: with DEMO-1 open in Spec mode, renaming its custom field in the Admin Panel showed the new label on the open case at once, and deleting the field (and its data) removed it from the open case at once.

## Removed: unused repository methods and stale comments (2026-10-09)

Audit item 34 (`docs/audit_2026-10-07.md`). Its legacy routes were already gone (`/executions/verify` with item 4, `/workspace` with item 7). What remained:

- **Repository methods nothing in the app called**, removed along with their doc comments:
  - the audit's six: `TestPlanRepository.removeCasesBulk`/`updateCaseVersionPin`, `ExecutionRepository.findByTestPlanCase`/`getLatestExecutionForPlanCase`/`findByBuildAndPlanCase`, and `TestCaseVersionRepository.findVersionByNumber`;
  - five more found by scanning every repository method for callers outside its own file: `TestCaseRepository.findByExternalId`/`findBySuite`, `TestCaseVersionRepository.findByTestCase`, `TestSuiteRepository.findChildren`, `ExecutionRepository.createBatch`.

  That's 215 lines. The routes insert directly or use the newer batched methods (`getFinalResultsForRuns`, `removeCases`, `repinCaseInActivePlans`, ...). Two unused type imports in `user.repository.ts` went too.
- **Tests that only exercised removed methods** now use the real ones: `repositories.test.ts` checks `removeCases` instead of `removeCasesBulk` and records retries with `create` instead of `createBatch`; the suite test keeps `findDescendants`; the draft test compares against the v1 it created.
- **Stale comments**: `App.tsx` no longer describes a "fake-seed -> real-id bootstrap" (projects and plans start empty since 2026-10-05) or "PROJECT's still-mock CREATE path"; it and `testPlanCases.ts` no longer refer to the removed `/api/v1/workspace`.
- **Kept on purpose**: `AuditLogRepository`. The app never uses it -- it writes audit rows directly in 30 places -- but the database tests use it to check the audit table is append-only. Whether the routes should use it is a design question, not dead code.
- `packages/*/dist` and `apps/server/dist` are git-ignored build output, not part of the repo; nothing to remove there.

554/554; `tsc --noEmit` clean.

## Fixed: an old worktree's tests ran in `npm test` (2026-10-09)

Audit item 35 (`docs/audit_2026-10-07.md`). `npm test` (root `vitest run`) also collected the tests in `.claude/worktrees/vigilant-haslett-05b0d0`, a Claude Code worktree last touched 2026-09-18. Those are old copies of the tests, run against this checkout's shared packages, so they always failed: the "usual 3/4 failures" mentioned in many entries above, and 52 by the end. Every session worked around it with `--exclude '.claude/**'`.

- **Root `vitest.config.ts`** now excludes `.claude/**` (on top of vitest's default excludes), so no worktree there is ever picked up again.
- **The worktree was removed** with `git worktree remove`, which refuses if there are uncommitted changes. It had none, no stashes, and no files changed since 2026-09-18.
- **Its branch `claude/vigilant-haslett-05b0d0` was kept.** It holds one commit not on `main` (3b00f47, "Fix stale custom field values in open Spec-mode case detail after Admin Panel edits"), an earlier attempt at what audit item 26 fixed on `main` the same day. It can be deleted (`git branch -D claude/vigilant-haslett-05b0d0`) once nobody wants it.

Plain `npm test`: 554/554, no flags needed.

## Removed: duplicated auth-header helpers and unused web code; fixed blank titles (2026-10-09)

Audit item 36 (`docs/audit_2026-10-07.md`), minus its first part: splitting the 5,580-line `App.tsx` is a restructuring job, left open.

- **One header helper.** Since the cookie sign-in (audit item 15), every component imported `authHeaders` from `utils/session.ts` as `sessionHeaders` and re-wrapped it in its own local `authHeaders`/`getAuthHeaders` -- eight copies, plus an alias in `App.tsx`. `utils/session.ts` now also exports `jsonHeaders()` (the client header plus `Content-Type: application/json`). Every component imports `authHeaders`/`jsonHeaders` directly, and the ~35 hand-built `{ "Content-Type": "application/json", ...authHeaders() }` objects became `jsonHeaders()`. 13 files, 105 lines removed and 73 added; no request changes what it sends.
- **Typo**: `useHotkeyEngine`'s `targetTargetWindow` option is now `targetWindow`.
- **Unused code**, found with `tsc --noUnusedLocals --noUnusedParameters`, which now reports nothing for `apps/web`:
  - removed: the `FocusZone` import in `App.tsx`; `AdminPanelModal`'s `isLoading` (set, never read); the `currentUser` prop on `ExportModal` and `ImportWizardModal` (and the `UserProfile` imports it needed); three unused test imports;
  - `App.tsx`'s `savingCaseFieldError` was set when saving a case's title, priority or execution type failed, and never shown -- so a failed save went unnoticed. The error now goes to `specEditError`, which the case pane shows, like the other case edits.
- **Found while checking that path live -- blank titles were saved.** `PUT .../test-cases/:caseId` stored an empty title (it did, on DEMO-3), and the suite rename the same for names. Both create routes only checked truthiness, and a name over 255 characters (the `varchar(255)` columns) failed with a 500. New `nameProblem` in `specEditing.ts`: suite create/edit and case create/edit refuse a name/title that's not text, blank after trimming, or over 255 characters, with `400 INVALID_NAME` ("title can't be blank", "name can be at most 255 characters"), and store it trimmed.
- **The title and suite-name boxes revert on a refused save.** `handleUpdateCaseField` and `handleUpdateSuiteName` now return whether the save worked. The uncontrolled inputs put the stored value back when it didn't (and a blank suite name is reverted without a request), instead of showing a name the case or suite doesn't have.

New test: `spec_editing.test.ts` +1 (blank, whitespace-only, non-text and 256-character names and titles each get 400 on suite/case create and edit; valid ones are trimmed; a 255-character name is accepted; other case fields still edit on their own). 555/555; `tsc --noEmit` clean. Verified live in a separate browser origin: sign-in, a title rename (PUT 200), recording a result, the Admin Panel roster and Reports all work with the shared helpers. Clearing a case's title shows "title can't be blank" in the case pane, and the box goes back to the saved title.

## Added: smoke tests for the whole web app (2026-10-09)

The first stage of splitting `App.tsx` (audit item 36). The web app had no component tests -- only pure logic (`hotkeys`, `executionCaseOrder`, `auth_flow`) -- so a safety net came first.

- **New dev dependencies** (`apps/web`, approved by Elliot): `@testing-library/react` 16.3.3, its peer `@testing-library/dom` 10.4.2, and `jsdom` 25.0.1. The new file runs in jsdom via a `// @vitest-environment jsdom` header; every other test stays on node.
- **`apps/web/src/tests/app.smoke.test.tsx`** (7 tests) renders `<App />` against a fake API: one project, plan and run; two suites; three cases. The response shapes were copied from the real server's. The fake records every request. The tests check what a person sees and which requests go out, not internal state, so they survive code moving around:
  - signed out shows the login page;
  - the header shows the project, plan and run;
  - Spec mode shows the suites and cases;
  - selecting a case loads its details and steps;
  - Execute mode shows the queue, and Pass posts `{build_id, test_plan_case_id, verdict}` for the selected run;
  - a Viewer gets no Admin Panel, Import, + Suite or + Case;
  - a 403 on recording shows the "Not permitted" banner.
- **Corrected counts**: there are 31 pure-logic web tests (38 with these). The "web tests 54/54" in several entries above also counted the old worktree's copies (see the worktree entry).

562/562. The tests run in under a second.

## Split `App.tsx` into hooks and components (2026-10-09)

Audit item 36 (`docs/audit_2026-10-07.md`). `App.tsx` was one 5,592-line component: 82 `useState`, 26 effects, 45 `fetch` calls and a 2,600-line render. Planned with Elliot as a pure restructuring in stages, each its own commit and tested by him before the next. No behaviour, style or wording changes; code moved verbatim, comments and dependency lists included.

- **Stage 0**: smoke tests first (the entry above).
- **Stage 1**: pure pieces out:
  - `types.ts` (`CustomFieldEditor` imports its types from there now, not from `App`);
  - `app/messages.ts`;
  - `utils/permissions.ts` (`permissionFlags`) and `utils/suiteTree.ts`, both with unit tests;
  - `utils/autoGrowTextarea.ts` and `hooks/useStepsScrollPreserved.ts`.
- **Stage 2**: `hooks/useToast.ts`, `hooks/usePaneLayout.ts`, `hooks/useSession.ts`.
- **Stage 3**:
  - `hooks/useScope.ts`: the Project/Plan/Run lists and selection, their loaders and request guards, the entity modal, the delete prompts, Close/Open Run.
  - `app/AppContext.tsx`: `useApp()` gives `{ currentUser, handleLogout, handleAuthExpiry, showToast, can, scope }`.
  - `components/layout/AppHeader.tsx` and `StatusBanners.tsx`.
- **Stage 4**:
  - `hooks/useExecutionWorkspace.ts`: the plan's cases for Execute mode.
  - `hooks/useCaseSearch.ts`: the search, filter rows and field catalog.
  - `hooks/useExecution.ts`: the active case, notes, recording results with the optimistic revert, block reasons, queue order.
  - `components/execute/ExecutionPane.tsx`.
  - Loading the cases is its own hook because the search needs the cases and the queue needs the search results.
  - The workspace is typed non-null (it never was null), so the unreachable "Loading High-Density Workspace" gate went.
- **Stage 5**:
  - `hooks/useSpecTree.ts`: the tree, expand state, Show deprecated, plan membership.
  - `hooks/useSpecSelection.ts`: selection, multi-select, the selected suite's case list, drag-and-drop.
  - `hooks/useCaseEditor.ts`: case detail, custom fields, field and step editing, the version lifecycle, case create/delete.
  - `hooks/useSuiteEditor.ts`.
  - `components/spec/CaseDetailPane.tsx` and `SuiteDetailsPane.tsx`.
- **Stage 6**: `components/workspace/SuiteTreePane.tsx` (Pane 1, which took over the Expand-all/Collapse-all values) and `CaseListPane.tsx` (Pane 2).

**How the pieces fit:**
- **Context holds only app-wide state**: the user, permissions, scope, toast and sign-in-ended handler.
- **Every feature hook owns its state and returns one object** (`type X = ReturnType<typeof useX>`), and panes take those objects as props.
- **`App.tsx` keeps** the mode, `execSuiteFilterId`, the suite tree (`suiteNodes`), the main refresh effect, the hotkey wiring (it spans several hooks), the modals and the layout.
- **No requests are made from `App.tsx` itself** any more.
- **Hook order is significant**: `useScope` → `useExecutionWorkspace` → `useSpecTree` → `useCaseSearch` → `suiteNodes` → `useExecution` → the refresh effect → `useSpecSelection` → `useCaseEditor` → `useSuiteEditor` → the hotkeys. Each needs values from the ones before it.
- **One forward reference, on purpose**: `useScope`'s `onProjectSwitched` clears selections owned by `useSpecSelection`, which is called later. That's safe because it only runs from the project picker's change handler, never during render.

**Result:** `App.tsx` 5,592 → 664 lines. `tsc --noEmit --noUnusedLocals --noUnusedParameters` is clean on `apps/web`, the production build works, and `npm test` gives 571/571 (47 in `apps/web`). After every stage the smoke tests passed and the app was checked live in a separate browser origin:
- sign-in;
- the header's create/edit/delete and their banners;
- Close/Open Run;
- Execute: `j`/`k`, `f` + note + Ctrl+Enter recorded and jumped to the next folder, the suite filter, search;
- Spec: a case created → Edit → step added and saved on blur → Approve → deleted; Shift-range and Escape; Collapse all; the New Suite form.

## Removed: the Execute-mode "step drawer" (2026-10-09)

Per direct request. The "Show Drawer (e)" button and the `e` hotkey in Execute mode opened a box that only said step-level logs, artifacts and attachments would go there; nothing behind it was ever built. Removed:
- the button and the box (`components/execute/ExecutionPane.tsx`; the heading now reads "Ordered Step Verification Table");
- `showStepDrawer` (`hooks/useExecution.ts`);
- the `e` key and its `onToggleStepDrawer` option (`hooks/useHotkeyEngine.ts`);
- the `e` rows in the hotkey tables of `docs/rfc_02_ux_density_and_hotkeys.md` and `docs/MASTER_ARCHITECTURE_BLUEPRINT.md`, and the roadmap's never-built `StepExecutionDrawer.tsx`.

Step-level results themselves still work through the API (`step_results` on both result routes); the web app records a verdict for the whole case only.

## Removed: the unused `custom_fields_snapshot` and `assigned_user_id` columns (2026-10-09)

Audit item 33 (`docs/audit_2026-10-07.md`). From the very first schema, `test_plan_cases.custom_fields_snapshot`, `executions.custom_fields_snapshot` and `test_plan_cases.assigned_user_id` (with its index `idx_plan_cases_assigned`) were written as `'{}'` / `null` and never read. Decided with Elliot on 2026-10-01 that results don't record custom field values, so the snapshot was never going to be built.

- **Migration `006_drop_unused_columns`** drops all three columns and the index. Its `down` adds them back with the old defaults.
- **Code**: the two result routes and the batch auto-link stop writing them. `ExecutionRepository.create` and `TestPlanRepository.addCase` lost the `custom_fields_snapshot`/`assigned_user_id` inputs, and `addCasesBulk`, the core-loop seed and `types.ts` lost the columns.
- **Tests**: the inserts in the db and server tests no longer set them. `verification_matrix_acceptance.test.ts`'s "[Req 5] Version Freezing" test used to check a snapshot that only existed because the test itself wrote one; it now checks what the requirement actually guarantees -- the old result is kept, and its plan link stays pinned to version 1. New test in `migrations.test.ts`: after 006 the columns are gone, and rolling back to 005 restores them.
- **Docs**: `docs/rfc_01_domain_model.md` (§2.3 point 4 and the custom-field storage notes), `docs/MASTER_ARCHITECTURE_BLUEPRINT.md` and `docs/01_vertical_slices_roadmap.md` no longer describe freezing custom fields into results or list the columns.

`npm test`: 572/572. `tsc --noEmit` clean on all four workspaces.

## Added: generous rate limits on API tokens, exports and report emails (2026-10-09)

Audit item 32 (`docs/audit_2026-10-07.md`). Nothing limited how often an API token could be used, how often anyone could export a project, or how many report emails they could send. Elliot asked for generous limits, since CI and MCP agents make many more calls than people.

- **New `apps/server/src/services/rateLimits.ts`**:
  - `RateLimiter` is a token bucket per caller: the whole allowance can be used at once, and it refills evenly over the window. Memory is bounded by pruning callers whose allowance has fully refilled.
  - `createServer` decorates each server with its own set (`app.rateLimits`), so counts are per server process, like the per-address sign-in limit.
  - `withinRateLimit(request, reply, limiter, what)` counts one call for `token:<id>` or `user:<id>` and answers `429 RATE_LIMITED` (problem details) with `Retry-After` and a message such as "Too many exports: the limit is 120 per hour. Try again in 30 seconds."
- **The limits:**
  - `API_TOKEN_REQUESTS_PER_MINUTE` = 1,200 per token, for every request made with a token, MCP included. It's checked in `authenticateApiToken` after the token is found valid, once per request (a `WeakSet`), since imports authenticate twice.
  - `EXPORTS_PER_HOUR` = 120 per caller, shared by both export routes.
  - `REPORT_EMAILS_PER_HOUR` = 60 per caller: "Email this report" sends (previews don't count), a schedule's Send now, and the admin's test email. Scheduled sends aren't counted (at most daily each), and the 50-recipient cap per email still applies.
- **Not limited**: requests by signed-in users other than exports and emails. That includes their report reads and MCP calls made with a sign-in rather than a token.
- **Web**: the email dialog, the Scheduled Emails tab and the admin's test email now show a problem-details `detail`, so the 429 message appears instead of "Request failed (429)". The Export dialog already did.
- **Docs**:
  - `docs/reports_api_and_mcp.md` gained a "Rate limits" note for API and MCP users, and its "expires after 15 minutes" is now an hour.
  - `docs/rfc_03_api_and_xml_contracts.md` §7.2 and `docs/rfc_04_rbac_security_matrix.md` (threat vectors 3, 6, 7 and report emails) describe what's built instead of the planned 5-exports-an-hour, Redis and `X-RateLimit-*` designs. The latter also no longer calls the SMTP password unencrypted.

New tests: `apps/server/tests/rate_limits.test.ts` (4):
- the limiter's burst, refill and per-caller separation, and that the defaults stay generous;
- a token at its limit gets 429 on REST and MCP, an import counts once, and another token and a signed-in user are unaffected;
- exports share one allowance, and a token is its own caller;
- previews are never counted, while sends, Send now and the test email share the email limit.

Each test sets a small limiter on its server. `npm test`: 576/576.

## Changed: sign-ins renew while in use -- 8 hours idle, 7 days at most (2026-10-09)

Audit item 31 (`docs/audit_2026-10-07.md`). A sign-in ended exactly 1 hour after signing in, however actively it was being used. The limits were decided with Elliot: 8 hours idle, 7 days at most.

- **New `apps/server/src/sessionLifetime.ts`**: `SESSION_IDLE_SECONDS` (8 h) and `SESSION_MAX_SECONDS` (7 d).
- **Login** (`routes/auth.ts`): the session row starts with 8 hours. The JWT's `exp` and the web cookie's `Max-Age` are the 7-day maximum, so nothing needs re-issuing: the server-side session decides when the sign-in really ends. `SESSION_LIFETIME_SECONDS` is gone.
- **Every request** (`authenticateRequest`) extends the session via the new `SessionRepository.extend`: its end moves to 8 hours from now, capped at 7 days after sign-in. The write is skipped unless it moves the end by more than a minute, so a busy session costs at most one update a minute, and a failed write never fails the request. A session older than 7 days is refused even if its stored end is ahead.
- **Unchanged**: sign-out, a password change, an admin's reset and disabling a user still end sessions at once. An ended sign-in still sends the web app back to the login page with "Your sign-in has ended". Scripts that sign in with a login JWT get the same renewal; API tokens are unaffected.
- **Docs**: `docs/rfc_04_rbac_security_matrix.md` §4.1 now describes the real design (no refresh tokens, RSA keys or Redis), and `docs/reports_api_and_mcp.md` the new lifetime.

New tests: `apps/server/tests/session_lifetime.test.ts` (5):
- the limits are 8 h / 7 d;
- sign-in gives a 7-day token and cookie and an 8-hour session;
- a request extends a nearly-idle session to 8 hours, and an idle-expired one gets 401 `SESSION_ENDED`;
- extension stops at the 7-day mark, and a session past 7 days is refused;
- `extend` skips writes under a minute.

`npm test`: 581/581.

## Added: limiting users to some projects -- a "No Access" role, and the web app uses each project's permissions (2026-10-09)

Audit item 30 (`docs/audit_2026-10-07.md`). Checked first what was still true:
- **The server already handled access per project.** A project role replaces the global role in that project, overrides can be per project, and the project list and every route respect it (items 6 and 7).
- **The gaps:**
  - There was no way to say "only these projects": a global role applies to every project, including later ones, and there was no empty role to use instead.
  - The web app decided its buttons and modes from the user's *global* permissions. A user who was a Tester only inside one project was forced into Execute mode and shown nothing to edit, though the server allowed it.

Decided with Elliot: a built-in No Access role, used as a global role plus project roles. New users still default to Tester.

- **`No Access` role** (`packages/core/src/rbac/registry.ts`):
  - an empty bundle, appended last in `DEFAULT_ROLE_PERMISSIONS` (the seed derives role ids from position, so the others keep theirs);
  - new `NO_ACCESS_ROLE` and `DEFAULT_ROLE_DESCRIPTIONS`; it's the only built-in with a description.
  - `seed_rbac_registry.ts` runs on every start, so existing databases get the role too. Its role insert now uses `onConflict(doNothing)` for any conflict, so an admin's own role with that name doesn't stop startup.
- **`GET /api/v1/projects`** (`routes/projects.ts`) returns each visible project with `permissions`: the caller's effective permissions there (via `permissionsInProject`). The rule for which projects are visible is unchanged.
- **Web**:
  - `useScope` keeps each project's `permissions` (`EntityItem.permissions`) and exposes `selectedProjectPermissions`. It reloads the list after creating a project, and an edit keeps the permissions.
  - `App.tsx` computes `can` from the selected project's permissions (falling back to the global ones until a project is selected) and `globalCan` from the global ones. Both are in `AppContext`.
  - Everything follows the project's permissions -- panes, Execute mode (`useExecution`'s option is now `permissions`), Reports, Import/Export, editing or deleting the project, plans and runs -- except the Admin Panel button and "Create project", which use `globalCan`.
  - Execute-only mode is only forced once the selected project's permissions are known, so a project-only user isn't moved off Spec mode by their empty global ones.
  - When admins change their own access, the project list reloads too.
- **Admin Panel**:
  - The roster and the Matrix's user list show "+N project roles", or "sees no projects" for a No Access user with none; the No Access badge is grey.
  - In the Matrix, the project role dropdown's empty choice said "(No Explicit Access)" but meant the opposite; it now reads "Same as global role (X)". New text under the global role and the project roles says how they combine and how to limit someone with No Access.
- **Docs**: `docs/rfc_04_rbac_security_matrix.md` lists the role and gains "Limiting a user to some projects".
- **Not changed**: a user who has `PROJECT_CREATE` only through an override, with No Access globally, can create a project they then can't see. The Admin Panel's tabs still go by global permissions, so a Test Lead who's one only in a project doesn't get the API Tokens tab.

New tests:
- `apps/server/tests/project_access.test.ts` (3):
  - No Access exists, grants nothing, and such a user sees no projects;
  - a project role gives access to just that project, and a project created later stays hidden;
  - the list carries per-project permissions that differ from the global role, and an admin's carries the full set.
- `apps/web/src/tests/app.smoke.test.tsx` (+1): a No Access user with Tester permissions in the project gets Spec mode, "+ Suite" and Export, but no Admin Panel or Create project.
- Updated for 6 built-in roles: `rbac.test.ts`, `role_templates.test.ts`, `admin_roles_and_overrides.test.ts`.

`npm test`: 585/585. Checked live: a No Access user with a Tester role in the demo project sees only that project, with the Tester's controls; the admin's roster shows "No Access · +1 project role".

## Added: a production build -- one bundled server that also serves the web app (2026-10-11)

Audit item 29 (`docs/audit_2026-10-07.md`). The server only ran under `tsx` (a development runtime that compiles TypeScript on the fly), and nothing served the built web app: only Vite's dev proxy put the app and the API on one address.

- **`npm run build`** (root) builds the web app (`apps/web/dist`, Vite) and then the server (`apps/server/scripts/build.mjs`, esbuild): `apps/server/dist/server.js` plus a source map. Our workspace packages (`@testify/core`, `@testify/db`) are TypeScript source, so they're bundled in; every other dependency stays external and loads from `node_modules`. The build clears `dist/` first (it used to hold stale `tsc` output). New dev dependency `esbuild` (already in `node_modules` via Vite; installed offline). `apps/server` also gained `npm run typecheck` (`tsc --noEmit`), which the old `build: tsc` effectively was.
- **`npm start`** (root, or `--workspace=apps/server`) runs `node dist/server.js` -- plain Node 22+ (root `engines`), no tsx. `DATABASE_URL` is still required (unchanged rules, see "Running things").
- **The server serves the web app** (`apps/server/src/webApp.ts`, `registerWebApp`), via Fastify's not-found handler, so every API route keeps priority:
  - a file in the build is served with its type and `X-Content-Type-Options: nosniff`; `/assets/...` (content-hashed names) are cached for a year (`immutable`), everything else `no-cache`;
  - any other address without a file extension gets `index.html` (`no-cache`), so reloads and `#/reports/...` links work and a new build is picked up on the next load;
  - `/api/...` and `/mcp/...`, methods other than GET/HEAD, and missing files with an extension keep Fastify's usual JSON 404;
  - a path that resolves outside the build folder (`..`, encoded or not, or a NUL) is a 404.
- **Where the build is** (`resolveWebDistDir`, `config.ts`): `WEB_DIST_DIR` if set (it must contain an `index.html`, else a `ConfigError` stops startup), otherwise `apps/web/dist` if it has been built, otherwise none -- then only the API is served and startup says so. `createServer(connectionString?, { webDistDir })` takes it as an option; tests and `npm run dev` don't pass one, so development is unchanged (Vite on :3000).

New tests: `apps/server/tests/production_build.test.ts` (6 -- index.html for `/` and app addresses, never cached; files with their types and the asset cache header, HEAD; JSON 404s for missing files, unknown API routes and POSTs while real routes still answer, and traversal refused; API-only without a build; `WEB_DIST_DIR` rules; and a real `scripts/build.mjs` then `node dist/server.js` child process serving the app, `/auth/me` 401 and a working login). 591/591. Verified live: `npm run build`, then the built server with plain Node served the app; signing in and using it in a separate browser tab worked; `/mcp` still answered.

Not done here (items 27/28): no README/deployment guide, Dockerfile or CI; no health endpoint or request logging.

## Added: a health endpoint and request logging; JWT_SECRET is required on a real database (2026-10-11)

Audit item 28 (`docs/audit_2026-10-07.md`). There was no way for a load balancer or monitor to check the server, nothing was logged per request (`logger: false`), and with a real database a missing `JWT_SECRET` only printed a warning -- the server then signed with a random secret, so every restart signed everyone out and several instances rejected each other's sign-ins.

- **`GET /api/v1/health`** (`apps/server/src/observability.ts`, `registerHealthRoute`), no sign-in: runs `select 1` against the database with a 3-second limit (`HEALTH_DB_TIMEOUT_MS`) and answers `200 {status: 'ok', database: 'ok', uptime_seconds}`, or `503 {status: 'unavailable', database: 'unreachable', ...}` when the query fails or times out (the failure is logged). `Cache-Control: no-store`; HEAD works. It reports nothing about data or the version.
- **Request logging** (Fastify's built-in pino logger, no new dependency): one JSON line per finished request on stdout -- `reqId`, `method`, `url`, `status_code`, `response_time_ms`, and `user_id` or `api_token_id` when known (`registerRequestLogging`). Fastify's own two-lines-per-request logging is off (`LogController({ disableRequestLogging: true })`). Headers and bodies are never logged, so cookies, tokens and passwords stay out. Successful health checks log at `debug` only. Request ids are UUIDs (were `req-1`, `req-2`... restarting each start) and every reply carries `X-Request-Id`, the same id a 500 reply's `request_id` shows. `logServerError` now writes through the request's logger (a JSON line with the error and its stack), so an unexpected error's log line carries that id.
- **`LOG_LEVEL`** (`resolveLogLevel`, `config.ts`): `fatal|error|warn|info|debug|trace|silent`, default `info`; anything else stops startup with a `ConfigError`. The test suite is silent unless `LOG_LEVEL` is set. Startup banners (in-memory warning, generated admin password, "listening on") are still plain console lines.
- **`JWT_SECRET`** (`resolveJwtSecret`, `config.ts`): set, it must be at least 32 characters. Unset, the in-memory database gets a random per-process secret as before; a real database stops startup with a message saying how to generate one. It's checked before migrations run, so nothing touches the database first. Two tests that start a "real database" server (`initial_admin`, `secrets`) now set one; `sessions.test.ts`'s secret was lengthened to 32+.
- `createServer` takes a test-only `logStream` option to read the log.

New tests: `apps/server/tests/observability.test.ts` (5 -- the `JWT_SECRET` and `LOG_LEVEL` rules; a real-database server without `JWT_SECRET` refuses to start; health is 200 without sign-in and 503 once the database is gone; one log line per request with the user id and response time, matching `X-Request-Id`, health not logged at info, an unexpected error logged with its request id, and no token, password, cookie or `Bearer` anywhere in the log). Verified live on a throwaway server: health 200 with `X-Request-Id`; a failed sign-in and an unauthenticated request each logged one line; `DATABASE_URL=postgres://...` without `JWT_SECRET` stops with the message.

Not done (item 27): no README/deployment guide, Dockerfile or CI. The roadmap's `/health` and `/api/v1/system/info` examples (`docs/01_vertical_slices_roadmap.md`) still differ from what's built -- item 38's stale docs.

## Added: README, deployment guide, Docker image and CI (2026-10-11)

Audit item 27 (`docs/audit_2026-10-07.md`). Nothing told a newcomer how to run Testify, there was no way to deploy it beyond reading the code, and nothing ran the tests on a change. Decided with Elliot: GitHub Actions for CI, and the Docker setup was built and run here (the base images and packages were downloaded with his go-ahead).

- **`README.md`**: what Testify does, development quick start (incl. the dev fixture users and `report-demo.ts`), running it for real (Compose or `npm run build` + `npm start`), development commands, the workspace layout, the API/MCP pointers, license.
- **`docs/deployment.md`**: Compose and plain-Node setups, every environment variable, HTTPS/reverse proxies (`TRUST_PROXY`, `client_max_body_size` for 50 MB imports, the email link address), health and logs, backups (`pg_dump`; keep `JWT_SECRET`/`SECRETS_KEY` too), upgrades (migrations forward-only), several instances (which limits are per instance), and a security checklist.
- **`Dockerfile`** (multi-stage, `node:22-slim`): the build stage runs `npm ci` and `npm run build`; the runtime stage installs only the server's production dependencies (`npm ci --omit=dev --workspace=apps/server`) and copies `apps/server/dist` and `apps/web/dist`, keeping the repo layout so the server finds the web build. `NODE_ENV=production`, runs as `node`, port 3001, a `HEALTHCHECK` on `/api/v1/health`, `--enable-source-maps`. 426 MB. `.dockerignore` keeps `node_modules`, `dist`, `.git`, `.claude` and `.env` out.
- **`docker-compose.yml`** + **`.env.example`**: Testify and `postgres:17-alpine` (data in a named volume, `pg_isready` health check, Testify waits for it). `POSTGRES_PASSWORD` and `JWT_SECRET` are required (Compose refuses to start without them); `SECRETS_KEY`, `ADMIN_PASSWORD`, `TRUST_PROXY`, `LOG_LEVEL`, `TESTIFY_PORT` optional.
- **`.github/workflows/ci.yml`**, on every push and pull request:
  - typecheck, `npm test`, `npm run build`;
  - the production build on a real PostgreSQL service: start it, load `report-demo.ts` through the API, restart, and check the web app is served and the data and admin sign-in survived;
  - `docker build`.
- Root `npm run typecheck` (all four workspaces). The startup line is now `[testify] Listening on <address>` (was "Core Loop Fastify Server listening on"); `production_build.test.ts` waits for it.

**First run on real PostgreSQL.** Until now every test and dev session used in-memory PGlite. Through Compose, against `postgres:17`, this all worked with no code changes:
- first start with a generated admin password, the forced password change, `report-demo.ts` (8 runs, batches, manual results);
- all reports incl. Markdown, case search, a CSV export, a multipart TestLink import, and MCP `list_projects`;
- a restart keeping data and existing sign-ins.

Twelve cases created at once got twelve distinct consecutive ids (DEMO-14..25). That's the concurrent case-creation race of item 23, which couldn't be shown on PGlite's single connection. The CI job's Postgres steps were also run locally against a Postgres container. The workflow itself hasn't run on GitHub (no remote yet).

## Changed: CLAUDE.md is a guide again; this change log moved out of it (2026-10-11)

Audit item 37 (`docs/audit_2026-10-07.md`). `CLAUDE.md`/`AGENTS.md` had grown to 1,825 lines, nearly all dated entries. That made current facts hard to find and left stale ones in place: "fresh seeded DB on every restart", "15-minute JWT", a `packages/core` description saying the RBAC and custom-field modules don't exist, "slices 3-4 not started", and a "Notable gaps" entry for `PUT /api/v1/test-case-versions/:versionId`, a route removed on 2026-09-18.

Decided with Elliot: a guide plus a separate log.
- **The log:** every dated entry moved here unchanged (120 entries), under a header explaining that entries describe the code as it was at the time.
- **`CLAUDE.md`** (~270 lines, `AGENTS.md` identical) is rewritten to describe the present:
  - what Testify is and what isn't built;
  - how to run it;
  - the repo layout;
  - domain rules (versions, plans and retirement, results, custom fields, search and ids, deleting);
  - auth and permissions;
  - server and web conventions;
  - the decisions to keep;
  - known gaps;
  - testing and the workflow.
- **Fact checks:** facts were checked against the code while writing. Found and recorded as gaps: plan and run create/edit/delete write no audit entry; `AuditLogRepository` is used only by tests; Recharts 2 is deprecated upstream. An initial "no native checkboxes" claim was wrong (the email settings and schedule forms use them) and was corrected.
- **New workflow:** each change adds an entry at the end of this file; `CLAUDE.md` changes only when a fact, convention, decision or gap changes.

Docs only; no code changed.

## Changed: the design documents now match the code (2026-10-11)

Audit item 38 (`docs/audit_2026-10-07.md`), the last open audit item. The design documents in `docs/` and `.antigravity/` described a system that differed from the code in dozens of places, not only the four the audit listed:
- token prefixes `tl_`/`tk_` and Argon2 hashing;
- Redis sessions and refresh tokens;
- a SQLite schema;
- `IN_REVIEW`;
- routes and npm scripts that don't exist, and libraries that aren't used;
- broken `file:///` links.

Decided with Elliot: correct every design doc against the code, except RFC 03's API contract (§1-4). That part gets a note saying it's the original design, because the API and MCP are about to be revisited.

Facts were checked against the code as each doc was written, including a schema dump from a fresh database built by the real migrations.

**What changed, document by document:**
- **RFC 04 (security):** rewritten to the code:
  - the 19 permission keys and six roles;
  - per-project evaluation with overrides, and the AdminGuard rules;
  - sessions, cookies and CSRF;
  - `tf_ci_` tokens, stored as a SHA-256 digest and capped by the issuer;
  - the real `audit_logs` schema and the actions actually written;
  - the threat model with its real mitigations (in-memory token buckets and lockouts, not Redis or Argon2);
  - verification pointing at the real test files.
- **RFC 03:** a note on §1-4. §5-9 rewritten:
  - batch-write patterns as built;
  - attachments, retention and webhooks marked not built;
  - the five import formats with their real mappings, limits, field mapping and duplicate rules;
  - authentication as built;
  - corrected sequence diagrams, and a status table.
- **RFC 02:**
  - real pane sizes, and the Spec/Execute/Reports modes;
  - the real hotkey table: `f`/`b` record at once, `Ctrl+Enter` re-records with notes and jumps to the next suite, no `e`, no defect modal;
  - permission gating as built, and the optimistic rollback (no store, queue or retry);
  - responsive layouts and the light theme marked not built;
  - the TREE and LIST focus zones are noted as unused.
- **RFC 01:**
  - **§3:** rebuilt from the real schema as a table-by-table data dictionary instead of hand-written DDL, adding the missing tables: users, `user_roles`, sessions, API tokens, report schedules, `last_email`.
  - **Conventions:** no CHECK constraints (values checked in code); mixed integer and boolean flags; UUIDv7 and v4 ids.
  - **Version pinning:** re-pinning on approve, and retired plan links.
  - **State machines:** corrected; results described as append-only rows, with no optimistic-concurrency versions.
- **Blueprint:** rewritten as a short overview that links to the RFCs instead of copying their schema, hotkeys and permission tables (the copies had drifted). Its requirement matrix now gives each requirement's real status.
- **Roadmap:** rewritten to record, per slice, what was planned, what was built (with real routes and modules), how it's verified (real test files), and what differs.
- **Requirements alignment** (`docs/00_...` and its `.antigravity` copy, now identical): the locked decisions kept, with "As built" notes. These cover the purge and attachments, unfrozen custom fields (decided 2026-10-01), hotkey scope, extra formats, and the duplicate toggle and progress bar.
- **Planning briefs** (`.antigravity/agents/*.md`): a note on each saying it records what was asked for, not what was built, and where to look. Old token prefixes and `BUILD_MANAGE` corrected.
- **`CLAUDE.md`:**
  - the doc map describes the updated docs;
  - the "design docs are stale" gap is replaced by the RFC 03 §1-4 note;
  - a new workflow rule: fix a design doc in the same change that makes it wrong.

Every item of the 2026-10-07 audit is now fixed. Docs only; no code changed.

## Removed the audit list; added the API & MCP roadmap (2026-10-11)

- **Audit list removed:** `docs/audit_2026-10-07.md` is deleted, since every item is fixed. Each fix has its own entry in this log, and "Audit item N" in older entries refers to that file, which is still in git history. One fix remains open from it, as a known gap in `CLAUDE.md`: plan and run changes write no audit entry.
- **New `docs/api_roadmap.md`:** where the API stands (what's good and what's weak, with concrete examples), what an OpenAPI spec and "try it" docs page are and how they'd fit Fastify, and seven next steps:
  1. consistency;
  2. versioning;
  3. the OpenAPI spec and docs page;
  4. paging;
  5. CI integration;
  6. MCP write tools;
  7. webhooks.

  Each step has a recommendation, open questions and a status line. The file also gives a recommended order and has a Decisions table.
- **`CLAUDE.md`:** points to it in the doc map and the workflow, in place of the audit file.

## Changed: database tables renamed to test runs and results (API consistency, stage 1 of 4) (2026-10-11)

The first stage of making the API consistent (`docs/api_roadmap.md` step 1).

**Decided with Elliot:**
- shallow addresses;
- short path names;
- rename in the database too;
- no aliases for the old addresses.

The decisions and the four stages are recorded in the roadmap's Decisions table. This stage renames the database and the code that talks to it; the API itself is unchanged until stage 3.

- **Migration `007_rename_runs_and_results`:**
  - `builds` → `test_runs`;
  - `executions` → `test_results`, with `build_id` → `test_run_id`, `execution_duration_ms` → `duration_ms` and `execution_timestamp` → `executed_at` (the names the batch API already used for those fields);
  - `execution_steps` → `test_step_results`, with `execution_id` → `test_result_id`;
  - their primary keys, foreign keys, unique constraint and indexes renamed to match.

  `down` reverses it all.
- **What isn't renamed:**
  - Audit-log rows that say "build" or "execution" stay as they are, since the table is append-only.
  - `execution_type` (manual/automated) and the permission keys `EXECUTE_RUN`/`EXECUTE_OVERWRITE` are a different concept and stay.
- **Code** (`packages/db`):
  - `BuildRepository` → `TestRunRepository` (`test_run.repository.ts`), `ExecutionRepository` → `TestResultRepository` (`test_result.repository.ts`), with their types and methods: `findByBuild` → `findByRun`, `getExecutionSteps` → `getStepResults`, `getExecutionStepsForExecutions` → `getStepResultsForResults`;
  - internal row fields: `test_result_id`, `executed_at`, `duration_ms`;
  - `blockedExecutionCount`/`blockedBuildCount` → `blockedResultCount`/`blockedRunCount`;
  - every query, the seeds and the comments.

  The server's queries, inserts (the single-result and batch routes), services and `packages/core`'s case-history input follow. Responses keep their current field names (`latest_execution_id`, the export file's `execution_timestamp`, ...) until stage 3.
- **Tests:**
  - `migrations.test.ts` +1: a database at 006 holding a run, a result and a step result migrates to 007 with everything under the new names. The foreign keys still hold, with their new names, and rolling back restores the old tables and data.
  - The 006 test is adjusted for the renamed table, and `execution_reporting.repository.test.ts` is renamed `test_result_reporting.repository.test.ts`.
- **Docs:** RFC 01's table dictionary and diagrams, the blueprint, RFC 03 §3.2 and CLAUDE.md use the new table names.

597/597 tests pass and typecheck is clean. Verified live against a production build on an in-memory database:
- the demo data loads;
- Spec and Execute modes load;
- a hotkey verdict records;
- Reports count it.

Not yet run against real PostgreSQL (the Docker images were removed); CI's PostgreSQL job covers it once pushed.

## Changed: one error format for the whole API (API consistency, stage 2 of 4) (2026-10-12)

Stage 2 of making the API consistent (`docs/api_roadmap.md` step 1). Errors came in two shapes:
- a plain `{ error, code }` from about 185 places in the server;
- problem details from the shared helpers in `errors.ts`.

Some routes even put a code in `error` and the message in `message`. The web app read messages in about 70 different ways (`data.error || data.detail || …`).

- **One format** (`apps/server/src/errors.ts`): every error is RFC 7807 problem details, sent as `application/problem+json`. The fields are `type`, `title` (the standard HTTP status name), `status`, `code`, `detail` (the human message), `instance` (the request path), `timestamp`, optional `invalid_params: [{ name, reason }]`, and extension fields such as `required_permission` (was camelCase `requiredPermission`), `project_ids` and `retry_after_seconds`.
- **The new `sendError(reply, status, detail, { code?, invalid_params?, ...extensions })`** sends it. `code` defaults from the status (`404` → `NOT_FOUND`, `403` → `FORBIDDEN`, …), and validators' `{ param, reason }` lists are normalized to `{ name, reason }` (`reportErrorParams`). `sendProblemDetails` and every `send*Error` helper now go through it.
- **Converted:**
  - All 186 old-format sends in 17 files, by a script that parses each error object. Where `error` held a code (`INVALID_PARAMS`, `SECRETS_KEY_REQUIRED`, …), it became `code`, and `message` became `detail`.
  - Case search and the report routes now return their validation problems as `invalid_params`.
  - The two hand-built 422s in the single-result route use the helper.
- **Server-wide:**
  - The global error handler answers Fastify's own errors (bad JSON, body too large) in the format with the standard code for the status, keeping Fastify's message.
  - Unexpected errors keep the generic message and `request_id`.
  - Unknown addresses get a problem-details 404, with or without a web build.
- **Kept as they are:**
  - The MCP endpoint's errors, which the JSON-RPC protocol defines.
  - The health check's 503 body.
  - A batch request's per-item results, which are data inside a normal response.
- **Web:**
  - New `apps/web/src/api/errors.ts` with `errorMessage(body)` (reads `detail`, then the old fields, so it also copes with anything unconverted) and `errorCode(body)`.
  - The ~70 message reads in 15 files use it. Four components already had a state variable named `errorMessage`, so they import it as `apiErrorMessage`.
  - The smoke test's fake API answers in the new format.
- **Stage 1 fix:** stage 1's rename script had also changed a field name in one error message (`'executions'` → `'test_results'`, in the batch route) and a test title. Both are restored.

New test: `apps/server/tests/api_conventions.test.ts` (8). It checks every kind of error for the full problem-details shape and that the old `error`/`message` fields are gone:
- 400: invalid body, bad JSON, ids from different projects with `project_ids`;
- 401, including an ended sign-in;
- 403, with `required_permission`;
- 404: an unknown item and an unknown address;
- 409;
- 422: a closed run;
- 400 with `invalid_params`;
- 413;
- 429, with `Retry-After`;
- 500, with a request id and no internals.

About 25 existing assertions moved from `error` to `detail` or `code`.

605/605 tests pass and typecheck is clean (incl. no unused code in `apps/web`). Verified live on a production build:
- a wrong password still shows the sign-in page's own message;
- creating a project with a taken prefix shows the server's message, "Prefix 'DEMO' is already used by another project".

## Changed: one address style, verbs and names across the API (API consistency, stage 3) (2026-10-12)

Stage 3 of `docs/api_roadmap.md` step 1, as planned with Elliot. Nothing outside Testify used the API, so the old addresses were changed outright, with no aliases.

- **Addresses:** lists and creation sit under the parent, and each item has its own address. The full route map is in `docs/api_roadmap.md`. Examples:
  - `/projects/:projectId/plans/:planId` became `/plans/:planId`; `.../plans/:planId/builds` became `/plans/:planId/runs`; a run is `/runs/:runId`.
  - `POST /executions` became `POST /runs/:runId/results` (the run id is no longer in the body); the CI batch route became `POST /runs/:runId/results/batch`, with the list under `results`.
  - Suites, cases and versions: `/projects/:id/suites`, `/suites/:id`, `/projects/:id/cases`, `/cases/:id`, `/cases/:id/versions` (new draft), `/cases/:id/versions/latest`, `/versions/:id` and its `/approve`, `/deprecate` and `/restore`.
  - Custom-field values: `/cases/:id/custom-fields[/:definitionId]`, the same under `/suites/:id`.
  - Plan membership of a whole suite: `POST`/`DELETE /plans/:id/suites/:suiteId/cases` (replacing `cascade` with an `action` in the body).
  - `spec-move` became `/projects/:id/move`. Imports moved under `/projects/:id/imports/...`, so `target_project_id` is gone. `exports/execution-results` became `exports/results`. API tokens are deleted at `/api-tokens/:id`, report schedules changed at `/report-schedules/:id`, and `admin/email-last` became `admin/last-email`.
  - `PUT /auth/credentials` became `PATCH /auth/me`, with snake_case fields `username`, `email`, `password`, `current_password`.
  - The single-result route moved out of `server.ts` into `routes/results.ts`.
- **Working out the project:** `resolveRequestProject` (`middleware/auth.ts`) now collects the project of every id the request names, in the path, query and JSON body, and stores it as `request.projectId`. A request naming ids from two projects gets `400 PROJECTS_DIFFER`; before, an explicit project id won and the other ids were only checked by some routes. Several tests that expected a 404 for "an id from another project" now expect this 400.
- **Verbs and status codes:**
  - Partial updates are `PATCH`. `PUT` stays only where the body replaces the whole thing: custom-field values, a user's override set, a report schedule and the email settings (the last two decided while converting, since a missing field in those bodies clears it).
  - Create answers 201 with the item wrapped in its name; update 200 the same way; delete 204 with no body. Newly wrapped: adding a case to a plan (`{ plan_case }`), changing a user's status (`{ user }`), and a password reset (`{ user, sessions_ended, temporary_password? }`).
  - Removing a whole suite from a plan still answers 200, with the counts the web app shows.
  - "Delete anyway" is always `?force=true`.
- **Names:** ids are named after their database columns everywhere (`test_plan_id`, `test_run_id`, `test_case_id`, `test_suite_id`, `test_plan_case_id`, `test_case_version_id`, `test_result_id`), including report parameters, case-search bodies and export scopes. No response says "build" or "execution" any more:
  - the Execute queue returns `runs` and `latest_test_result_id`;
  - a recorded result returns `{ result, run_status }`;
  - the case-history report returns `results` (`test_result_id`) and `total_results`;
  - batch per-item results use `detail` and `code`;
  - "in use" errors count `results` and `runs`, and name `test_plan_id` etc. in `invalid_params`;
  - error codes `RUN_CLOSED`, `RUN_IN_USE`; new audit rows `RESULT_RECORDED`, `RESULTS_BATCH_RECORDED`, `RUN_AUTO_CLOSED` (old rows keep their names; auto-close accepts both).
  - The CI runner's own `runner_info.run_id` (the CI system's run id) keeps its name; an earlier rename had wrongly changed it in a test.
- **Migration `008_rename_report_schedule_fields`** rewrites `plan_id` to `test_plan_id` inside stored report schedule sections (unreadable JSON is left alone); `down` reverses it.
- **Server internals:** `build*` variables in routes and services became `run*`, and comments naming old addresses were updated.
- **Web:**
  - New `apps/web/src/api/routes.ts` holds every API address as a function (`api.planRuns(planId)`, `api.run(runId, force)`, ...), with `withQuery` for query strings. All ~80 `fetch` calls use it.
  - The app's types use the API names (`test_plan_case_id`, `test_case_id`, `latest_test_result_id`, `workspace.run`).
  - The Export dialog says "Run" instead of "Build".
  - Removing a whole suite from a plan is a `DELETE` with no body.
- **Demo script** (`apps/server/scripts/report-demo.ts`) uses the new addresses.

Tests:
- Every server test moved to the new addresses and fields (a script did most of it, then the rest by hand). The import test for "no project given" was removed, since the project is now part of the address.
- `api_conventions.test.ts` gained 4 tests: creates answer 201 with a wrapped item and deletes 204 with no body, across ten kinds of item; partial updates are `PATCH` and the old `PUT` is gone; no field in nine kinds of response is called build or execution; fifteen old addresses answer 404.
- `migrations.test.ts` +1 for 008, including rollback.
- The web smoke test's fake API uses the new addresses and checks that a recorded result no longer sends `build_id`.

609 tests pass and typecheck is clean. Verified on a production build in a separate origin, with the demo data loaded: Spec mode loads; removing a suite with results from the plan asks first and then removes it, and adding it back works; Edit, adding a step, and Approve; recording a result with `p`; Close Run and Open Run; creating and deleting a plan and a run; the Reports overview, run summary and case history; and in the Admin Panel adding a user, disabling them and resetting their password. MCP `list_plans_and_runs` works with a token, and `POST /api/v1/executions` now answers 404.

Still to do (stage 4): RFC 03 §1-4 and `docs/reports_api_and_mcp.md` still show the old addresses.

## Docs: RFC 03 now describes the API as built (API consistency, stage 4) (2026-10-12)

The last stage of `docs/api_roadmap.md` step 1, which is now Done.

- **`docs/rfc_03_api_and_xml_contracts.md` §1-4 rewritten.** They used to be the original design (cursor paging, `/test-suites`, `/builds`, `/executions`, an OpenAPI router), with a note saying none of it was built. They now describe the API as it works:
  - §1: who uses the API, and the conventions: addresses, verbs, status codes, bodies, id names, how the project is worked out from the ids, authentication, paging (none yet, except case history), validation.
  - §2: the full route map, plus two examples (creating a case, recording one result). It's the one place the map is kept; the roadmap links to it instead of repeating it.
  - §3: the CI batch request and response as they really are (`results`, `test_result_id`, per-item `code`/`detail`/`invalid_params`, `run_status`, 207 vs. 201, `all_or_nothing`).
  - §4: the problem-details format field by field, the closed-run example, and the error codes by status.
  - §5-9: import, rate-limit, webhook and diagram addresses updated; the summary table marks the conventions and error format as built.
  - Checked by script: every route registered in `apps/server/src/routes/` appears in the §2 map.
- **`docs/reports_api_and_mcp.md`:** report parameters are `test_run_id`, `test_plan_id`, `test_case_id`; case history returns `results`; the CI and schedule addresses are the new ones; schedule sections use `test_plan_id`; an id from another project is `400 PROJECTS_DIFFER`.
- **Other docs:** RFC 01 (table names, `RUN_CLOSED`, the batch address), RFC 02 (the result address), RFC 04 (token and result addresses, `PATCH` for roles, new audit action names with the old ones noted), the blueprint, the slices roadmap, `00_requirements_alignment.md` (both copies; "as built" notes beside the original codes and dry-run address), and the README (new CI address and a pointer to the API reference). The `.antigravity/agents/` briefs were left alone: they record what was asked for.
- **`docs/api_roadmap.md`:** step 1 marked Done; "Where the API stands" updated (consistent now; documented by hand; still no OpenAPI spec or paging).
- **`CLAUDE.md` / `AGENTS.md`:** the route conventions point to RFC 03 §1-4 (to be kept current when a route changes); the known gap about RFC 03 is removed.
- **Code:** two report-parameter descriptions in the catalog said "executions"/"executed" (`case_history.limit`, `test_health.stale_days`); they now say "results".

609 tests pass and typecheck is clean.

## Added: an OpenAPI spec and a docs page at /docs (API roadmap step 3, stage 1) (2026-10-12)

The first stage of `docs/api_roadmap.md` step 3. Decided with Elliot: Swagger UI for the page (it serves all its files from Testify, so it works without internet access), and the page and spec open to anyone (they describe the API, not data). New packages, installed with his OK: `@fastify/swagger` 9 and `@fastify/swagger-ui` 5 (about 3.4 MB); `ajv`, already installed as a Fastify dependency, became a direct dependency of `apps/server`.

- **The page:** Swagger UI at `/docs` titled "Testify API", without the Swagger top bar; the spec at `/docs/json` and `/docs/yaml` (OpenAPI 3.1). "Try it out" sends real requests: with the browser's session cookie (the page adds the `X-Testify-Client: web` header that cookie changes need), or with a token under "Authorize". The spec's introduction explains the three ways to authenticate and the API conventions. Routes without a schema yet are left out.
- **Where the schemas live:** `apps/server/src/openapi/`:
  - `index.ts`: registers the spec, the page, request validation and the test-time response check.
  - `schemas.ts`: shared schemas (`Problem`, `User`, `Project`, `Plan`, `Run`, `RecordedResult`) that become `#/components/schemas/...`, and helpers for wrapped items, lists, error responses, `?force=true` and `handlerValidated`.
  - `areas/auth.ts`, `areas/projects.ts`: the route schemas for this stage.
- **Documented in this stage (18 routes):** sign-in (login, logout, `GET`/`PATCH /auth/me`), projects, plans, runs, recording one result, and CI batches. Each has a summary, a description (permission needed, what `force` does, which errors to expect), its parameters and body, and every response.
- **Requests are validated against the schemas.** Bodies are taken exactly as sent (a number isn't accepted for a string); query strings and path parameters are coerced, since they're always text. A mismatch answers `400 INVALID_REQUEST` with `invalid_params` naming each field in plain words ("name is required", "status must be one of: ACTIVE, LOCKED, ARCHIVED"); the global error handler formats it. The single-result and batch routes keep their own checks (codes `INVALID_RESULT`, `UNKNOWN_STEP`...), so their body schemas are documentation only (`handlerValidated`). Validation runs before the sign-in check, so a malformed request without a sign-in gets 400 rather than 401.
- **Responses are never changed by schemas:** they're serialized with plain `JSON.stringify`, so a schema can't drop a field.
- **Tests keep the spec honest:** `createServer({ checkResponses })`, on whenever `NODE_ENV=test`, checks every JSON response against its route's schema, counting undocumented fields as mismatches. A mismatch answers 500 and prints `[openapi] <route> <status>: response doesn't match the spec: <field> <reason>`, so every existing server test is now also a contract test. An error status a route doesn't list is checked against the general `Problem` shape. The whole suite passes with no mismatch.
- **Production:** the bundled server serves the page's files from `node_modules`; the production-build test now checks `/docs`, a Swagger UI file and `/docs/json`.

New tests: `apps/server/tests/openapi.test.ts` (4): the page and spec need no sign-in, and the page sends the CSRF header; the spec is OpenAPI 3.1, every `$ref` resolves, every operation has a summary, a tag and a success response, the 18 routes are all there, and login needs no credential; a malformed request gets `INVALID_REQUEST` naming each field (no body coercion), while the results route keeps `INVALID_RESULT`; a route whose response doesn't match its schema fails with the field named. `production_build.test.ts` +3 assertions.

613 tests pass and typecheck is clean. Verified on a production build in a separate origin: the docs page loads with the demo data present; signed in through the web app, "Try it out" on `GET /api/v1/projects` returned 200 and on `POST /api/v1/projects` created a project (201) through the session cookie; the demo script (which uses the batch route) ran unchanged.

## Docs: recorded the API-token admin-route gap and a "missing reads" step (2026-10-12)

Found while answering Elliot's question about whether the API is enough for automation; nothing in the code changed.

- **API tokens on global admin routes.** A token's project binding is only checked when the request names a project, and the admin routes don't. A probe with a token made for one project holding `USER_MANAGE` and `CUSTOM_FIELD_MANAGE` could list every user, read the whole Security Audit Log, create a No Access user (the admin guard stopped anything more) and create a global custom field. Since a token's ceiling is its issuer's permissions in that project, someone who is an admin in one project only can make such a token. Recorded as "Fix first" in `docs/api_roadmap.md`, with a gap note in RFC 04 §4.2 (which said the binding was checked for every route) and in CLAUDE.md's known gaps.
- **Step 8, "Fill the read gaps":** single items by id, a run's results, readable ids (SHOP-12), version history, and changing one report-schedule recipient.
- **Step 3:** a note to list each field's allowed values in its description, since Swagger UI's "Example Value" view shows only one.
- **Recommended order:** the token fix, then step 3, then steps 8 and 4 together.

## Fixed: API tokens could use the system-wide admin routes (2026-10-12)

The "Fix first" item recorded earlier the same day in `docs/api_roadmap.md`. A token's project binding was only checked when the request named a project, and the admin routes don't, so a token holding an admin permission worked system-wide: it could list every user, read the whole Security Audit Log, create users and create global custom fields. Since a token's ceiling is its issuer's permissions in that project, someone who is an admin in one project only could make such a token. Decided with Elliot: fix both ways.

- **Tokens are refused on routes outside a project** (`tokenMayUseRoute`, checked in `authenticateApiToken`, `apps/server/src/middleware/auth.ts`). A route counts as inside a project when its address has a project item parameter (`:projectId`, `:planId`, `:runId`, `:caseId`, `:suiteId`, `:versionId`, `:scheduleId`, `:tokenId`). Every other route refuses tokens with `403 TOKEN_NOT_ALLOWED` ("Sign in as a user to use it"), except three that stay inside the token's project anyway: `GET /api/v1/auth/me`, `GET /api/v1/projects` (lists only its own project) and `POST /mcp` (checks each tool call). This is deny by default, so a route of this kind added later is closed to tokens automatically. Now refused: all of `/api/v1/admin/...`, `POST /api/v1/projects` and `PATCH /api/v1/auth/me`. An unknown id on a route inside a project still answers 404.
- **Permissions a token can never hold:** new `TOKEN_EXCLUDED_PERMISSIONS` and `isTokenGrantable` (`packages/core/src/rbac/registry.ts`), each permission with the reason:
  - `SYSTEM_ADMIN` (as before);
  - `USER_MANAGE`, `CUSTOM_FIELD_MANAGE`, `PROJECT_CREATE`: their routes reach the whole system;
  - `API_TOKEN_MANAGE`: tokens made by a token would never work, because their issuer isn't a user.
  Creating a token with one is `400 CAPABILITY_NOT_GRANTABLE`, with the reason in `invalid_params`. The API Tokens tab no longer offers them (the server leaves them out of `issuer_capability_ceiling`) and says why in one line under "Capabilities". Existing tokens lose them on every use: `apiTokenIssuerAccess` drops them, so `effective_capabilities` shows them struck through.
- **Smaller fixes:** `TOKEN_PROJECT_MISMATCH` named a field that no longer exists (`target_project_id`); it's now `project_id`. The spec's 403 descriptions, `POST /projects` and `PATCH /auth/me` mention `TOKEN_NOT_ALLOWED`.
- **Docs:** RFC 04 §4.2 points 3 and 5 rewritten (and the gap note removed), RFC 03 error codes and §7.1, `reports_api_and_mcp.md`, CLAUDE.md (auth rules; the known gap removed), and the roadmap (done).

New tests: `apps/server/tests/api_token_scope.test.ts` (4):
- which route addresses count as inside a project;
- every excluded permission is refused with its reason, and none appears in the grantable list;
- a token gets `TOKEN_NOT_ALLOWED` on eleven system-wide routes and changes nothing there (no user, custom field or project created), while still working on `/auth/me`, `GET /projects`, its project's routes and `/mcp`, with an unknown id still 404;
- a token stored with `API_TOKEN_MANAGE` and `USER_MANAGE` (as if made before this change) is left with only `SPEC_VIEW`.

`api_tokens.test.ts`: the "capability the Test Lead lacks" example is now `PROJECT_DELETE`, since `USER_MANAGE` is refused earlier for a different reason.

## Added: the specification and plans to the OpenAPI spec (API roadmap step 3, stage 2) (2026-10-12)

- **27 more routes on `/docs`** (45 in all), in four new groups (Specification, Versions, Custom field values, Search) and the existing Plans group:
  - the spec tree, suites, cases and moving them;
  - versions (latest, new draft, edit, approve, deprecate, restore);
  - custom-field values on cases and suites;
  - search and its field catalog;
  - plan membership (one case or a whole suite) and the Execute queue (`GET /plans/{planId}/cases`).
  Each says what permission it needs, what each field means and which errors to expect. New shared schemas: `Suite`, `SuiteNode` (the recursive tree with case counts), `TestCase`, `Step`, `Version`, `PlanCase`, `CustomFieldDefinition`, `CustomFieldValue` (`apps/server/src/openapi/areas/spec.ts`, `schemas.ts`).
- **Allowed values in descriptions.** Elliot noticed that Swagger UI's "Example Value" view shows only one value (`"verdict": "PASSED"`). Every field limited to a set of values now lists them in its description too ("One of: PASSED, FAILED, …"), stage 1's fields included, through a new `oneOf()` helper. The value lists (`VERDICTS`, `PRIORITIES`, ...) are shared constants.
- **Request validation:** these routes check their bodies themselves with specific codes (`INVALID_NAME`, `INVALID_STEPS`, `INVALID_FILTER`, `INVALID_FIELD_VALUE`), so their body schemas are documentation only (`handlerValidated`). Adding a case to a plan (`{ test_case_id }`) and the query strings are enforced.
- **Fixed while documenting:**
  - A case's `priority` and `execution_type` were stored exactly as sent (any text). Creating or changing a case now accepts only `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` and `MANUAL`, `AUTOMATED` (the values the app, the filters and the importers use). Anything else is `400 INVALID_REQUEST` naming the field. Existing values aren't touched.
  - Adding a whole suite to a plan listed skipped cases with `case_id`; it's now `test_case_id`, like every other id. (The web app only counts them.)
  - Deprecate and restore named `version_id` in `invalid_params`; now `test_case_version_id`.
- No response in the whole test suite disagrees with the spec, so the new schemas match what the server actually sends.

Tests: `apps/server/tests/openapi.test.ts` +2 (the 45 routes are all in the spec; `verdict` and `priority` list their values in the description; an unknown priority or execution type is refused on create and change, and a known one accepted). 619 tests pass and typecheck is clean. Verified on a production build with the demo data: the docs page shows the new groups.

## Added: every remaining route to the OpenAPI spec (API roadmap step 3, stage 3) (2026-10-12)

- **39 more routes on `/docs`** (84 in all, every route the server has), in ten new groups:
  - Reports (the catalog, and running a report, with each report's parameters listed);
  - Report email (sending now, preview, schedules and send-now);
  - Import (preview and import, as a multipart upload or JSON, and the fields an import can map to);
  - Export (definitions or a run's results, as JSON or CSV downloads);
  - API tokens;
  - Admin: users and roles (users, status, roles, project roles, password resets, permission overrides, the permission list), Admin: custom fields, Admin: email, Admin: audit log;
  - Operations (the health check, and `/mcp` described as JSON-RPC).
  New shared schemas: `AdminUser`, `PermissionOverride`, `Role`, `ApiToken`, `ReportSchedule`, `ScheduleSection`, `EmailSettings`, `ImportPreviewNode` (`apps/server/src/openapi/areas/admin.ts`, `other.ts`).
- **Nothing can be left out by accident:** the OpenAPI setup records every route as it's registered (`app.openApiRoutes`), and `openapi.test.ts` fails if any `/api` or `/mcp` route isn't in the spec. Only `GET` and `DELETE /mcp`, which just answer 405, are hidden on purpose.
- **Report outputs are described only at the top level** (`report`, `generated_at`, `project`); each report's full shape is in the catalog and `reports_api_and_mcp.md`. Recorded in the roadmap's Decisions table as a possible follow-up.
- **Request validation:** bodies are enforced where the route has no checks of its own (creating a user, a user's status and roles, roles, overrides). Routes with their own specific checks keep them (`handlerValidated`): custom field definitions, email settings, tokens, reports, report email, import, export.
- **Fixed while documenting:** creating a user whose username or email was already taken answered a generic 500 (the database's duplicate error). It's now `409 USER_EXISTS` ("That username or email is already used by another user"), added to RFC 03's error codes.
- **Docs:** the RFC 03 header and summary, the blueprint and the README say every route is on `/docs`; CLAUDE.md's "not built" now names only the report-output schemas; roadmap stage 3 done.

Tests: `openapi.test.ts` +2 (every registered `/api` and `/mcp` route is in the spec, with exactly two hidden, 84 operations, and the import's two body types; a taken username or email gets 409 three ways). The whole suite's responses still match the spec. 621 tests pass and typecheck is clean. Verified on a production build with the demo data: the page shows all 18 groups with the report ids and parameters listed, and a multipart import preview through the new schema works.

## Added: a getting-started guide for the API (API roadmap step 3, stage 4) (2026-10-12)

The last stage of step 3, which is now Done.

- **New `docs/api_getting_started.md`**, from nothing to a CI pipeline that records its results:
  1. what you need;
  2. making an API token, with which capabilities each job needs;
  3. the first call;
  4. finding the ids you need;
  5. creating or reusing a run for each build, sending results, checking what was saved (201 vs. 207, the reasons a result is refused, `all_or_nothing`), and a GitHub Actions step;
  6. reading results back (a Markdown run summary for a PR comment, the queue, case history, test health, exports);
  7. errors, with the codes you're most likely to meet;
  8. limits;
  9. going further (generated clients from `/docs/json`, MCP).
- **Every command was run** against a production build with the demo data, and the outputs shown are real ones. Running the GitHub Actions step's script locally caught a bug in the draft: it treated a 207 (some results refused) as success, because 207 is below 300. It now requires 201.
- **The top of `/docs`** has a four-step "Getting started" (make a token and Authorize, first calls, create a run and send results, read the summary back) and names the full guide.
- **Batch error wording:** an all-or-nothing batch that's refused said "Batch execution failed in atomic mode: item at index 2: ..."; it now says "Nothing was recorded (all_or_nothing): results[2]: ...", naming the field the way `invalid_params` does.
- **Links:** the README, RFC 03, `reports_api_and_mcp.md` and CLAUDE.md's doc map point to the guide. In the roadmap, step 3 is Done and the "mostly undocumented" weakness is struck through.

621 tests pass and typecheck is clean (no test asserted the old batch wording).

## Added: reading single items, version history, and readable case ids everywhere (API roadmap steps 8 and 4, part 1) (2026-10-12)

Steps 8 ("fill the read gaps") and 4 (paging) are being done together, in three commits. Decided with Elliot:
- readable case ids work everywhere a case id does, not only through a lookup route;
- paging only for lists that grow;
- bulk changes become their own roadmap step.

This is the first commit.

- **Single items by id** (7 new routes, all on `/docs`):
  - `GET /projects/{id}` (with the caller's `permissions` there), `GET /plans/{id}`, `GET /runs/{id}`: for anyone who can view or execute in the project;
  - `GET /suites/{id}`, `GET /cases/{id}` (the case and its latest version with steps), `GET /cases/{id}/versions` (every version, newest first, with steps; new `TestCaseVersionRepository.findAllForCase`) and `GET /versions/{id}`: need `SPEC_VIEW`.
- **Readable case ids everywhere** (`apps/server/src/caseRefs.ts`):
  - Wherever a case id is taken (the `:caseId` path parameter, `test_case_id` in the query or body, `case_ids` in a body), the readable id works too: `GET /cases/SHOP-12`, `DELETE /plans/{id}/cases/SHOP-12`, `{"test_case_id": "SHOP-12"}`, a move's `case_ids`, the `case_history` report.
  - `authenticateRequest` swaps them for internal ids once the caller is identified, so routes only see internal ids, and nothing about readable ids is revealed before sign-in.
  - Project resolution understands them, so permissions are checked in the right project.
- **Shared readable ids:** imported cases keep the ids from their file, so two projects can share one (normally they can't, since ids start with the project's unique prefix). Then the request's project decides: the project its other ids name, or an API token's own project. Without one, the answer is `400 AMBIGUOUS_CASE_ID` naming the field. A value matching nothing is left alone, so the route answers its usual 404.
- **Migration `009_index_case_external_id`:** an index on `test_cases.external_id`, since lookups by readable id don't know the project.
- **Docs:** RFC 03's conventions, route map and error codes; the roadmap (status and four decisions); CLAUDE.md.

Tests:
- `apps/server/tests/api_reads.test.ts` (4):
  - every new read, with 404s for unknown ids;
  - readable ids on the case routes, plan membership (path and body), a move and a report;
  - a readable id shared by two projects: refused alone, settled by a plan or by an API token's project, never mentioned without a sign-in;
  - a token of another project gets `TOKEN_PROJECT_MISMATCH` on all five items, readable id included.
- `migrations.test.ts` +1 (009 and its rollback). `openapi.test.ts` now expects 91 routes.

626 tests pass and typecheck is clean.

## Added: paged lists of a project's cases, a run's results and the audit log (API roadmap steps 8 and 4, part 2) (2026-10-12)

Scripts could only read a run's results through the Execute queue (latest verdict only), the reports or an export, and could only list cases by loading the whole spec tree. The audit log stopped at the latest 100 entries. Elliot chose paging only for the lists that grow; short lists stay whole and the web app is unchanged.

- **Paging convention:** `limit` (a default and a maximum per list) and `cursor` in; `next_cursor` out, null on the last page. Cursors are keyset positions (time and id), so a page never skips or repeats an item when new ones arrive. A cursor the server didn't give out gets `400 INVALID_CURSOR`, including on the case-history report, which used to ignore it.
  - `packages/db/src/paging.ts`: `encodeCursor`, `decodeCursor`, `toPage` (moved out of the result repository, now shared).
  - `apps/server/src/paging.ts`: `readPage` (reads `limit` and `cursor`, answers the 400) and `commaList`.
- **`GET /api/v1/projects/{projectId}/cases`** (`SPEC_VIEW`): every case, oldest first, 100 a page (at most 500), each with a summary of its latest version. Filters: `external_id` (comma list), `test_suite_id` with `include_sub_suites`, `version_status`, `priority`.
- **`GET /api/v1/runs/{runId}/results`** (`SPEC_VIEW` or `EXECUTE_RUN`): every result in the run, newest first, 100 a page (at most 1,000), with its case, version, duration, notes, failure message, stack trace, environment, runner, source, who recorded it (`tested_by`) and step results. Filters: `verdict` (comma list), `test_case_id` (readable ids work), `source` (UI or API), `latest_only` (each case's latest result, what reports count).
- **`GET /api/v1/results/{resultId}`**: one result in the same shape. Project resolution and the API-token route check now know `:resultId`.
- **`GET /api/v1/admin/audit-logs`** is paged (100, at most 500) and filters by `action` (comma list; any action, not only the security ones), `actor_id` and `since`. The Admin Panel reads the first page as before.
- **Shared:** `services/actorNames.ts` (user and token names) is used by the reports and the result list. A `RunResult` schema in the OpenAPI spec.
- **Docs:** RFC 03 (paging convention, route map, `INVALID_CURSOR`), the roadmap (step 4 done, step 8 parts 1-2; also removed four Decisions rows that the last commit had added twice), CLAUDE.md/AGENTS.md.

Tests:
- `apps/server/tests/api_lists.test.ts` (4):
  - cases: four pages of 3 cover all 10 exactly once; each filter; a bad status, limit and cursor;
  - results: four pages of 1; UI and CI fields; each filter and `latest_only`; one result by id; 404s; a token reads its own project's results and is refused another's;
  - audit log: pages of 2, newest first; `action`, `actor_id`, `since`; a bad `since` and cursor;
  - the case-history report refuses a made-up cursor.
- `openapi.test.ts` now expects 94 routes; the response check covers every new response.

## Added: adding and removing one report-email recipient; steps 8 and 4 done (API roadmap steps 8 and 4, part 3) (2026-10-12)

Changing who gets a scheduled report meant resending the whole schedule with `PUT`. Now one address can be added or removed on its own.

- **`POST /api/v1/report-schedules/{scheduleId}/recipients`** with `{ "email": "..." }` (`REPORT_EMAIL`): adds it, lower-cased, and answers 200 with the schedule. Adding an address already there changes nothing and writes no audit row. More than 50 recipients, or anything other than one address, is a `400` naming the field.
- **`DELETE /api/v1/report-schedules/{scheduleId}/recipients/{email}`**: removes it (any letter case) and answers 204. An address that isn't a recipient gets 404. The last recipient can't be removed (`409 LAST_RECIPIENT`): add another first, or delete the schedule.
- Both write a `REPORT_SCHEDULE_UPDATED` audit row (name, recipient count, which change; no addresses, as before). The change happens under a row lock (`ReportScheduleRepository.changeRecipients`), so two changes at once can't lose one. Nothing else about the schedule changes, including when it next goes out.
- **Fix to part 2:** a run's result list now orders by `executed_at`, then `created_at`, then id. Results from one CI batch share `executed_at`, and the random id put them in no particular order, so a case sent twice in one batch could list its earlier result as the newer one, unlike `latest_only` and the reports. The cursor carries the second time (`<ts>|<ts2>|<id>`; `decodeCursor` reads both forms). `api_lists.test.ts` now checks the order.
- **Decided with Elliot:** bulk changes (e.g. deprecating many cases at once) are their own roadmap step, step 9.
- **Docs:**
  - the getting-started guide: readable ids anywhere, one case by readable id, the case list, a paging loop, and a run's results;
  - RFC 03's route map and `LAST_RECIPIENT`;
  - reports_api_and_mcp.md's report-email table;
  - the roadmap: steps 8 and 4 Done, new step 9, the recommended order, the endpoint count, and a decision on the recipient routes.

Tests: `report_email.test.ts` +1, covering adding (letter case, spaces, adding twice), a bad address, removing, removing an unknown address, the last recipient, an unknown schedule, and that the rest of the schedule is untouched. `openapi.test.ts` now expects 96 routes.

631 tests pass and typecheck is clean. Checked live on a production build: case-list paging and a bad cursor, the paged audit log, a run's results (filters, latest_only, one result, three results from one batch paged in order), and adding and removing recipients down to the last; `/docs/json` lists 96 operations.

## Added: CI integration: JUnit XML uploads, runs by name, CI examples (API roadmap step 5) (2026-10-12)

Sending results from CI meant converting the test runner's output to Testify's JSON, and looking up or creating the run with a jq script first. Now a build uploads the JUnit XML report its tests already write, in one `curl`.

**Decided with Elliot:**
- The server takes the JUnit file itself. There's no command-line uploader to install.
- A test matches a case by readable id first, otherwise by suite and title. Unmatched tests are reported, not created.
- One call creates or reuses the build's run by name.
- The guide has examples for GitHub Actions, GitLab CI, Jenkins and Azure DevOps.
- **CI results never auto-close a run** (asked after the live check below). `close_run=true` closes it on purpose. Manual results still auto-close, once.

**What changed:**
- **`POST /api/v1/runs/{runId}/results/junit`** (`EXECUTE_RUN`):
  - The body is the JUnit file, any content type, up to 20,000 tests and 50 MB. It's parsed by `parseJUnitResults` (new, `packages/core/src/ingestion/junitResults.ts`).
  - Verdicts: failure and error are FAILED (an error gets a note), skipped is SKIPPED (its message as the note), everything else PASSED. Surefire's `flakyFailure`/`rerunFailure` are ignored.
  - `time` becomes the duration; the failure message and text become `failure_message` and `stack_trace`.
  - Matching: a `testify_id` property, or a readable id in the test's name (`SHOP-101 …`, `[SHOP-101] …`), else the suite a JUnit import would have created (the last part of `classname`) plus the title.
  - Query: `environment`, `ci_name`, `ci_run_id`, `ci_job_name`, `ci_url`, `commit_sha`, `all_or_nothing`, `close_run`.
  - The response is the batch response, with each item's `test_name`. `400 INVALID_JUNIT` for anything unusable.
- **Runs by name:** `POST /api/v1/plans/{planId}/results/junit?run_name=` and `POST /api/v1/plans/{planId}/results/batch?run_name=` record into the plan's run with that name (`services/runByName.ts`).
  - Creating the run needs `RUN_MANAGE`; reusing it needs only `EXECUTE_RUN`.
  - Concurrent requests end up with one run (`ON CONFLICT DO NOTHING`).
  - The response adds `run: { id, name, created }`.
  - Nothing is created for a locked plan or an unusable request.
- **CI results don't auto-close runs:**
  - **Found live:** with an empty plan, the first upload linked its cases, filled the plan and closed the run. A re-run of the job, or the build's next file (Surefire writes one per class), then got `422 RUN_CLOSED`. The JSON batch already behaved this way.
  - **Now:** batches and JUnit uploads leave the run open. `close_run=true` (needs `RUN_MANAGE`) closes it after recording, and `run_status` says which.
  - **Unchanged:** results recorded one at a time (the web app) still auto-close the run the first time every case has a result.
- **Shared batch core:** the JSON batch's logic moved from `routes/batchExecution.ts` into `services/batchResults.ts` (`recordResultsBatch`), which all four routes use.
  - Cases of the project that aren't in the plan yet are now looked up in a few queries for the whole batch, not one query per item (a JUnit file can name thousands of untracked tests).
  - When several match by title, the one in the named suite is preferred.
  - The batch route now checks `EXECUTE_RUN` with `requirePermission`, like other routes.
- **Docs:**
  - `api_getting_started.md` §5 is rewritten around the JUnit upload: matching, "import the JUnit file once", reading the response, examples for the four CI systems, and JSON as the alternative.
  - RFC 03: route map, §3 intro, new §3.3 (JUnit) and §3.4 (runs by name, no auto-close for CI), `INVALID_JUNIT`, limits.
  - RFC 01's auto-close rule and RFC 04's `RUN_MANAGE` row.
  - Blueprint, README, reports_api_and_mcp.md.
  - Roadmap: step 5 Done, five decisions, the endpoint count.
  - CLAUDE.md/AGENTS.md: results, layout, decisions.

Tests:
- `packages/core/tests/junitResults.test.ts` (5):
  - outcomes, durations, messages and stack traces;
  - nested suites, test properties and reruns;
  - refusing non-JUnit input;
  - readable ids in names and properties;
  - suite names.
- `apps/server/tests/junit_results.test.ts` (6):
  - matching by name, property, and suite and title, with an unmatched test, every stored field, and all-or-nothing;
  - unusable files, and any content type;
  - runs by name: create, reuse, three parallel uploads ending in one run, a token without `RUN_MANAGE`, a missing `run_name`, a closed run;
  - no auto-close across two files and a re-run; `close_run` and its permission;
  - the JSON batch by run name, where an empty batch creates no run;
  - a JUnit file imported as cases matches the same file uploaded as results.
- `openapi.test.ts` now expects 99 routes.

Verified live on a production build:
- Imported a pytest-style JUnit file.
- Ran the guide's GitHub Actions script twice for one build: 207 listing the untracked test, the same run reused, and it stayed open.
- Ran a Jenkins-style loop over two Surefire-style files into one new run, with `close_run` on the last: stored verdicts, durations and CI links, and the run closed.
- `/docs/json` shows `application/xml` bodies.
- The guide's four YAML/Groovy examples parse, and their shell passes `bash -n`.

## Added: bulk changes and MCP write tools (API roadmap steps 9 and 6) (2026-10-12)

Scripts had to loop to change many cases, and agents could only read. Done together, since what agents are typically asked to do ("deprecate these 30 cases", "add everything for checkout to the plan") is a bulk change.

**Decided with Elliot:**
- Steps 9 and 6 are done together.
- Agents get: create suites and cases, edit cases (one or many), create runs, record results, add and remove plan cases. They get no tools to approve, deprecate, restore or delete.
- Cases an agent creates always start as DRAFT, even with `SPEC_AUTO_APPROVE`, for a person to approve.

**Bulk changes (step 9):**
- **`POST /api/v1/projects/{projectId}/cases/bulk`**, with up to 500 `case_ids` (readable ids work):
  - `update`: `changes` sets `priority`, `execution_type`, `test_suite_id` (moves them) and `custom_fields` (by id, name or label; null clears). Needs `SPEC_EDIT`, and `PLAN_MANAGE` for custom fields, as in the single routes.
  - `approve`, `deprecate`, `restore`: act on each case's latest version. Needs `SPEC_APPROVE`.
- **`POST /api/v1/plans/{planId}/cases/bulk`**: `add` or `remove`. A case with results is refused (`CASE_HAS_RESULTS`) unless `retire_if_has_results` is true. Needs `PLAN_MANAGE`.
- **How it works:** each case goes through its single-item route in-process (`innerRequest` in the new `apps/server/src/internalRequests.ts`), as the caller. Rules, errors and audit rows are therefore exactly the single routes'. The answer is 200 or 207, with `bulk_results`: a summary, and per case its `status`, `code` and `detail`.
  - **Refused up front:** a repeated case, nothing to change, an unknown custom field (`400 UNKNOWN_FIELD`), a missing permission (403), a locked plan.
  - **Other projects:** a case from another project is "not found" here.
  - **No all-or-nothing mode:** each case is its own change, as one at a time.
  - **Rate limits:** in-process requests carry a per-process secret header, so they aren't counted again against a token's rate limit.

**MCP write tools (step 6), `apps/server/src/mcp/writeTools.ts`:**
- **The tools:**
  - `create_suite`, `create_case` (always DRAFT).
  - `update_case`: unversioned fields at once; summary, preconditions and steps on the DRAFT, where an approved case first gets a new DRAFT version and a deprecated one is refused; custom fields.
  - `update_cases`, via the bulk route.
  - `create_run`, `record_results` (via the CI batch, up to 500).
  - `update_plan_cases`, via the bulk plan route.
  - Also a read tool, `list_suites` (the tree with paths and case counts).
- **They act as the caller:** each one calls the REST routes with the caller's credential. An API token is offered only the tools its capabilities allow. Tools carry `readOnlyHint: false`, and `destructiveHint` for `update_plan_cases`. Ids from another project are refused.
- **Audit:**
  - Changes keep their usual audit rows, with "(via Testify MCP)" added to the User-Agent.
  - Every write-tool call (success or error) writes an `MCP_WRITE` row, which is in the Admin Panel's Security Audit Log.
- **The server's instructions to agents** describe the write tools and the DRAFT rule, and ask the agent to tell the user what it created.

**Fixed along the way:** audit rows for spec edits (`CASE_CREATED`, `CASE_UPDATED`, versions, moves...), plan membership (`PLAN_CASE_ADDED`/`REMOVED`/`RETIRED`/cascades) and single results (`RESULT_RECORDED`) said `actor_type: USER` even when an API token made the change. They now use `actorType()` (new, `audit.ts`), like projects, exports and imports already did. Found by the live check below.

**Docs:**
- `reports_api_and_mcp.md`: the write tools, what keeps them safe, example asks.
- RFC 03: bulk-change convention, route map, `UNKNOWN_FIELD`.
- RFC 04: threat vector 7 (MCP writes, prompt injection limits, traceability).
- The getting-started guide: bulk examples and agent tokens.
- Blueprint, slices roadmap, README.
- Roadmap: steps 6 and 9 Done, five decisions, open questions answered.
- CLAUDE.md/AGENTS.md: layout, conventions, the agent decision.

Tests:
- `apps/server/tests/bulk_changes.test.ts` (4):
  - update with priority, suite and custom fields, including an unknown case, one audit row per change, and refusals;
  - deprecate, restore and approve, with wrong states failing per case;
  - permissions per action, and another project's case;
  - plan add and remove, including DRAFTs, re-adding, a case with results refused then retired, and a locked plan.
- `apps/server/tests/mcp_write.test.ts` (3):
  - DRAFTs despite `SPEC_AUTO_APPROVE`, editing a DRAFT in place versus a new DRAFT for an approved case, tool errors, User-Agent and `SERVICE_ACCOUNT` attribution, and `MCP_WRITE` rows for successes and failures;
  - runs, results, `update_cases` and plan changes with retiring;
  - which tools a read-only, an editor and a signed-in user are offered.
- `mcp.test.ts`: the tool list check now expects the write tools to say `readOnlyHint: false`.
- `openapi.test.ts` now expects 101 routes.

Verified live on a production build, with the MCP SDK's HTTP client (as Claude Code connects):
- The bulk routes over HTTP: add to a plan, and a priority change including an unknown case.
- A token with write capabilities: the instructions, the 7 write tools listed, `list_suites`.
- `create_case`: DRAFT despite `SPEC_AUTO_APPROVE`.
- `update_case` on an approved case: a new DRAFT version 2.
- `create_run`, then `record_results`: a DRAFT case was correctly refused.
- `update_plan_cases`: a DRAFT can't join a plan.
- A duplicate run name came back as a tool error.
- The `MCP_WRITE` rows and the marked `CASE_CREATED` row were checked; this is where the `actor_type` bug showed.

## Added: webhooks, the server (API roadmap step 7, part 1) (2026-10-12)

Testify pushed nothing out but report emails. Now a project's events go to other systems as they happen: Slack when a run finishes or tests fail, CI or a bug tracker reacting to results, reviewers told about an agent's draft cases. Part 2 is the Admin Panel tab.

**Decided with Elliot:**
- **Who and where:** a new per-project permission `WEBHOOK_MANAGE`, Admin and Test Lead by default, never grantable to API tokens. It'll be managed in an Admin Panel tab (part 2).
- **Targets:** public and private networks, but not loopback or link-local (cloud metadata), unless `WEBHOOK_ALLOW_LOCAL=true`.
- **Formats:** signed JSON, or a Slack-style message.
- **Events:** all four groups.

**What changed:**
- **Events** (`packages/core/src/webhooks/`, `WEBHOOK_EVENTS`):
  - `run.created`;
  - `run.closed`, with a summary from the run_summary report: counts, pass rate, new failures and fixes against the previous run, up to 20 failures;
  - `results.recorded` and `results.failed`, one per request: a hotkey, a CI batch or a JUnit file;
  - `test_case.created` (with `via: mcp` for an agent), `.approved`, `.deprecated`, `.restored`;
  - `import.completed`;
  - `ping`.
  - Each comes from where the change happens, after it commits: the helpers in `services/webhookEvents.ts`, called from the run, result, batch, version, case and import routes. So bulk changes, JUnit uploads and MCP tools send them too.
- **Envelope and signing:** `{ id, event, created_at, project, actor, url, data }`. `url` links into the web app when the public URL is set.
  - Headers: `X-Testify-Event`, `-Event-Id`, `-Delivery`, `X-Signature-Timestamp`, and `X-Signature-SHA256`, the hex HMAC-SHA256 of `{timestamp}.{body}`.
  - The secret (`whsec_…`) is shown once and stored encrypted with `SECRETS_KEY`. Without `SECRETS_KEY` on a real database, creating a webhook is refused (`SECRETS_KEY_REQUIRED`), as SMTP passwords are.
- **Slack format:** `renderSlackMessage`. Its `text` has everything (for Mattermost, Rocket.Chat and Discord's `/slack`), and `blocks` lay it out for Slack. Test content is escaped, so it can't mention `@channel`.
- **Delivery** (`services/webhooks.ts`): an outbox (`webhook_deliveries`, migration `010_webhooks`), sent at once and retried after 1 min, 5 min, 30 min, 2 h and 8 h, then `FAILED`.
  - Each delivery is claimed with a compare-and-set lease, so several instances never send one twice.
  - One sender per webhook per process sends in order; webhooks are sent to in parallel.
  - A receiver that can't be reached gets one attempt per pass, so it holds up only itself.
  - The answer must be 2xx within 10 s; redirects aren't followed.
  - A 15-second poller (`startServer`) picks up retries. Deliveries are kept 30 days.
- **Addresses** (`services/webhookTargets.ts`, `isBlockedAddress` in core):
  - Loopback, unspecified, link-local and multicast are refused, IPv6 and IPv4-mapped forms included.
  - The check happens when saving (literal addresses and `localhost`) and on every connection after DNS (a custom `lookup`), so DNS rebinding doesn't get around it.
  - `WEBHOOK_ALLOW_LOCAL=true` lifts it. `npm run dev` sets it.
- **API** (`routes/webhooks.ts`, a new "Webhooks" tag on `/docs`, 11 routes):
  - `GET /webhook-events`;
  - `GET`/`POST /projects/{id}/webhooks` (at most 20 per project);
  - `GET`/`PATCH`/`DELETE /webhooks/{id}`, `rotate-secret`, `ping`;
  - the paged delivery log, one delivery in full, `redeliver`.
  - Project resolution and the token route check know `:webhookId` and `:deliveryId`.
  - Audit rows `WEBHOOK_CREATED`/`UPDATED`/`DELETED`/`SECRET_ROTATED` show in the Security Audit Log.
- **Permission:** `WEBHOOK_MANAGE` (registry 19 → 20 keys), added to `TOKEN_EXCLUDED_PERMISSIONS`. The seed adds it to existing databases' Admin and Test Lead roles.
- **Docs:**
  - RFC 03 §7.3 rewritten as built, with a test vector for signatures; the route map, error codes and summary table;
  - RFC 04: the permission, the role matrix, token exclusions, audit actions, and a threat-model entry (exfiltration, server-side request forgery);
  - `deployment.md`, `.env.example` and `docker-compose.yml`: `WEBHOOK_ALLOW_LOCAL`, and `SECRETS_KEY` for webhooks;
  - the getting-started guide: a new §9 with Slack setup and signature checks in Node and Python (both run against the test vector and fresh signatures);
  - README, blueprint, slices roadmap;
  - roadmap: step 7 in progress, five decisions;
  - CLAUDE.md/AGENTS.md.

Found and fixed during the live check:
- **One dead receiver delayed every webhook.** Deliveries went out one after another, so a webhook pointing at an unreachable address held up everything queued behind it, for up to 10 s per attempt. Now each webhook has its own sender and webhooks are sent to in parallel.
- **Two timing bugs left deliveries for the poller** (up to 15 s late):
  - A sender looked for deliveries due when its pass started, so it missed ones queued while it ran.
  - A delivery queued just as a sender finished was skipped by the other passes.
  - Senders now use the current time and check once more before letting go.

Tests:
- `packages/core/tests/webhooks.test.ts` (5): the signature (with the test vector), blocked and allowed addresses, the Slack message for every event, escaping, and failure lists.
- `apps/server/tests/webhooks.test.ts` (6), against a local HTTP receiver:
  - CRUD, validation, rotation; permissions, including that a token can't hold `WEBHOOK_MANAGE`; audit rows;
  - a signed delivery checked at the receiver; the envelope; ping and redeliver; the Slack format; the paged log; a turned-off webhook;
  - every event from its route (single results until auto-close, a JUnit upload with `close_run`, a manual close, case create, approve, deprecate, restore, an MCP agent's case, an import), only to subscribed webhooks of the project;
  - retries with backoff to `FAILED`; two concurrent workers sending once; a redirect; a timeout;
  - a dead receiver not holding up a healthy one;
  - local addresses refused on save and after DNS; a project's force-delete removing its webhooks and deliveries.
- `migrations.test.ts` +1 (010, its cascade and rollback). Permission counts and token exclusions updated in `rbac.test.ts`, `admin_roles_and_overrides.test.ts` and `api_token_scope.test.ts`. `openapi.test.ts` now expects 112 routes.

Verified live on a production build (port 3995, `WEBHOOK_ALLOW_LOCAL=true`), with a receiver script checking every signature:
- **Real events:** a JUnit upload with `close_run`, results recorded by hand until the run auto-closed, an approval, an MCP agent's case (its `<!channel>` escaped in Slack), and an import.
- **Two webhooks** (JSON and Slack format) got all 15 deliveries within about 0.35 s, each signature valid and fresh. This was with a third webhook pointing at an unreachable address.
- **Retries:** the receiver's first answer was a 500, and the delivery came again by itself about 71 s later.
- **Default settings** (another instance without the flag): 169.254.169.254, 127.0.0.1, `localhost` and `[::ffff:127.0.0.1]` were refused; a 10.x address was accepted.

## Added: the Admin Panel's Webhooks tab; API roadmap step 7 done (2026-10-12)

The screen for webhooks, so they can be set up without the API.

- **Admin Panel → 🔔 Webhooks** (new `apps/web/src/components/WebhooksPanel.tsx`), shown to holders of `WEBHOOK_MANAGE` (or `SYSTEM_ADMIN`). `WEBHOOK_MANAGE` also opens the Admin Panel now (`hasAdminPanelAccess`). There's a project picker, limited to projects where the user manages webhooks.
  - **The list:** each webhook's name, host, format (CHAT or JSON), event count, the secret's last 4 characters, and its last delivery (Delivered, Waiting to retry, or Gave up, with the error).
  - **Actions:** an On/Off pill; Send test, which reports the HTTP status and time, or the error; Edit; New secret (amber confirmation); Delete (amber warning, then Delete Anyway). Warnings show in the webhook's own card.
  - **New or edit form:** name, URL, format pills (Chat message or JSON event), and event pills grouped as in the catalog (`GET /webhook-events`, with descriptions as tooltips).
  - **The secret** is shown once, with Copy, after creating or replacing it.
  - **Deliveries:** the log, 25 at a time with Load more. Each row shows when, event, status (and the next attempt), tries and answer. Clicking a row shows the payload sent and the receiver's answer, with Send again.
- **Addresses** in `apps/web/src/api/routes.ts`; the `hasWebhookManagePermission` flag in `utils/permissions.ts`. Admin Panel projects now carry their permissions.
- **Docs:**
  - roadmap step 7 Done (every step of the API roadmap is done now);
  - the getting-started guide points to the tab;
  - CLAUDE.md/AGENTS.md: the components line, and a known gap (the tab follows global permissions, like API Tokens).

Found and fixed while checking it live:
- A confirmation and a new secret showed at the top of the list, out of view when scrolled down to the webhook. Confirmations now show in the webhook's card, and a new secret, a message or the form scrolls into view.
- A paused webhook's confirmation was faded with the rest of its card; now only its summary is.
- A failed delivery's answer read "HTTP 500 HTTP 500".

Tests: `permissions.test.ts` covers `WEBHOOK_MANAGE` opening the Admin Panel. Web tests 48/48.

Verified live on a production build (`http://127.0.0.1:3995`, a separate origin):
- The tab listed three webhooks with their states.
- **Send test** reported HTTP 200 in 2 ms.
- **The delivery log** opened, and a `run.closed` row expanded to its payload.
- **Created** a chat-format webhook from the form. The API confirmed its format and events, and the secret was shown once.
- **Deleted** the unreachable webhook through the in-card warning.
- **Paused** one (dimmed, Send test disabled), then **replaced its secret** (the hint updated).
- **Edited** one: the form opened prefilled, and the added event was saved.
- **The audit log** showed one row for each change.

## Updated: dependencies (security advisories) and CI actions (2026-10-14)

`npm audit` reported 5 advisories in runtime dependencies (2 high) and 4 in development tools (2 critical). Now it reports none.

- **Runtime:**
  - `fastify` 5.12.3 → 5.12.7, and `fast-uri`: patch updates for a DoS through HTTP/2 trailers and for URI normalization.
  - `@fastify/swagger-ui` 5 → 6. That brings `@fastify/static` 10.1.6, fixing a path-traversal route-guard bypass. In Testify it only served the public `/docs` assets.
  - `kysely` 0.27 → 0.29: SQL injection through JSON-path keys and `sql.lit`. Testify uses neither, but the package is the database layer, so it's updated. The one breaking change: the migration tools moved to `kysely/migration` (`packages/db/src/migrations/index.ts` and its test).
- **Development:**
  - `vitest` 3 → 5: prototype-pollution RCE in tinypool, file read through mocks. It's now a root dev dependency too.
  - `source-map-js` via `npm audit fix`.
  - `vite` in the web app pinned to `^6.4.4`. The installed tree had vite 7 against a `^6.1.0` range.
  - esbuild 0.25.12 (under vite 6.4) added to `allowScripts`, as 0.28.2 already was.
- **`npm test --workspace=apps/server` now uses the repo's vitest config** (new `apps/server/vitest.config.ts`). Run alone, it used vitest's 5-second default, so five whole-server tests timed out. That predates this update; CI and the root `npm test` were fine.
- **CI:** `actions/checkout` and `actions/setup-node` v4 → v7. GitHub has deprecated v4's Node 20 runtime. Nothing in v5–v7 breaks this workflow: it already sets `cache: npm`.
- **CLAUDE.md/AGENTS.md:** the repo is on GitHub now, and pushes run CI.

**Real PostgreSQL:** CI on Elliot's push of the previous commit passed every job, including "Production build on PostgreSQL". That job runs migrations 001–010 on a fresh PostgreSQL, loads the demo through the API and restarts. These upgrades get the same check on the next push.

Verified:
- `npm audit`: 0 vulnerabilities. Typecheck clean.
- Tests: 661/661 from the root; 327/327 (server) and 48/48 (web) from their workspaces.
- Production build on port 3995:
  - migrations at start-up;
  - `/docs` renders in the browser, and its JSON lists 112 routes;
  - `/docs/static/../` traversal is refused (404 and 403);
  - the JUnit, MCP and webhook flows work, with all 15 deliveries signed and valid.

## Fixed: imports keep every priority, and a JSON export re-imports (2026-10-14)

Known gap from CLAUDE.md: "CSV re-import loses some priorities". It was wider than that.
- **Priorities:** every importer knew only HIGH/MEDIUM/LOW. CRITICAL became MEDIUM in CSV, JSON and TestLink XML, and TestRail's Critical became HIGH. Generic CSV also read a `Priority` column as a custom field.
- **JSON round trip:** Testify's own JSON export didn't re-import at all. The export writes suites with `cases`, `priority` and the content in `version`; the importer read only `test_cases`, `importance` and top-level `summary`. So a re-import created the suites and no cases. RFC 03 said it re-imported.

**What changed:**
- **`normalizePriority`** (`packages/core/src/ingestion/types.ts`) is used by every importer. It accepts the four names in any letter case, or `1`-`4` (`4` = CRITICAL); anything else gets the import's default. `ParsedCase.importance` now includes CRITICAL.
- **CSV:** reads `Importance` or `Priority`.
- **TestRail:** `Critical` and `4 - Critical` → CRITICAL.
- **JSON** (`JsonSchemaParser`) also reads the export shape:
  - `cases` and `priority`;
  - `version.summary`/`preconditions`;
  - suites' `description`/`position`;
  - `custom_field_values` (multi-select values joined with ", ", how imports split them; unset values left out).
- **Docs:** RFC 03 §6.2 (priorities in every format, the JSON format, CSV `Priority`, TestRail), CLAUDE.md/AGENTS.md known gaps.

Tests:
- `TestRailCsvParser.test.ts`: its two priority tests now expect CRITICAL.
- `packages/core/tests/importPriorities.test.ts` (4): `normalizePriority`; CSV by `Importance` and `Priority`; JSON, TestRail and TestLink priorities; the export shape read in full.
- `apps/server/tests/import_roundtrip.test.ts` (2): the sample project, with a case of each priority, exported as JSON and as CSV through the API and imported into another project. Every case comes back identical: title, priority, execution type, summary, preconditions, steps. Before, JSON brought back no cases and CSV turned CRITICAL into MEDIUM.

667 tests pass; typecheck clean.

## Added: audit rows for plans and runs (2026-10-14)

Known gap from CLAUDE.md: creating, editing and deleting plans and runs, and closing a run by hand, wrote no audit entry. Now they do.

**Decided with Elliot:** only the deletes (`PLAN_DELETED`, `RUN_DELETED`) show in the Admin Panel's Security Audit Log, since they can destroy results. The others are read through `GET /api/v1/admin/audit-logs?action=...`, like case edits.

**The rows:**
- `PLAN_CREATED`, `PLAN_UPDATED`, `PLAN_DELETED`.
- `RUN_CREATED`: in the app or API, or by CI naming a new run (`via: run_name`).
- `RUN_UPDATED`; `RUN_CLOSED` by hand or by CI (`via: close_run`); `RUN_REOPENED`. Auto-close keeps its `RUN_AUTO_CLOSED`.
- `RUN_DELETED`.

**What they record:**
- Updates record only what changed: `changes: { field: { from, to } }`. A change that changes nothing writes no row.
- Deletes record what they destroyed (`deleted_runs`, `deleted_results`, counted beforehand) and whether they were forced. A refused delete (409) writes nothing.
- The actor type is right for API tokens.

**How:** new `writeAudit` and `changedFields` helpers in `apps/server/src/audit.ts`, used by `routes/projects.ts`, `services/runByName.ts` and `services/batchResults.ts`.

**Docs:** RFC 04 §5 (the actions, what they record, where they show), CLAUDE.md/AGENTS.md (the helper; the gap removed), the roadmap's related gaps.

Tests: `apps/server/tests/plan_run_audit.test.ts` (3):
- plan create, update (and a no-op), refused and forced delete with counts;
- run create (by a person and by a token naming a run), close, reopen, edit, close by CI, delete;
- which ones the Security Audit Log shows.

670 tests pass; typecheck clean.

## Added: webhooks pause when they keep failing; a Teams format (2026-10-14)

Two known gaps from CLAUDE.md.

**Pausing** (decided with Elliot: after 3 days of failures; the audit log and the Webhooks tab say so):
- **The rule:** a webhook whose every attempt has failed for 3 days, with at least 10 attempts, is turned off. That's long enough to ride out a weekend outage. It needs ongoing failures, so a webhook that rarely sends isn't paused by one bad delivery.
- **What a pause records:** `paused_at` and `pause_reason` (the attempt count and the last error), and a `WEBHOOK_AUTO_PAUSED` row (actor SYSTEM) in the Security Audit Log. Its waiting deliveries end as FAILED with "The webhook was paused because it kept failing".
- **Tracking:** each webhook shows `failing_since` and `consecutive_failures`. A delivery that reaches the receiver resets them. Turning the webhook back on (`enabled: true`) clears the pause and the count.
- **How:** migration `011_webhook_pausing` (four columns on `webhooks`); `recordFailure`, `recordSuccess` and `pause` in `WebhookRepository`, with an atomic increment and a pause only while enabled (so one audit row). The engine counts every real attempt (`countFailure` in `services/webhooks.ts`), not deliveries of a webhook that's off or deleted.
- **The Webhooks tab** shows "⏸ Paused automatically on …: <reason>. Turn it On to resume.", and while it's failing, "⚠️ Failing since … (n failed attempts)".

**Teams** (`format: "teams"`, `renderTeamsMessage` in `packages/core/src/webhooks/`):
- **The message:** an Adaptive Card 1.4 in `{ type: "message", attachments: [...] }`, which a Teams *Workflows* webhook takes ("Post to a channel when a webhook request is received"); the old Office 365 connectors are retired. It has the headline, up to 10 failures, project and actor, and an "Open in Testify" action when the public address is set.
- **Test content** goes only into `TextRun`s, which Teams shows as plain text, so a case title can't add links or formatting (as Slack's escaping does).
- **Shared wording:** the Slack and Teams messages now share one headline builder with two styles (Slack mrkdwn, plain text with Unicode emoji). The Slack output is unchanged; its tests pass as before.
- **The Webhooks tab** has a "Teams card" format pill and a TEAMS badge.

**Docs:** RFC 03 §7.3 (Teams format, pausing), RFC 04 (`WEBHOOK_AUTO_PAUSED`), the getting-started guide (Teams setup, pausing), the roadmap (two decisions), CLAUDE.md/AGENTS.md (the gaps removed).

Tests:
- `packages/core/tests/webhooks.test.ts` +3 (Teams):
  - the card and its link;
  - only `RichTextBlock`/`TextRun` (a title with a markdown link stays plain text);
  - every event, with and without a link.
- `apps/server/tests/webhooks.test.ts` +2:
  - pausing: 10 failures now, still on after 2 days, paused after 3 (state, reason, audit row); waiting deliveries end as FAILED, and nothing more is sent; turning it on clears everything; a success resets the count.
  - a Teams webhook receives a signed Adaptive Card.
- `migrations.test.ts` +1 (011 and its rollback).

676 tests pass; typecheck clean.

Verified live on a production build (port 3995):
- **The Teams webhook:**
  - The receiver was down for the first attempt. The tab showed "⚠️ Failing since … (2 failed attempts)", the TEAMS badge, and "Waiting to retry … ECONNREFUSED".
  - The poller sent both again a minute later, as Adaptive Cards. The headline, the failure line and the case title `Pays [click](https://evil.example)` arrived as plain text.
  - The success reset the failure count to 0.
- **Signatures:** after New secret, Send test reached the receiver with a valid, fresh signature.
- **Not verified live:** the 3-day pause itself, which the server test drives with simulated time.

## Fixed: TestRail CSV imports in every step layout (2026-10-14)

Known gap from CLAUDE.md: TestRail CSV supported only one step layout. Elliot provided a real TestRail export (8 cases, `~/Desktop/testrail_test_cases_sample.csv`). It used yet another layout: a `Step` column (singular) and an `Expected Result` column, one step per line, unnumbered. With it, every case imported with **no steps**, and the step text landed in a custom field `cf_step`.

**What changed** (`TestRailCsvParser`, rewritten):
- **The three layouts TestRail writes:**
  - one row per case with `Steps`/`Step` and `Expected Result` columns (also `Steps (Step)`/`Steps (Expected Result)`), as a numbered list or one per line;
  - indexed columns `Steps (Step N)` / `Steps (Expected Result N)`, which were refused with `UNSUPPORTED_TESTRAIL_COLUMN_FORMAT` (that warning is gone);
  - one row per step, where rows with no ID or title continue the case above. That layout is detected from the file, and then each row's step cell is one step, even across lines.
- **Numbered lists:** an unnumbered line joins the step above, so a step written over two lines stays one step.
- **Mismatched counts:** when a case's expected-result lines don't match its steps, the expected results now go on the **last** step instead of the first, since they usually describe the end state. They're also no longer dropped when a case has expected results but no steps. The `STEP_EXPECTED_MISALIGNED` warning stays, with a clearer message.
- **Type:** "Automated" makes the case AUTOMATED. Type also stays a custom field.
- **Custom field names:** a field created from an imported column is named readably by default ("Type", "Estimate"), not "cf_type". This is the wizard's default name and the API's fallback (`fieldLabelFromKey` in `csvHelpers.ts`, and a copy in `ImportWizardModal.tsx`). It applies to every import format.
- **Docs:** RFC 03 §6.2 (the TestRail layouts and rules), CLAUDE.md/AGENTS.md (the gap removed).

Tests:
- `TestRailCsvParser.test.ts`, now 10 tests:
  - the mismatch rule (last step);
  - Elliot's layout, with made-up content (step/expected pairing, priority, preconditions, Type → AUTOMATED, no `cf_step`);
  - indexed columns, including a multi-line step and an empty third step;
  - one row per step, including a cell that looks like a numbered list staying one step;
  - multi-line numbered steps;
  - readable field names.
- `apps/server/tests/testrail_import.test.ts` (1): a made-up file in Elliot's layout through the dry run and the import. It checks the warning, priorities, execution types, steps (including the mismatch), preconditions, the suite tree, and "Type"/"Estimate" custom fields.

**Verified with Elliot's file** through the API (a throwaway test, not committed):
- The dry run found 8 cases in 10 suites, with 4 `STEP_EXPECTED_MISALIGNED` warnings: C1003, C1005, C1007 and C1008, which have fewer expected-result lines than steps.
- The import created all 8, with their steps (3, 3, 2, 3, 1, 3, 3, 3), priorities (3 HIGH, 3 CRITICAL, 2 MEDIUM), C1003 as AUTOMATED, and Type and Estimate as custom fields.

681 tests pass; typecheck clean.

## Fixed: notes after Fail/Block no longer lost when that result closes the run (2026-10-15)

**The bug:**
- In Execute mode, `f`/`b` records the verdict and focuses the notes box; Ctrl+Enter then records the same verdict again with the notes.
- When the `f`/`b` result was the run's last missing one, the run auto-closed at once. The web app then disabled the notes box and blocked Ctrl+Enter, and the server refused the notes (`422 RUN_CLOSED`). The only sign was a status-bar message.
- Reproduced on 2026-10-14 with the demo data: Run 1.0.8, fail DEMO-12, type a note, Ctrl+Enter. DEMO-12 ended FAILED with notes null and the run [CLOSED].
- That contradicts "notes are kept for every verdict".

**Decided with Elliot:** defer the auto-close for Fail/Block until the notes are in. The other options were:
- a grace exception that accepts your own notes on a run your result just closed;
- recording `f`/`b` only on submit.

Auto-close still happens once, and never from CI.

**What changed:**
- **Server:**
  - `POST /runs/:runId/results` takes `defer_auto_close`. When the result completes the run, the run stays open and the answer says `auto_close_deferred: true`. `TestRunRepository.isComplete` is split out of `closeIfComplete`, and `autoCloseRunIfComplete` takes `{ defer }`.
  - New `POST /runs/:runId/auto-close` with `{ test_result_id }` (`EXECUTE_RUN`) runs the usual auto-close check. It accepts only the caller's own result recorded through the single route (`403 AUTO_CLOSE_NOT_YOURS`). So it closes nothing that result couldn't have closed itself, and CI results still can't auto-close a run.
- **Web (`useExecution`):**
  - Fail/Block (keys and buttons) send `defer_auto_close`. The notes' result, from Ctrl+Enter or blur, is an ordinary result and closes the run.
  - Leaving the deferred case without notes calls the new route: another case, another run, Spec mode, signing out, or closing the tab (`pagehide`, with `keepalive`).
  - A later result in the same run takes over a deferral before its request is sent, so moving on with Ctrl+Enter can't close the run ahead of the notes. A failed send puts the deferral back.
- **Web (refused notes):** a refused or failed submit that carried notes shows a new "Notes not saved" banner. It gives the server's reason and the notes text, with Copy notes and OK. Other refusals now show the server's message in a toast. A `RUN_CLOSED` refusal also marks the run closed in the header.
- **Docs:** RFC 01 (runs), RFC 02 (recording, Fail/Block flow, rollback), RFC 03 (§1 route map, §2.2, error codes), CLAUDE.md/AGENTS.md (Results), api_roadmap Decisions, OpenAPI schemas.

Tests:
- `apps/server/tests/run_close.test.ts`, 3 new tests:
  - a Tester's deferred Fail keeps the run open; the notes (no `EXECUTE_OVERWRITE` needed) are saved and close it;
  - the finish route: 400 without an id, 404 for an unknown one, 403 for someone else's result, closes once, is idempotent, never re-closes after a reopen;
  - a deferral that completes nothing reports `false`; a bad `defer_auto_close` gets 400; a CI result can't finish an auto-close.
- `openapi.test.ts`: route count 113.
- `app.smoke.test.tsx`, 3 new tests:
  - Fail then Ctrl+Enter: the run stays open with the box usable, then the notes post closes it;
  - Fail then another case calls `auto-close`;
  - a 422 on notes shows the banner with the reason and text.

**Verified live** (dev servers from this worktree, demo data, a separate tab on 127.0.0.1:3000):
- **The repro:** Run 1.0.8, DEMO-10 `p`, DEMO-12 `f`. The run stayed open and the box was focused. A note and Ctrl+Enter left the latest DEMO-12 result FAILED with the note, and the run showed `[CLOSED]`.
- **Leaving without a note:** a new run with all but DEMO-12 passed. `f`, Esc, `k` sent `POST /runs/…/auto-close` → 200, and the run showed CLOSED.
- **A refused note:** `f` on DEMO-12, a note typed, then the run was closed through the API before Ctrl+Enter. The banner read "Your notes for DEMO-12 weren't saved. Test run … is closed…" with the note text.

687 tests pass; typecheck clean.

## Checked: a literal `\u2014` in exports; fixed: TestLink entities and unknown export formats (2026-10-21)

Another project reported a bug: the summary of their case 1989 contained `\u2014` as literal text in both export formats, as if an em dash had been escaped twice.

**Finding: Testify's exports aren't the cause.** They pass text through unchanged. The JSON export is one `JSON.stringify` (an em dash stays the character), and the CSV export only doubles quotes.

Checked live on a production build with throwaway scripts:
- A case created with a real em dash, through the REST API and through MCP (`create_case`, `update_case`), stores and exports the real character in JSON and CSV.
- Every import format keeps a real em dash: TestLink XML, Testify JSON (raw or `\u` escaped), CSV and TestRail CSV.
- Only a summary *sent* as the six characters `\u2014` reproduces the report: JSON then shows `"Before \\u2014 after"` and CSV `Before \u2014 after`.

So case 1989's summary was stored already escaped, by whatever wrote it. Likely culprits are a script that JSON-encodes a string twice, or a source file containing the escape as text. Its version history and audit rows (the User-Agent) show which client wrote it. Testify deliberately doesn't turn `\uXXXX` text back into characters, because that would corrupt text that really contains a backslash-u (for example, a test about escaping).

**Fixed along the way** (both found while checking):
- **TestLink XML import kept HTML entities as text.** TestLink stores rich text as HTML, and its editor writes entities. `cleanHtmlText` (`SaxXmlParser.ts`) decoded only five of them, so `&mdash;`, `&#8212;`, `&rsquo;`, `&eacute;` and `&nbsp;` inside CDATA arrived in Testify literally.
  - It now decodes every entity, numeric (decimal or hex) or named. The names come from sax's own HTML entity table, so there's no new dependency.
  - Decoding is one pass, so `&amp;mdash;` stays the text `&mdash;`.
  - `&nbsp;` becomes a plain space. Unknown or invalid entities (`&foo;`, `&#0;`) stay as written.
  - This applies to summaries, preconditions, step actions, expected results and suite details.
- **An unknown export `format` quietly produced JSON.** `"format": "CSV"` was the trap: the documented values are `NATIVE_JSON` and `STANDARD_CSV`, and anything else fell back to JSON, so asking for CSV gave you a JSON file.
  - Both export routes now accept `JSON` and `CSV` (any case) as short names. Our own tests and likely outside scripts already send `JSON`.
  - Any other value gets `400 INVALID_REQUEST` naming `format`.
  - The OpenAPI descriptions say so.

**Docs:** RFC 03 §6.2 (the TestLink entity rule).

Tests:
- `packages/core/tests/ingestion.test.ts` +1: named, decimal and hex entities; `&nbsp;`; the XML five; one-pass decoding; unknown and invalid entities kept.
- `apps/server/tests/exports.test.ts` +2:
  - `CSV`, `csv`, `JSON` and no format give the right file type, and `XLSX`, `xml` and a number get the 400 on both routes;
  - an em dash and a pre-escaped `—` both export exactly as stored, in JSON and CSV.

**Verified live** on a production build: the TestLink cases with `&mdash;`/`&#8212;` in CDATA now import as a real em dash, `"format": "CSV"` downloads CSV, and `XLSX` gets the 400.

684 tests pass; typecheck clean.

## Security: browser headers, stronger password hashing (2026-10-22)

Elliot's boss is weighing Testify as a replacement for TestLink, whose 1.9.20 has published SQL injection, stored XSS and file-upload vulnerabilities. A review of Testify's security found two small gaps, and Elliot asked for both to be fixed.

**Browser security headers** (new `apps/server/src/securityHeaders.ts`, an `onSend` hook registered first in `createServer`). Before, the server sent none. Every reply now has:
- **Content-Security-Policy:**
  - The web app's page may load only its own scripts and API, and Google Fonts (index.html's stylesheet). Inline styles are allowed (index.html has a `<style>` block and React sets style attributes); inline scripts and `eval` aren't. Images: its own, and `data:`.
  - Every other reply (JSON, files, errors) allows nothing to load.
  - A reply that already has a policy keeps it: `/docs` (Swagger UI's `staticCSP`).
- **No framing** (clickjacking): `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- **Also:** `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and a `Permissions-Policy` turning off camera, microphone, geolocation, payment and USB.
- **HSTS** (`max-age=31536000`, one year) only on replies served over HTTPS, seen through `X-Forwarded-Proto` with `TRUST_PROXY=true`. Subdomains aren't included, since they may be other services.

No new dependency (not helmet). The Vite dev server doesn't send these; the production server does.

**Password hashing** (`packages/db/src/repositories/user.repository.ts`):
- **Stronger:** PBKDF2-SHA512 at **210,000** iterations (OWASP's recommendation; it was 100,000), 16-byte salt, 64-byte key. About 100 ms per hash on Elliot's laptop.
- **Versioned format:** `pbkdf2_sha512$<iterations>$<salt>$<key>`, so the setting can be raised again later. Old `<salt>:<key>` hashes still verify (at 100,000). `verifyCredentials` re-hashes them at today's setting on the user's next successful sign-in, only if the hash hasn't changed meanwhile. No migration; nobody has to reset a password.
- **No longer blocks the server:** hashing used `pbkdf2Sync`, which froze every other request while it ran (it would have been about 100 ms per sign-in). It now uses async `pbkdf2` on Node's thread pool.
- **Timing no longer reveals usernames:** a sign-in for an unknown account returned at once, while a known one took a hash, so timing told an attacker which usernames exist. Unknown and disabled accounts now check the password against a decoy hash too.
- **Malformed stored values** fail verification instead of throwing.
- `hashPassword`/`verifyPassword` are now async and take/return the whole stored string. The dev-fixture seed uses them.

**Docs:**
- RFC 04 §4.1 (password storage) and a new threat-model entry, §6.1 #8 (browser attacks: XSS, clickjacking, downgrade).
- `docs/deployment.md` (HSTS behind the proxy; the proxy needn't add headers).
- CLAUDE.md/AGENTS.md (layout, sign-ins, headers convention).

Tests:
- New `packages/db/tests/password_hashing.test.ts` (5):
  - the format and iterations, random salts, verification;
  - old hashes verify and are marked for re-hashing;
  - malformed values are refused without throwing;
  - an old hash is upgraded on the first correct sign-in (not on a wrong one), keeps working and isn't replaced again;
  - unknown and disabled accounts are refused.
- New `apps/server/tests/security_headers.test.ts` (4):
  - API replies and errors get the nothing-policy and the other headers, and no HSTS over HTTP;
  - the web app's page gets its policy, with no unsafe script sources;
  - `/docs` keeps Swagger's policy;
  - HSTS over HTTPS through a trusted proxy, and not over HTTP.

**Verified live** on a production build with the demo data:
- Signed in, then used the Reports view (charts drawn, Inter and JetBrains Mono loaded from Google Fonts), the Import wizard and the Admin Panel.
- A `securitypolicyviolation` listener recorded **no** violations.
- `/docs` renders all 112 operations. Its console shows one inline-style violation, under the policy its own library sets (`staticCSP`), which this change leaves alone. Nothing on the page is visibly affected.

693 tests pass; typecheck clean.

## A bigger header with the view switch and ⋯ menus (2026-10-22)

Elliot asked for a header that's a little bigger and clearly separate from the Suite Tree and Spec panes, then to move the Execute/Spec toggle into it, and then for the ⋯ menus.

**Bigger and separate** (`apps/web/src/components/layout/AppHeader.tsx`):
- **Size:** 60px tall (from 48). The dropdowns and their labels are 13px (from 11), and the buttons are 12px with more padding.
- **Separation:** a slightly lighter, blue-tinted background (`#141b2d`), a clearer bottom border and a soft shadow over the panes. Thin divider lines replace the "|" characters.
- **Long names:** each dropdown is capped at 220px; a longer name is cut off with "…".
- **Code:** the repeated inline styles became a few shared ones.

**The view switch.** Spec / Execute / Reports is one switch at the start of the header, right after the logo.
- The Execute/Spec toggle used to sit in the Suite Tree pane, which made a whole-workspace mode look like a tree setting. Reports was a separate header button that turned into "← Back to workspace". They're the app's three views, and Execute depends on the header's Run picker, so they now live together. From Reports, Spec or Execute goes straight back.
- **Permissions are unchanged:** without `SPEC_VIEW`, Spec is disabled (with the same tooltip) and Reports is hidden.
- **Unchanged too:** the app still starts in Spec mode, and the Execute suite filter is still separate.
- The Suite Tree pane drops the toggle and its `setWorkspaceMode` prop.

**⋯ menus** (new `apps/web/src/components/layout/PickerMenu.tsx`):
- The switch made the header about 1,720px wide, so it wrapped on 1600px screens. Elliot chose to replace each picker's ➕ ✏️ 🗑️ buttons with one ⋯ menu: New / Edit / Delete, with Delete in red. That fits one row from 1600px.
- Edit and Delete are greyed out with nothing selected. The menu lists only what the role may do, and isn't shown when that's nothing. Delete still goes through the warn-then-"Delete Anyway" flow.
- **Keyboard:** Up/Down move between items and Escape closes the menu and returns focus to ⋯. Clicking outside or tabbing away also closes it.
- **Shortcuts:** while the menu is open, keys don't reach the app's single-key shortcuts (`useHotkeyEngine` listens on `window`), so `p` can't record a verdict.
- On narrower windows the header wraps onto two rows, with the buttons kept on the right (`marginLeft: auto`).

**Docs:** RFC 02 (pane 1 no longer has the toggle; the view switch).

**Verified** in a separate tab (`127.0.0.1:3000`) with the demo data:
- **Width:** one 60px row at 1600 and 1920px; two rows at 1440px.
- **Switch:** Execute shows the run queue, Reports opens with its `#/reports/...` link, and Spec returns and clears it. `aria-pressed` follows the view each time.
- **Plan ⋯ menu:** lists its three items, with focus on the first. `p` reached no shortcut, Down moved to Edit, and Escape closed the menu and refocused ⋯. A click outside closes it, and "New plan" opens the Create New Test Plan dialog.

Web tests (48) pass; typecheck clean.

## Fixed: imported custom fields missing from the Admin Panel (2026-10-22)

Elliot reported that custom fields created by an import don't appear in the custom field menu.

**Cause:**
- When the Import wizard's "Create new field" is chosen for a column, the field is created **project-scoped**: it applies only to that project.
- The Admin Panel's Custom Fields tab (`GET /api/v1/admin/custom-fields`) listed global fields only (`listDefinitions()` defaults to `project_id IS NULL`). The original import work recorded that as "invisible by design", but it was never a decision with Elliot.
- The edit route also looked fields up global-only (`getDefinition(id)`), so even a visible imported field couldn't have been saved: it answered 404 "Custom field not found".
- Net effect: an imported field could be used on its project's cases, but never renamed, retyped, made required or deleted in the app.

**Fix** (imported fields stay project-scoped, not global: making them global would add them to every project, and importers don't need `CUSTOM_FIELD_MANAGE`):
- **Server:**
  - New `CustomFieldRepository.listAllScopes(entityType?)`: every definition, global first, then by project, then by name.
  - The list route uses it and adds `project_name` (null for a global field) from one lookup of the projects.
  - The edit route uses `getDefinitionAnyScope` (now public). Delete already worked for any scope.
  - The OpenAPI schema documents `project_name`, and the list's description is updated.
- **Admin Panel** (`AdminPanelModal.tsx`):
  - Each project field shows "<project> only" under its type, with a tooltip.
  - Its edit form says "Made by an import: applies only to cases in <project>".
  - Editing and deleting work as for global fields.
  - New fields made in the Admin Panel are still global.

**Docs:** RFC 01 (custom field scope), RFC 03 (`AUTO_CREATE`), CLAUDE.md/AGENTS.md.

**Tests:** `custom_fields_admin_and_values.test.ts`'s old assertion that a project field never appears in the list is replaced by an end-to-end test:
- a real CSV import with `AUTO_CREATE`, plus one global field;
- the list shows both, with the global one first and the project field carrying its `project_id` and `project_name`;
- the project field can be relabelled and made required with a default;
- deleting it warns first (409, since it has a value) and then succeeds with `force`.

**Verified live** on a production build (port 3995): imported a CSV into a "Condor" project, creating a TEXT and a SINGLE_SELECT field. The Custom Fields tab (count 2) listed both as "Condor only", the edit form showed the import note, and relabelling "Team" to "Owning team" saved ("✓ Custom field saved.") with the badge kept.

693 tests pass; typecheck clean.

## Imports keep case numbers under the project's prefix; NUMBER fields keep the number (2026-10-22)

Elliot is moving the Condor project from TestLink into a Testify project with the same prefix, CON, and wants its case ids (CON-331, CON-145, ...) kept. He also wants a value like "Sprint 34" imported into a NUMBER field to read 34.

**Case ids** (`projectCaseId` / `applyProjectCaseIds`, `packages/core/src/ingestion/importFieldValues.ts`, applied right after parsing in both the dry run and the import):
- **The gap:** an id from the file was already kept when it was free. But a TestLink export holds only the number (`<externalid>331</externalid>`; TestLink keeps the prefix separately), so cases arrived as "331". That id doesn't match the readable-id format, so it wasn't usable in CI matching or `/cases/CON-331`, and it never matched an existing CON-331 as a duplicate.
- **The rule, for every format:** an id that is a number, or `<prefix>-<number>`, becomes the project's prefix plus that number: `331`, `CON-331` and `OLD-331` all become `CON-331`, and leading zeros go. Anything else is kept as written (TestRail's `C501`, `TC-AUTH-1`).
- **Duplicates** are matched on the rewritten id, so re-importing the same file finds them. A case created afterwards continues from the highest number (CON-332 after CON-331).
- **Behavior change:** a case exported from project SHOP and imported into project COPY now becomes COPY-101 rather than keeping SHOP-101, so every id in a project carries the project's prefix. Tests that expected the foreign prefix were updated: `import_roundtrip`, `exports` (CSV re-import), and three in `batch_and_xml`.

**NUMBER fields** (`numberFromText`): when an import writes into a NUMBER field (new or existing), it keeps the first number and drops the text around it.
- "Sprint 34" → 34, "2.5 hrs" → 2.5, "-3" → -3. A minus counts only at the start or after a space, so "Sprint-34" is 34.
- A value with no number is skipped and listed in `skipped_custom_field_value_warnings` (`No number in "none"`). Other values of the import go ahead.
- The Import wizard explains this under FIELD TYPE when NUMBER is chosen, and shows up to three of the column's values as they'll be stored ("Sprint 34" → 34, "none" → skipped). The web app keeps its own copy of the rule, like `fieldLabelFromKey`.

**Docs:** RFC 03 §6.2 (`<externalid>`) and §6.4 (NUMBER values; case ids).

Tests:
- `packages/core/tests/importFieldValues.test.ts` +6: numbers (first number, decimals, the minus rule, none), and case ids (re-prefixing, leading zeros, kept as written, empty, a whole tree).
- New `apps/server/tests/import_ids_and_numbers.test.ts` (2):
  - a TestLink file with ids 331 and 145 imports into CON as CON-331 and CON-145; `/cases/CON-331` works; a second dry run finds both as duplicates; the next new case is CON-332;
  - a NUMBER field from "Sprint 34", "7" and "none" stores 34 and 7, and skips the third with its reason.

## Custom fields for chosen projects (2026-10-22)

Elliot asked for custom fields to be assignable to projects, with a dropdown and removable project chips, and with removals warning the way deletes do.

**Model** (migration `012_custom_field_projects`):
- A field applies to **all projects** (`applies_to_all_projects = 1`), or to the projects listed in the new `custom_field_projects` table. Rows cascade with the field and with the project.
- `custom_field_definitions.project_id` is gone. Fields that had it (made by imports) keep that one project, so existing databases upgrade in place. Rolling back keeps one project per field.
- **Names:** an all-projects field's name is unique among all-projects fields (the old global index, now `WHERE applies_to_all_projects = 1`). A field for chosen projects can't share a name with another such field in any of its projects; the repository checks this, since a list can't be a simple index. As before, a project field may share a name with an all-projects one.

**Repository** (`CustomFieldRepository`):
- Every "which fields does this project have" question already went through `listVisibleToProject`, `getDefinition(id, projectId)` and `getValuesFor*`. Those now read the assignments, so case and suite values, filters, reports, exports, bulk changes, MCP and imports all follow the new scope with no other change.
- Definitions carry `all_projects` and `project_ids` instead of `project_id`.
- `createDefinition` takes `project_ids`, or `project_id` from imports.
- The new `setProjects(id, { all_projects, project_ids }, { force })`:
  - refuses an empty list, an unknown project, or a name clash in a new project;
  - without `force`, reports the projects that would lose values and how many each, and changes nothing;
  - with `force`, it deletes those values, rewrites the assignments, and gives newly covered projects' cases the default. All of this runs in one transaction.
- `seedDefaultValueForAllEntities` can be limited to some projects and skips entities that already have a value.
- Deleting a project (`deleteWithForce`) deletes the fields only it had; a field shared with other projects just loses it.

**API:**
- `PUT /api/v1/admin/custom-fields/:id/projects` (`?force=true`): 200 `{ definition, removed_value_count, seeded_count }`, or 409 `CUSTOM_FIELD_PROJECTS_IN_USE` with `affected_projects` (`project_id`, `project_name`, `value_count`) and a readable `detail`. Audit row `CUSTOM_FIELD_PROJECTS_CHANGED` (from/to and counts).
- `POST /admin/custom-fields` takes `project_ids`.
- Admin responses add `projects` (id and name).
- **Breaking change for API readers:** `CustomFieldDefinition` replaces `project_id` with `all_projects` and `project_ids`, and the list's `project_name` (added this morning) is gone.
- The import wizard's field options keep `project_id` (null for all-projects fields).
- 113 documented routes.

**Admin Panel** (Custom Fields tab):
- A **Projects** row at the top of each field's form. It shows the chips, or an "All projects" chip, plus a dropdown: "Limit to a project…" when the field has all projects, otherwise "Add a project…" with "All projects" and the projects not yet chosen.
- A chip's × removes that project. The last project's × is disabled, with a tooltip saying to delete the field instead.
- For a saved field each change applies at once. A change that would delete values shows the server's warning in the amber banner, with Cancel and "Remove Anyway". The toast reports values removed or defaults applied.
- For a new field the chips are sent with the create.
- The list marks a field for chosen projects as "Condor, Atlas only", or "A, B +2 more".

**Docs:** RFC 01 (ER diagram, tables, scope rule), RFC 03 (route map, `AUTO_CREATE`), CLAUDE.md/AGENTS.md (custom field rules).

Tests:
- `custom_fields_admin_and_values.test.ts` +2:
  - setting projects: limiting a field warns with Atlas's count and changes nothing, then deletes that value with `force`; adding Atlas back seeds its case with the default; all projects again; empty, unknown and missing input get 400;
  - creating for chosen projects: only those cases have the field; names may repeat across projects, but not when a new create or an added project shares one (409); unknown projects get 400; deleting a project deletes its own field and keeps the shared one with the other project.
- `migrations.test.ts` +1: 012 turns a global field into all projects and an imported one into its project; rolling back restores `project_id`.
- Updated for the new shape: `custom_field_definitions` (`project_id` became `all_projects`/`project_ids`; the raw-insert test now checks the all-projects index), `batch_and_xml` (the imported field's assignment), `openapi` (113).

**Verified live** on a production build with two projects, "Condor" and "Atlas":
- A field for all projects with a value in Atlas showed the "All projects" chip.
- "Limit to a project… → Condor" warned "'Team' has 1 value in a project it would no longer apply to: Atlas (1). Those values will be deleted."
- "Remove Anyway" gave "✓ Projects updated. 1 value removed.", the list said "Condor only", and Condor's × was disabled.
- Adding Atlas made both chips removable ("Condor, Atlas only").
- A new field "Gate" limited to Atlas before saving was created as "Atlas only".

704 tests pass; typecheck clean.

## Execute mode's tree shows only the plan's suites (2026-10-22)

Elliot asked that, when executing, the Suite Tree show only the folders that hold cases in the plan.

**Before:** both modes drew the project's whole suite tree. Execute mode showed folders with nothing to run, with "0/0" counts.

**Now** (`App.tsx`, new `suitesContaining` in `utils/suiteTree.ts`):
- In Execute mode, the tree is pruned to the suites holding the run's cases (`workspace.cases`, the same queue the Queue Grid shows), plus every suite above one, so the tree stays connected. A search or filter prunes on top of that, as before.
- Spec mode is unchanged.
- A folder filter (`execSuiteFilterId`) on a suite the tree no longer shows (another plan or run without its cases) is cleared, so it can't hide every case behind an invisible folder. This only happens once the queue has loaded, so a reload doesn't drop a valid filter.

**Docs:** RFC 02 (pane 1).

**Tests:** `apps/web/src/tests/suiteTree.test.ts` +1. `suitesContaining` keeps the suites with cases and their ancestors (a deep one; siblings in two branches; none). Pruning with it drops the suites without cases.

**Verified live** on a production build: a project with Checkout (› Payments, › Cart), Login and Search, and a plan with Payments' and Login's cases. Spec mode lists all five folders. Execute mode lists only Checkout › Payments and Login.

Web tests (49) pass; typecheck clean.

## Docs: stale references after today's changes (2026-10-22)

A sweep for references made stale by today's work:
- `api_roadmap.md`: 113 endpoints (the new `PUT /admin/custom-fields/:id/projects`).
- RFC 04 (`IMPORT_DATA` row), `01_vertical_slices_roadmap.md` and the README: custom fields apply to all projects or chosen ones, and imports create fields for their project. These used to say "project-scoped".

Everything else matched: CLAUDE.md and AGENTS.md are identical; RFC 01/02/03/04, the deployment guide and the API guides describe today's behavior.

## Merged: the Fail/Block notes fix (2026-10-22)

Merged `claude/laughing-khorana-2caa66` (the 2026-10-15 entry above, written in a separate session) into main:
- **Changelog:** the only conflict. Both sides appended entries; they're kept in date order.
- **Route count:** both sides had raised it from 112 to 113, so git merged the line silently, but together they add two routes (`POST /runs/{runId}/auto-close` and `PUT /admin/custom-fields/{id}/projects`). `openapi.test.ts` and `api_roadmap.md` now say 114.
- **Escapes:** the 2026-10-21 entry and one test comment had a real em dash where the text `—` was meant (decoded when they were written); restored.

711 tests pass; typecheck clean.

## Agent tokens: MCP only; tokens describe themselves; an HTTPS hint (2026-10-23)

Elliot connected Claude Code to his Docker Testify over MCP with an API token. The MCP config said `https://localhost:3001/mcp`, so the connection failed. The assistant then took the token from its config file and used the REST API instead, and it hedged that the project list "may not be complete". That exposed three issues, all fixed; Elliot chose **both** as the default for new tokens.

**1. An agent's token worked on the whole REST API, stepping around MCP's limits.**
- **The gap:** MCP's protections for agents hold only on `/mcp`: cases an agent creates are DRAFT (`specEditing.ts` checks `internalVia(request) !== 'mcp'`), there are no approve, deprecate, restore or delete tools, and changes are marked "via Testify MCP". The same token used on REST routes had none of them.
- **The fix:** a token now has `interfaces`: `BOTH` (the default, and what existing tokens keep), `MCP` or `REST`.
  - Migration `013_api_token_interfaces`; `API_TOKEN_INTERFACES` in `packages/core/src/rbac/registry.ts`.
  - Checked in `authenticateApiToken` (`middleware/auth.ts`), after the project and route checks. An MCP-only token passes on `/mcp` and on the requests MCP's write tools make for it (`internalVia(request) === 'mcp'`); anything else gets `403 TOKEN_INTERFACE_NOT_ALLOWED` (with `token_interfaces`). A REST-only token is refused on `/mcp`.
  - `POST .../api-tokens` takes `interfaces` (400 for an unknown value); token answers and the audit row include it.
- **Admin Panel → API Tokens:** a "Works with" choice in the New Token form ("REST API and MCP" / "MCP only" / "REST API only", each with a one-line hint; MCP only says it's for an AI agent). The list marks MCP ONLY or REST ONLY tokens.

**2. A token's scope was a guess over REST.**
- `GET /auth/me` with a token returns `api_token` with `name`, `capabilities` (what it was given; `permissions` stays what it can do now), `interfaces` and `expires_at`. It used to give only id and project.
- `GET /projects` with a token, and MCP's `list_projects`, add `api_token: { id, name, project_id, interfaces, note }`: "This API token is bound to one project, so only that project is listed." (`apiTokenScope` in `middleware/auth.ts`). A signed-in user's list is unchanged.

**3. http vs https wasn't explained for local use.**
- **Docs:** the MCP guide (`reports_api_and_mcp.md`) explains that Testify serves plain HTTP behind an HTTPS proxy, so a local or Docker instance is `http://localhost:3001/mcp`. It has troubleshooting for "TLS handshake failed / EPROTO", 401, and the two 403s. `deployment.md` says the same.
- **The log:** `registerHttpsOnHttpHint` (`observability.ts`) recognises a TLS handshake (first byte 0x16) arriving at the HTTP port, through the server's `clientError`, and logs a warning (`event: https_on_http_port`) at most once a minute: use `http://`, or put an HTTPS proxy in front.
- Testify still doesn't serve HTTPS itself. HTTPS remains the proxy's job, as designed.

**Docs:** RFC 04 (token rules 7 and 8; threat model #7), RFC 03 (error codes), `api_getting_started.md` (choosing where a token works; `/auth/me`), `reports_api_and_mcp.md`, `deployment.md`, `api_roadmap.md` (decision), CLAUDE.md/AGENTS.md.

Tests:
- New `apps/server/tests/api_token_interfaces.test.ts` (6):
  - a token works on both by default;
  - an MCP-only token lists its project through MCP (with `api_token`), creates a DRAFT through MCP's `create_case`, and gets 403 `TOKEN_INTERFACE_NOT_ALLOWED` on `GET /projects`, `/auth/me`, a project's cases and `POST .../cases`;
  - a REST-only token is refused by MCP;
  - an unknown value is a 400;
  - `/auth/me` describes the token exactly, `GET /projects` carries `api_token` for a token and not for a user;
  - the token list shows `interfaces`.
- `observability.test.ts` +1: a real TLS handshake to a listening server logs the hint once for two attempts; a malformed plain request doesn't.
- `migrations.test.ts` +1: 013 gives an existing token `BOTH`; rolling back removes the column.

## API audit, part 1: values the database can't store answer 400, not 500 (2026-10-23)

Elliot asked for a critical audit of the API (probed live on a throwaway build with the demo data). Its first finding: ordinary bad input crashed requests with a 500, and in CI uploads one bad value failed the whole upload. The server log showed three causes: a NUL character in text (PostgreSQL text can't hold one), text longer than its column, and numbers past an `integer` column. This pass fixes them. The other findings, and the decisions Elliot made on them (tokens can't hold `PROJECT_DELETE`, with no trash; unknown fields are refused; an optional `Idempotency-Key` on the three result routes, kept 24 hours), are listed in `api_roadmap.md` ("API audit, 2026-10-23"), to be fixed next.

**NUL characters** (`apps/server/src/storableInput.ts`, `registerNulGuard`):
- **Refused by default:** a `preValidation` hook checks every request's path parameters, query string and JSON body before the route runs. A NUL gets `400 INVALID_REQUEST` naming each field (`title`, `steps[1].action`, `q`, `caseId`; the web app's wildcard path is `path`). It used to be a 500 on nearly every write, on search, and even on sign-in (the username lookup).
- **Removed instead** on routes marked `config: { stripNul: true }`: the result routes (one result, JSON batches, JUnit uploads), the import routes, and `/mcp`. There the text is captured test output, another tool's file or what an agent read; a stray NUL is common there and shouldn't cost the result.
- **Imports:** multipart files aren't parsed when the hook runs, so the parsed tree is cleaned afterwards (`storableSuites`, below). The multipart settings field is cleaned too.
- `withoutNul`, `nulFields` and `hasNul` live in core's new `limits` module. They also look inside a parsed query string, whose prototype isn't `Object`'s (found live: the first version missed `?external_id=SHOP%00-1`).

**Lengths:**
- **Enforced body schemas** now carry `maxLength`, so the limits are enforced and shown in `/docs`:
  - project, plan and run names: 255;
  - a run's `release_date`: 30;
  - a user's `username`: 100, and `email`: 255 (`POST /admin/users`, `PATCH /auth/me`);
  - role names: 100.
- **Custom field definitions** (handler-validated) are checked by `definitionSizeProblems` in `routes/customFields.ts`, on create and update:
  - `name`: 100; `field_label`, `option_label` and `option_value`: 255;
  - option positions must be storable whole numbers.
- **The validation-pattern limit** was 500 in `checkValidationPattern`, but the column is `varchar(255)`, so a 256-500 character pattern passed the check and then failed. It's now 255; the Admin Panel input says 255 too.
- **Suites nest at most 27 levels deep** (`MAX_SUITE_DEPTH`). The materialized `path` is `varchar(1000)` at 37 characters a level. `TestSuiteRepository.create` and `move` refuse deeper with "Suites can be nested at most 27 levels deep." (400), and so does an import.
- **A suite's `position`** must be a storable whole number (create and update). `1e12`, `1.5` and `"abc"` were 500s.

**Numbers:**
- **Batch item `duration_ms`** is at most 2,147,483,647 (about 24.8 days, the `integer` column; `MAX_DB_INTEGER`). Over that, the item is refused with its reason, and the rest of the batch is recorded. Step numbers have the same cap, in single results and batches.
- **JUnit `time`** over that limit (usually milliseconds written as seconds, e.g. `time="3000000"`) now records the result with no duration, as a missing or unreadable time already did. It used to fail the whole upload.
- **NUMBER custom fields:** migration `014_custom_field_numbers_double` widens `custom_field_values.number_value` from `real` to `double precision`.
  - Found while fixing the crashes: `real` keeps about 7 significant digits (123456789 was stored as 123456792), and nothing past about 3.4e38 (a larger number was a 500).
  - Values saved before keep the rounding they got.

**Imports** (`storableSuites` in `packages/core/src/ingestion/importFieldValues.ts`, applied after parsing in the dry run and execute):
- NULs are removed.
- Suite names are cut to 255, as titles already were.
- A case id over 100 characters (`external_id` is `varchar(100)`) is dropped with a new `CASE_ID_TOO_LONG` warning; the case gets the next PREFIX-n.
- A suite order that isn't a storable whole number becomes 0.

**Safety net:** the global error handler turns PostgreSQL's data exceptions into `400 INVALID_REQUEST` with a plain message ("A value in the request is too long to store.", and similar), instead of a 500. The codes are 22001 (too long), 22003 (out of range), 22021 (bad character), 22P02, 22007 and 22008 (`unstorableValueMessage`).
- It logs a warning (`event: unstorable_value`, the SQLSTATE and the route, never the value), so the missing check can be added.
- Known to reach it: an import that auto-creates a field from a column name over 100 characters.

**Docs:**
- CLAUDE.md/AGENTS.md: layout, the suite depth, the validation conventions.
- RFC 01: suite depth; `number_value`.
- RFC 03:
  - §4: NULs and limits;
  - JUnit `time`;
  - the import table: suite names and `CASE_ID_TOO_LONG`.
- `api_getting_started.md`: JUnit `time`.
- `api_roadmap.md`: the audit's findings and decisions.

Tests:
- New `apps/server/tests/storable_input.test.ts` (9):
  - NULs refused, naming the field: suite, plan and project fields, token name, field label, a nested step, search `q`, a query filter, a path id, sign-in;
  - NULs removed from a JSON batch, a JUnit file (raw NUL in a name, a message and a failure's text) and an MCP `create_case`;
  - 13 over-long names refused, naming the field, and the 300-character pattern;
  - a batch with one over-long duration and one huge step number: 207, those items refused, the other recorded;
  - suite positions;
  - JUnit times `3000000` and `1e12` recorded without a duration;
  - 27 levels of suites fine, a 28th and a move under the deepest refused;
  - NUMBER values 123456789.25 and 1e39 stored exactly;
  - an import with NULs, a 300-character suite name and a 150-character id;
  - a 28-deep import refused;
  - the safety net, through the import with a 120-character column name.
- New `packages/core/tests/limits.test.ts` (6): `nulFields`/`withoutNul`, including a null-prototype query object; `storableSuites`; the JUnit duration cap at exactly `MAX_DB_INTEGER`.
- `migrations.test.ts` +1: 014 stores 123456789.25 and 1e300 exactly; a value saved as `real` keeps its rounding.
- `validationPattern.test.ts`: the limit is 255.
- `production_build.test.ts`: `/%00` is now refused with 400 (naming `path`) before anything is looked up, instead of a 404. Nothing is served either way.

**Verified live** on the dev server with the demo data:
- **The audit's crashes:** all 17 requests that used to answer 500 were rerun. Each now answers 400 naming the field, or is recorded: the over-long batch duration is refused per item (207), the two JUnit times are recorded with no duration, and the JUnit name with a NUL is recorded.
- **A multipart CSV import with raw NUL bytes** in a title and a step imported as "RawNul Case".
- **The server log** has no errors and no `unstorable_value` warnings: every probe was caught by its specific check.

## API audit, part 2: API tokens can't delete their project (2026-10-23)

The audit's second finding: a token could be given `PROJECT_DELETE`, and then `DELETE /projects/{id}?force=true` removed the project with every case, plan, run and result. The warn-then-confirm step protects people in the app, but a script just sends `force=true`, and there's no undo. A leaked CI token with that permission could wipe a project.

- **Decided with Elliot:** `PROJECT_DELETE` joins `TOKEN_EXCLUDED_PERMISSIONS` (`packages/core/src/rbac/registry.ts`), with the reason "deleting a project removes everything in it for good, so only a person does it". There's no trash for deleted projects.
- **What follows from the existing rules:**
  - asking for it when creating a token is `400 CAPABILITY_NOT_GRANTABLE`;
  - the API Tokens tab no longer offers it, since the server leaves it out of `issuer_capability_ceiling`;
  - a token that already holds it loses it on its next use, so its delete gets `403` naming `PROJECT_DELETE`.
- **The refusal's message** now gives each permission's own reason: "Can't be given to a token: PROJECT_DELETE (deleting a project removes everything in it for good, so only a person does it)." It used to say that every excluded permission was about working outside the token's project, which isn't true of this one. Found in the live check.
- **Not changed:** `SPEC_DELETE` (deleting suites and cases) stays grantable. Deleting many cases is a normal agent or script job, and it was outside this decision.
- **Docs:** CLAUDE.md/AGENTS.md, RFC 04 (token rule 5; the token-leakage threat), `api_roadmap.md`.

Tests:
- `api_token_scope.test.ts`:
  - the excluded list now includes `PROJECT_DELETE` (so minting one is refused and it's not offered);
  - a token holding it from before can't force-delete its project (403), and the project is still there.
- `api_tokens.test.ts`: the "can't give a token more than you hold" test used `PROJECT_DELETE` as the permission a Test Lead lacks. Test Lead now holds every permission a token can have, so the test uses a custom role (API_TOKEN_MANAGE, SPEC_VIEW, EXECUTE_RUN) asking for `PLAN_MANAGE`.

## API audit, part 3: unknown fields are refused, not ignored (2026-10-23)

The audit's fourth finding: mistakes were silently ignored.
- `PATCH /cases/{id}` with `{"tittle": "..."}` answered 200 and changed nothing.
- A report `filter` written `{"filter": [...]}` (for `"filters"`) gave an unfiltered report, with only `filter_applied: false` to show for it.

Decided with Elliot: refuse them, with 400 naming the field. Nothing outside Testify uses the API yet, so this is the cheapest time.

**Request bodies** (`openapi/index.ts`):
- **Every enforced body schema** is closed before it's compiled (`closeObjects`, the same function the test-time response check uses). An object rejects fields it doesn't list, at any depth, shared `$ref` schemas included.
- **Handler-validated bodies** (the routes that check bodies themselves) now get a structure-only check: `fieldsOnly` keeps only `properties`, `items`, `additionalProperties` and `$ref`, closed. They used to get no check at all. The route's own checks still give their specific errors.
- **The error:** `400 INVALID_REQUEST` with `invalid_params: [{ "name": "steps[0].expectd", "reason": "isn't a known field" }]`.
- **Objects meant to hold any keys stay open**, by `additionalProperties`: custom field values in bulk changes, a result's `environment_tags`, report parameters (checked against the catalog, which already refused unknown names), MCP's `params`, and report-email section parameters.
- **A CI batch with a misspelt field is refused whole**, not per item: every item comes from the same script.

**Filters** (`packages/core/src/case-filter/validate.ts`, `reportService.ts`):
- **Unknown keys are refused:**
  - a filter with a key other than `field`, `op` and `value`: `filters[0].values isn't a known field (a filter has field, op and value)`;
  - a report's `filter` with a key other than `q` and `filters`: `filter.filter`.
- **Errors are structured** as `{ name, reason }` (they were strings):
  - search names the field (`filters[1].op`), and reports name it as the parameter (`filter.filters[1].op`);
  - `in_plan` and `verdict` name `test_plan_id` and `test_run_id`.
- **Part of finding 11:** `INVALID_FILTER` from a report used to have the detail "INVALID_FILTER" and blank field names. Its detail now says what's wrong.
- **MCP's `search_cases`** words them the same way (it printed the raw JSON).

**MCP** (`mcpServer.ts`):
- **Unknown arguments:** a tool argument the tool's `inputSchema` doesn't list is refused, with the ones it takes: "search_cases doesn't take 'filter'. Its arguments: project_id, q, filters, ...". The schemas already said `additionalProperties: false`, but nothing checked them when a tool was called.
- **The `/mcp` description** in the spec still said "Every tool is read-only"; it now lists the write tools.

**Changes this forced:**
- **The Admin Panel's custom-field editor** sent a select field's options back as the server lists them, with `id` and `position`, so saving an edited select field would have been refused. It now sends only `option_label` and `option_value`, in order.
- **`position` is gone from the option schema.** The server never read it; the list's order sets the positions.
- **Tests that relied on ignored fields**, now changed:
  - the reports suite sent `runner_info.bogus`, to show it was dropped;
  - the end-to-end loop sent the old `execution_duration_ms` on a manual result;
  - a reports test sent `duration_ms` on a manual result to show it was ignored, and now expects the 400.
- **Not changed:**
  - query strings: an unknown query parameter is still ignored, since browsers and tools add their own (cache-busters).

**Checking the web app:**
- **Every request body it sends** (48 `JSON.stringify` calls) was compared with its route's fields in the spec. The only mismatch was the custom field options above.
- **Live, at `127.0.0.1:3000`** against the dev server with the demo data, signed in as the dev admin:
  - created a select field and edited it, label and options;
  - turned a case into a draft and changed its priority, summary, steps and a custom field value;
  - failed a case in Execute mode with a note;
  - searched.
- **The server log** showed no 400 in the session (only the expected 401s before sign-in).
- **Probed live:** `PATCH {"tittle"}`, a report `filter` under `"filter"`, and MCP `search_cases` with `filter`. All three were refused, naming the field.

**Docs:**
- CLAUDE.md/AGENTS.md: the route-schema convention.
- RFC 03 §1: validation.
- `api_getting_started.md`: unknown fields in CI uploads.
- `reports_api_and_mcp.md`: filter keys; MCP arguments.
- `api_roadmap.md`: finding 4 done, 11 in part.

Tests:
- New `apps/server/tests/unknown_fields.test.ts` (4):
  - handler-validated and enforced bodies, nested fields, two at once, a shared `$ref` (permission overrides), a select field's options with `id`/`position`, and a CI batch;
  - what stays open (environment tags, bulk custom fields, where the route reports `UNKNOWN_FIELD` itself);
  - report filters: `filter.filter`, `filter.filters[0].values`, the readable detail, an op error named `filter.filters[0].op`, and a correct filter applied;
  - MCP: an unknown argument refused naming the ones it takes, and an unknown key inside a filter named.
- `caseFilter.test.ts`: errors are checked by name, and a filter with `values` is refused.
- `case_search.test.ts`: the error names `filters[0].value`, and the detail starts with it.

## API audit, part 4: Idempotency-Key on the result routes (2026-10-23)

The audit's third finding: re-sending the same CI upload recorded every result twice. A retry after a network error inflates history, trends and flaky counts.

**Decided with Elliot:**
- an optional `Idempotency-Key` header, rather than de-duplicating by content (that would silently drop a genuine re-run whose report has no times);
- on the three result routes (one result, JSON batch, JUnit; each into a run and into a plan's run by name);
- kept 24 hours.

**How it works** (`apps/server/src/services/idempotency.ts`; RFC 03 §3.5):
- **Ownership:** a key belongs to its caller (`user:<id>` or `token:<id>`), the project and the route. Two projects' CI jobs both using `build-42` never meet, and nobody is answered from another caller's request. It's checked after the permission check, so a revoked token gets nothing back.
- **The first request** inserts the key as `IN_PROGRESS` (`INSERT ... ON CONFLICT DO NOTHING` on the unique scope), before its route runs.
- **The answer:** the route-level `onSend` keeps a 2xx answer (status and body; 207 included) as `COMPLETE`. Any other answer deletes the key, so a retry after fixing the problem (a closed run reopened, say) runs.
- **The same request again** gets the kept answer with `Idempotent-Replayed: true`. "The same" is a SHA-256 of the route's ids, the sorted query string and the body. The route doesn't run, so nothing is recorded, and no webhook or audit row repeats.
- **A different request with the key** gets `422 IDEMPOTENCY_KEY_REUSED`. A script that reused one key for several files (or for a re-run of the build) would otherwise lose those results.
- **A request while the first is still running** gets `409 IDEMPOTENCY_KEY_IN_USE` with `Retry-After: 2`.
- **A key held for over 10 minutes** means its request never finished (the server stopped). The next request with it takes it over and runs; only one retry can, through a compare-and-set on `created_at`. Its results may or may not have been saved, which the docs say.
- **The key itself** is 1-255 printable ASCII characters, plain or quoted as the IETF draft writes it (`"abc"` = `abc`). Anything else gets 400 naming `Idempotency-Key`.
- **Storage:** migration `015_idempotency_keys`, in the database, so several server instances share it. It cascades with its project. An expired key is deleted when it's used again, and every expired key hourly, from the server's startup (`purgeExpiredIdempotencyKeys`).
- **Not covered:** MCP's `record_result`. MCP calls are JSON-RPC, and agents' retries are a separate question.
- **Without the header**, nothing changes.

**Docs:**
- RFC 03: a new §3.5, and the two codes in §4.2.
- RFC 01: the `idempotency_keys` table.
- `api_getting_started.md`:
  - retries;
  - the GitHub Actions example now sends `Idempotency-Key: ${{ github.run_id }}-${{ github.run_attempt }}-report.xml` with `curl --retry 3`;
  - the two codes in the error table.
- `reports_api_and_mcp.md`.
- CLAUDE.md/AGENTS.md: the results rule; services.
- `api_roadmap.md`: finding 3 done.
- The OpenAPI spec documents the header and the 409/422 on all five routes.

Tests:
- New `apps/server/tests/idempotency.test.ts` (10):
  - a replay: the same status and body, marked replayed, the results recorded once, one webhook delivery queued, not two; without a key a repeat still records;
  - JUnit into a run by name: one run, one result, `run.created: true` in both answers, quoted and plain key the same;
  - the same key with a different body or a different query: 422, nothing recorded;
  - a failed request (run closed) frees the key, and the retry after reopening runs;
  - the same key from a token and on the JUnit route are separate keys;
  - one result at a time: the same result id back;
  - in progress: 409 with `Retry-After: 2`; held over 10 minutes: taken over; expired: free again;
  - four concurrent retries: 201s and 409s, the results recorded once;
  - a project's keys go when it's force-deleted;
  - bad keys (256 characters, `""`, non-ASCII) refused, naming the header.

**Verified live** on the dev server with the demo data, using real `curl` and a REST-only CI token:
- the first JUnit upload into `run_name=Build 900` answered 201 and created the run;
- the retry with the same key answered 201 with `idempotent-replayed: true` and the same summary;
- the same key with a changed file answered `422 IDEMPOTENCY_KEY_REUSED`;
- the run has 2 results, not 4.

## API audit, part 5: CI batches up to 50 MB, and a 413 that says the limit (2026-10-23)

The audit's fifth finding: JSON bodies were capped at Fastify's default 1 MB, while the docs promise batches of 5,000 results with stack traces up to 100,000 characters each. A batch of a few dozen failures with real stack traces was refused. The 413 said only "Request body is too large".

- **JSON batches** (`POST /runs/{runId}/results/batch` and `/plans/{planId}/results/batch`) take up to 50 MB (`BATCH_BODY_LIMIT_BYTES`), the same as a JUnit file. CI has one number to remember. JUnit routes now set the same `bodyLimit` on the route as on their parser, so a 413 can read it.
- **Other requests** keep 1 MB.
- **Every 413** from the global error handler now says the route's limit, with the same code: "The request body is larger than this address accepts (1 MB). Send less at once, e.g. split the results into several requests.", with `limit_bytes`. Imports keep their own `IMPORT_TOO_LARGE`. This is the 413 part of finding 11.
- **Docs:**
  - `api_getting_started.md` (limits);
  - RFC 03 (§7.2 and the build table);
  - CLAUDE.md/AGENTS.md (limits);
  - `api_roadmap.md` (finding 5 done; 11 now only the token message);
  - the spec: the batch routes' 413 and description.

Tests:
- `batch_results.test.ts` +1: 40 failures with 60,000-character stack traces (about 2.4 MB) are recorded.
- `api_conventions.test.ts`: a single result over 1 MB gets 413 with `limit_bytes: 1048576` and "(1 MB)" in the detail.

**Verified live** on the dev server with the demo data:
- a 3.0 MB batch of 35 failures with 90,000-character stack traces was recorded (201);
- a single result with 1.1 MB of notes got the new 413.

## API audit, part 6: clearer errors and HTTP basics (2026-10-23)

Findings 11, 12 and 14, all small. (Finding 11's filter and 413 parts came with parts 3 and 5.)

**Something that isn't a token** (finding 11):
- A random string, a typo or a cut-off paste in `Authorization: Bearer` used to get `401 SESSION_ENDED`, "your sign-in has ended", for something that never was one.
- Now `verifyJwt`'s reasons "Token missing", "Malformed token", "Invalid payload encoding" and "Missing subject claim" get `401 INVALID_TOKEN`: "this isn't a Testify API token (tf_ci_...) or sign-in token. Send one as Authorization: Bearer <token>." (`middleware/auth.ts`).
- A real sign-in token that stopped working (signed with another key, or expired) still says the sign-in ended. The web app signs out on any 401 either way.

**HTTP basics** (finding 12):
- **`WWW-Authenticate`:** every 401 carries `WWW-Authenticate: Bearer realm="Testify"`, which HTTP requires and clients use to know what to send (`sendError`). When a credential was sent and doesn't work, it adds `error="invalid_token"` (RFC 6750). Bearer never makes a browser show a password prompt.
- **405:**
  - An API address that exists, under the wrong method (`POST` on a case, `PUT` where it's `PATCH`), gets `405 METHOD_NOT_ALLOWED` with `Allow` listing the methods it takes: "POST isn't allowed on /api/v1/cases/...; it takes GET, HEAD, PATCH, DELETE." It used to be a 404, which said the address was wrong.
  - `unknownAddress.ts` matches the path against the registered routes. It serves both not-found handlers (with and without the web build). Only `/api` and `/mcp` addresses; anything else is still a 404.
- **The login answer** gives `expires_at` (7 days at most) and `idle_timeout_seconds` (8 hours unused), so a script knows when to sign in again.

**Project settings** (finding 14):
- `settings` is now an object in every project answer: the project list, one project, create and change. It was JSON text inside the JSON there (`"{\"allow_draft_plan_linking\":false}"`), and an object only in the spec tree.
- `projectOut` in `routes/projects.ts` parses it, and the spec's `Project` schema says it's an object. The web app read it only from the spec tree; its smoke test's fake API now sends an object too.

**Docs:**
- RFC 03 (§4.2: `INVALID_TOKEN`, `WWW-Authenticate`, 405; §7.1: the login answer).
- `api_getting_started.md` (the error table; sign-in expiry).
- CLAUDE.md/AGENTS.md (errors; layout).
- `api_roadmap.md` (11, 12 and 14 done).

Tests (`api_conventions.test.ts`):
- not a token: `INVALID_TOKEN` and its message;
- 405 on a case address, with `Allow: GET, HEAD, PATCH, DELETE` and the detail; `Allow: POST` on the batch route; a non-API address still 404;
- `WWW-Authenticate` with and without `error="invalid_token"`, and none on a 404;
- the login's `expires_at` about 7 days ahead and `idle_timeout_seconds` 28800;
- `settings` an object in one project, the list and a created project;
- the old `PUT /plans/{id}` is now 405 rather than 404.

**Verified live** on the dev server with `curl`:
- `Bearer garbage` got 401 `INVALID_TOKEN` with `www-authenticate: Bearer realm="Testify", error="invalid_token"`;
- `POST /api/v1/health` got 405 with `allow: GET, HEAD`;
- the login answer had `expires_at` a week ahead and `idle_timeout_seconds: 28800`;
- `settings` came back an object.

The web app at `127.0.0.1:3000` signed in and loaded the demo project.

## API audit, part 7: results by readable id, no future dates, refused webhook addresses fail at once (2026-10-23)

Findings 7, 9 and 16.

**One result by its case** (finding 7):
- **Before:** `POST /runs/{runId}/results` needed `test_plan_case_id`, the case's link to the plan, while every other route takes a case id or a readable id like `DEMO-8`. A script had to look the link up first.
- **Now:** it also takes `test_case_id`, the case's id or readable id. Readable ids are already resolved by `caseRefs.ts` for any `test_case_id`.
  - The route finds the case's link in the run's plan; a case not in it is a 404.
  - Exactly one of the two: neither or both is `400 INVALID_RESULT` naming `test_case_id`.
  - The insert, audit row and answer use the resolved link.
- **The web app** keeps sending `test_plan_case_id`.

**No results from the future** (finding 9):
- A batch item with `executed_at` more than 5 minutes ahead of the server is refused, that item only: "can't be in the future (check the CI machine's clock)". A result from 2099 would have been the case's latest for decades and bent every trend.
- The 5 minutes allow for a CI machine's clock running a little fast.

**Webhooks to a refused address** (finding 16):
- **Before:** a delivery whose address the rules refuse when connecting (a name that resolves to a local address, after DNS) was retried like a network failure, for about 11 hours. It could never succeed.
- **Now:** it's `FAILED` on its first attempt, with "Not retried: change the webhook's address" (`WebhookTargetError` in `services/webhooks.ts`). It still counts towards pausing the webhook.

**Docs:**
- RFC 03:
  - §2.2: the case, and a duration on a manual result now being refused (since part 3);
  - §3.1: `executed_at`;
  - §7: retries.
- `api_roadmap.md`: 7, 9 and 16 done.

Tests:
- New `apps/server/tests/results_by_case.test.ts` (2):
  - by readable id and by case id (201, the right link), the link still working;
  - neither or both refused;
  - a case outside the plan 404;
  - a batch with a 2099 date (refused, that item only), 2 minutes ahead and a day ago (both fine).
- `execution_validation.test.ts`: the missing-case error names `test_case_id`.
- `webhooks.test.ts`: the delivery refused after DNS is `FAILED` after one attempt, with the new message.

**Verified live** on the dev server with a CI token:
- a result for `DEMO-3` recorded by readable id (201);
- a batch item dated 2099 refused with its reason (207).

The refused-address case needs a public name that resolves to a local address, so the test covers it.

## API audit, part 8: a plan's runs are paged (2026-10-23)

The audit's sixth finding: lists that grow weren't all paged. The one that matters is `GET /plans/{planId}/runs`: CI creates a run per build, so a nightly plan gains about 365 a year, all sent in one answer.

- **The runs list** is paged like the other growing lists: `limit` (default 100, at most 500) and `cursor` in, `next_cursor` out. Newest first, keyset on `created_at` and `id` (`TestRunRepository.listPage`). A cursor it didn't give out is `400 INVALID_CURSOR`.
- **The web app** follows every page (`fetchAllPages` in `apps/web/src/api/pages.ts`, asking for 500 at a time), so the Run menu and the export dialog still list every run. `api.planRuns` takes `limit` and `cursor`.
- **What stays whole, and why:**
  - **A plan's cases (the Execute queue, `GET /plans/{planId}/cases`):** it's the plan's own chosen cases, the queue shows them all, and paging would only mean fetching every page. Its answer also carries the plan's runs; that's the one place they're still sent whole.
  - **The spec tree:** the tree view needs every suite.
  - **Users:** they stay few.
- **Docs:**
  - RFC 03 (§1.1 paging, the route map);
  - CLAUDE.md/AGENTS.md (the list of paged lists);
  - `api_roadmap.md` (finding 6 done).

Tests:
- `api_lists.test.ts` +1: three new runs; a page of 2, newest first, then the rest; together the same as the whole list; the seed's run last; `INVALID_CURSOR`; `limit=501` refused.

**Verified live:**
- the demo plan, given 600 extra runs, answered 100 with a `next_cursor`;
- the web app at `127.0.0.1:3000` fetched two pages (`limit=500`, then the cursor), and its Run menu listed all 608, from "CI build 600" to "Run 1.0.1".

## API audit, part 9: MCP takes project prefixes; runs carry their counts (2026-10-23)

The audit's seventeenth finding, two small gaps for agents and dashboards.

**MCP: a project by its prefix.**
- **Before:** every MCP tool's `project_id` had to be the internal id. An agent that knew the project as `DEMO` (from case ids like `DEMO-8`) got "Project 'DEMO' not found" and had to call `list_projects` first.
- **Now:** `requireProject`, which every tool goes through (write tools too), finds a project by id or, failing that, by prefix, in any case (`DEMO`, `demo`). It returns the id, so the REST calls behind the write tools are unchanged.
  - A token still only reaches its own project.
  - An unknown one says "give its id or prefix".
  - The `MCP_WRITE` audit row resolves the prefix to the project too.
  - Every tool's `project_id` is described as "its id or its prefix (e.g. SHOP)".

**Runs carry their counts.**
- **Before:** a dashboard showing a plan's runs with pass rates needed a `run_summary` report per run.
- **Now:** each run in `GET /plans/{planId}/runs` has a `summary`: `total`, `passed`, `failed`, `blocked`, `skipped`, `untested`, `other`, `pass_rate` and `completion`.
  - It's worked out by the same rule (`getFinalResultsForRuns`, each case's latest result in the run) and the same `summarizeVerdicts` as the run summary report, for the page's runs in one query.
  - The `Run` schema lists it as in-list only.

**Docs:**
- `reports_api_and_mcp.md` (prefixes);
- RFC 03 (the route map);
- `api_getting_started.md` (the runs example);
- `api_roadmap.md` (17 done; only 13 left to fix, and 8, 10 and 15 wait on Elliot's call).

Tests:
- `mcp.test.ts` +1: `list_plans_and_runs` with `SHOP`, `shop` and the id; `search_cases` with `SHOP`; an unknown prefix's message.
- `api_lists.test.ts` +1: after a batch (one case re-run, its latest counting), the listed run's `summary` equals the `run_summary` report's, field by field.

**Verified live** on the dev server with the demo data:
- an MCP-only token's `list_plans_and_runs` with `project_id: "DEMO"` answered the demo's plan;
- the runs list showed Run 1.0.8 at 12 cases, 6 passed, 3 failed, 2 untested, pass rate 0.6, and the runs before it likewise.

## API audit, part 10: operationIds and documented 400s (2026-10-23)

The audit's thirteenth finding: the OpenAPI spec had no `operationId` on any of its 114 operations, so Postman and client generators made up names. Several write routes didn't document the 400 that any of their fields can cause, now including a field the route doesn't take (part 3).

- **Every documented route's `operationId`** comes from its summary when the route is registered (`operationIdFrom`, `completeOperation` in `openapi/index.ts`):
  - camelCase, with articles and possessives dropped: "List a plan's test runs" → `listPlanTestRuns`, "Record results from a JUnit XML file" → `recordResultsFromJunitXmlFile`;
  - a GET named by a noun gets `get`: "A project" → `getProject`, "A project's webhooks" → `getProjectWebhooks`.
  - Five read badly and are named in their schema: `getMe`, `updateMe`, `listPermissions`, `listImportFieldOptions`, `listSearchFields`.
  - Deriving them keeps them in step with the summaries. A route can always set its own.
- **Every route with a body or a query string** documents a 400 ("`invalid_params` names each problem field, including a field the route doesn't take"), added where it was missing.
- **`openapi.test.ts`** now checks:
  - every operation has an `operationId` in camelCase;
  - they're all unique;
  - every operation with a body or query parameters documents a 400.
- **Docs:** CLAUDE.md/AGENTS.md (the route-schema convention); `api_roadmap.md` (13 done; only 8, 10 and 15 are left, waiting on Elliot's decisions).

**Verified live:** the dev server's `/docs/json` has an `operationId` on all 114 operations, and no operation with a body or query lacks a 400. `/docs` loads.

## API audit, part 11: Elliot's three decisions (2026-10-25)

The last three findings needed Elliot's call. He chose:

**Finding 8, edits overwriting each other:** not now. Nothing outside Testify uses the API yet, and an optional `If-Match` (an ETag from `updated_at`, answering 412) can be added later without breaking any client. Recorded in `api_roadmap.md`.

**Finding 10, a limit for signed-in users:** 1,200 requests a minute per user, like tokens.
- `rateLimits.user` (`USER_REQUESTS_PER_MINUTE`) is checked in `authenticateRequest` once a sign-in is accepted.
- It's counted once per request, and not for the requests a bulk change or MCP tool makes for its caller.
- Over it: `429 RATE_LIMITED` with `Retry-After`, "Too many requests from this user: the limit is 1200 per minute."
- Nobody clicking comes near it; it stops a runaway script that signed in with a password. Before, only tokens were limited.

**Finding 15, a token learning that another project's item exists:**
- **Before:** a token naming anything in another project got `403 TOKEN_PROJECT_MISMATCH` naming that project, while a made-up id got 404. So the 403 confirmed the item existed.
- **Now:** it's `404 NOT_FOUND` ("Not found in this API token's project (<its project>). An API token works only in the project it was made for.") from `sendNotInTokenProjectError`, still checked centrally (`authenticateApiToken`, and the batch route's own check).
- It no longer names the other project. The message still points a CI job at the right place.
- `TOKEN_PROJECT_MISMATCH` is gone from the API.

**Docs:**
- CLAUDE.md/AGENTS.md (tokens; limits);
- RFC 03 (§1, §4.2, §7.2);
- RFC 04 (token rule 3, the flow diagram, rule 8, the threat model);
- `api_getting_started.md` (errors; limits);
- `reports_api_and_mcp.md`;
- `api_roadmap.md` (8 decided, 10 and 15 done, three decisions; the audit is finished).

Tests:
- `rate_limits.test.ts` +1: with the user limit at 3, a bulk change of three cases counts once; the fourth request is 429 with the message and `Retry-After`; another user and a token are unaffected.
- The tests that expected 403 `TOKEN_PROJECT_MISMATCH` now expect 404:
  - `api_reads` (and that the detail doesn't name the other project);
  - `api_lists`, `reports`, `report_email`, `project_scoping`, `batch_and_xml` ×2.

**Verified live** on the dev server:
- a token asking for another project's real plan got 404 with the new message, not naming it; a made-up plan id got the route's own 404;
- 2,000 quick requests as the admin:
  - a first run of 1,201 all passed, since the allowance refills evenly at 20 a second;
  - a second run, started with that allowance nearly spent, got 415 answers and then 429s with `Retry-After: 1` and the message.

## TestLink-compatible API, phase 1: paths, keys and TestLink's answers (2026-10-26)

Elliot's boss, Dave, has built a REST API on TestLink (v1, v2 and custom versions, 29 endpoints) that his scripts, AI tooling, metrics page and SWAG editor use. For the company to use Testify instead, those clients must keep working. Testify will answer that API as TestLink does: the design, the mapping and what can't be exact are in the new `docs/testlink_compat_api.md`, and it's step 10 of `api_roadmap.md`.

**Decided with Elliot:**
- drop-in: only the host changes (TestLink's paths, numeric ids, bodies, answers and errors);
- a per-user key, as TestLink's;
- an approved case edited through it gets a new DRAFT, as with MCP;
- TestLink's whole history is migrated, keeping its ids.

It's built in six phases. This is the first: everything the endpoints will stand on.

**Paths and answers** (`apps/server/src/testlinkCompat/`):
- One plugin per version under `/lib/api/rest/v1`, `/v2` and `/custom`, from one route table where each route lists its versions (custom ⊇ v2 ⊇ v1, as Dave's `x-versions`).
- TestLink's envelope: `{status: "ok"|"ko", message, ...}`. Problem details from Testify's shared checks (the NUL guard, body limits, the rate limit) are rewritten into it (`problemToEnvelope`). An unknown path is TestLink's `404 "Route GET <path> not found"`.
- The test routes, word for word: `/who` (plain text, no key), `/whoAmI`, and `/superman` (not on v1).
- The routes are hidden from Testify's OpenAPI spec; Dave's `openapi.yaml` describes them.

**TestLink API keys:**
- One per user (migration `016`'s `user_api_keys`): 32 hex characters like TestLink's, stored as SHA-256, with its first 6 characters and last use for display.
- Sent as the `APIKEY` header (v2, custom) or the HTTP Basic user name (v1 takes only that, as TestLink's v1 does).
- It acts as its user with their permissions, counts against the per-user limit, and works only on these paths, never on `/api` or `/mcp`.
- A missing or wrong key, or a disabled user, gets TestLink's `400 {"status":"ko","message":"authentication error"}`.
- **Routes:** `GET`/`POST`/`DELETE /api/v1/auth/me/testlink-key` (tokens refused), and `DELETE /api/v1/admin/users/{userId}/testlink-key` (`USER_MANAGE`). Disabling a user removes theirs. The admin users list includes `testlink_key`.
- Audit rows `TESTLINK_KEY_CREATED` and `TESTLINK_KEY_REVOKED` (with `by_admin`), shown in the Security Audit Log.
- **Web:** My Account has a "TestLink API key" section (make, shown once with Copy, two-step Remove, last use). The Admin Panel roster shows a 🔑 TL KEY badge and Remove TL Key (two-step).

**For the later phases:**
- **Numeric ids:** `compat_ids` maps TestLink's numeric ids to Testify's UUIDs. Project, suite, case, version and plan share one sequence, as TestLink's `nodes_hierarchy` does (a `parentID` may be a project or a suite); builds, executions, keywords, custom fields and platforms have their own. New ids are the highest + 1, numbered in one atomic statement per round, so concurrent requests never share one. A first try with an advisory lock didn't hold on the in-memory database, whose one shared connection doesn't isolate transactions. The migration will keep TestLink's ids (`assign`).
- **Project and plan API keys** (`compat_api_keys`), which TestLink uses in URLs: 64 hex characters, made when first asked for, or kept from TestLink.
- **Inner requests as a user:** `innerRequest(..., { asUserId })` with `via: 'testlink'` sends the user's id (`x-testify-internal-user`) instead of a credential. `authenticateRequest` honours it only with the per-process secret, then runs the same checks as a sign-in (`signedInUser`, split out of the JWT path). Audit User-Agents are marked "(via TestLink API)".

**Docs:** `testlink_compat_api.md` (new), CLAUDE.md/AGENTS.md (layout, keys, the error exception, the doc map), RFC 03 (§7.1, new §7.4, the summary), RFC 04 (§4 intro, new §4.4, audit events, the token-leakage threat), `api_roadmap.md` (step 10, four decisions, 118 endpoints).

**Tests:** new `testlink_compat_basics.test.ts` (6):
- the test routes on each version, and `/superman` absent from v1;
- the key forms: `APIKEY`, Basic, v1 refusing the header, wrong, empty and Bearer credentials;
- a key replaced, removed by its user, removed by an admin, and ended by disabling the user; never accepted on `/api`; the audit rows;
- the key never shown after it's made; tokens can't manage keys;
- the envelope for an unknown path, a NUL character and a 429 with `Retry-After`;
- numbering: the shared node space, the build space from 1, carrying on above a kept id (70581 → 70582), concurrent numbering without duplicates, plan keys.

`openapi.test.ts` counts 118 routes. The full suite passes (766), and the type check is clean.

**Verified live** on the dev servers:
- In a separate tab at 127.0.0.1:3000, as admin: My Account made a key, shown once with Copy. The Admin Panel roster showed the TL KEY badge and Remove TL Key.
- With `curl`:
  - `/who` and `/whoAmI` on v1 (Basic), v2 and custom (`APIKEY`) answered TestLink's words;
  - a wrong key got the 400 envelope;
  - v1 refused the header-only key;
  - `/superman` answered on custom, and got the 404 envelope on v1.

## TestLink-compatible API, phase 2: every read, with Dave's query layer (2026-10-26)

Phase 2 of the TestLink-compatible API (`docs/testlink_compat_api.md`, roadmap step 10): every read in Dave's TestLink REST API, answered in TestLink's shapes with TestLink's numeric ids.

**Routes** (`apps/server/src/testlinkCompat/routes/projects.ts` and `spec.ts`):
- `GET /testprojects` and `/testprojects/{id}`: `{id}` is the number or name; v2 and custom also take the prefix.
- `/testprojects/{id}/testplans`, and `/testplans/{apikey}/builds` by the plan's API key (v2, custom).
- `/testprojects/{id}/testcases`: on v2 and custom with `keywords` and `customfields`.
- `/testsuites/{id}/testcases`: `deep`, `customfields`, `cfName`/`cfValue`/`cfMatch`, `nosteps`.
- `/testprojects/{id}/testsuites`: `includeMeta`, `name`/`match`, `activeOnly`, exclusions.
- `/testprojects/{id}/testspec`, `/keywords` and `/customfields`.

**Dave's query layer** (custom-1.4.0) is a pure module, `packages/core/src/testlink/query.ts`, shared by both case lists (and `/testcasemetrics` in phase 4):
- filters, ANDed: `executionType`, `active`, `status`, `importance`, `keyword`, `cfFilters` (equals, contains, exists, and regex with the custom-field 50 ms limit, case-insensitive); `excludeSuiteNames`/`excludeSuiteIds` (a whole subtree, never a requested root);
- shaping: `fields`, `cfCompact`;
- paging by case id: `limit`/`offset`, with `total`, `returned`, `offset`, `has_more` and the ~1 MB cap;
- counting: `countOnly`, `groupBy` (with `"unset"`);
- `suiteIds`.

It engages only when one of its parameters has a value. Postman sends every parameter, most of them empty, and those count as not given, so the answer stays `items` alone, as Dave's notes promise.

**Mapping** (`packages/core/src/testlink/map.ts`):
- importance (CRITICAL and P1 read as 3), execution type;
- a version's status and `active` (DRAFT 1, APPROVED 7, DEPRECATED 5 and inactive);
- plan and build flags (only an ACTIVE plan is open, an ARCHIVED one is inactive; a CLOSED run is a closed build);
- custom field types and values as TestLink's strings (lists joined with `|`);
- keywords are a project's MULTI_SELECT case field named `keywords`, and the estimated duration a NUMBER field named `estimated_exec_duration`; neither is listed among the custom fields.
- `matchesValidationPattern` takes RegExp flags (`'i'` here).

`projectData.ts` loads a project's suites, cases (latest versions, steps), custom fields and keywords in a few queries, and shows them as TestLink rows. Rows not yet numbered get numbers in the order they were made: the first try numbered them in external-id order, so SHOP-1010 came before SHOP-102.

**Who sees what:**
- A project is visible with `SPEC_VIEW` or `EXECUTE_RUN` there (as Testify's own list).
- Its specification needs `SPEC_VIEW`; without it the answer is `403 "Insufficient rights"`.
- Anything else is TestLink's not-found: `404 {"status":"error","message":"No Test Project identified by 'X'!","item":null}`.

**Chosen without the real TestLink to compare against,** each listed in the doc for the phase 6 parity check:
- 404 for not found;
- `[]` for empty lists;
- `tc_external_id` as the number on the version;
- a few extra fields (`active`, the projects' and plans' `api_key`, `testproject_id`, `testplan_id`);
- the `groupBy` answer's shape;
- checkbox and date values.

**Tests:**
- `packages/core/tests/testlinkQuery.test.ts` (14): each filter, exclusions and overlapping roots, paging, `countOnly`, `fields` and `cfCompact`, `groupBy` with `"unset"` and suites, the 1 MB cap, a suite's legacy parameters, refused parameters, a regex stopped by the time limit, the suite tree with meta, by name and excluded, and the value mapping.
- `apps/server/tests/testlink_compat_reads.test.ts` (8), on data from the new shared `testlinkFixture.ts`:
  - each route's shape and ids across versions;
  - v1 without keywords, custom fields or prefixes;
  - Dave's documented "automated count";
  - groups, pages and fields;
  - empty Postman parameters;
  - refused parameters;
  - a suite's `cfName` filter;
  - the tree with meta and by name;
  - the spec dump, keywords and custom fields;
  - visibility and `403` without `SPEC_VIEW`.
- `apps/server/tests/testlink_compat_contract.test.ts` checks every read, on every version, against Dave's `openapi.yaml`, when `TESTLINK_OPENAPI` names it.
  - His file isn't committed: it's his company's, with its project keys and hosts.
  - Run against it, every read conforms.
  - His 404 example (`items: null`) contradicts his schema (an array); the answer follows the example.

The full suite passes (788, plus the contract test skipped without the file), and the type check is clean.

**Verified live** on the dev server, with the report demo's project, a key made through the API, and `curl`:
- **Projects:** the project list; v1 by number with Basic auth.
- **Plans and builds:** plans with their API keys; the plan's 8 builds by that key.
- **Suites and the spec dump:**
  - the suite tree with counts, Search 2 direct and 4 deep with Filters under it;
  - the spec dump.
- **Case lists:**
  - the legacy list, `items` only, 12 cases;
  - `groupBy=executionType,importance`;
  - `countOnly` of automated cases (10);
  - a page with `fields` and `has_more`.
- **Errors:**
  - an unknown project's 404 `status: "error"`;
  - a bad `cfFilters`' 400;
  - `/testspec` on v1, TestLink's route 404.

## TestLink-compatible API, phase 3: every write (2026-10-26)

Phase 3 of the TestLink-compatible API (`docs/testlink_compat_api.md`, roadmap step 10): every write in Dave's TestLink REST API.

**Routes** (`testlinkCompat/routes/projectWrites.ts`, `specWrites.ts`, `executions.ts`):
- **Projects and plans:** `POST /testprojects`; `/testplans` and `/testplans/{id}`, where `active: 0` archives and `active: 1` takes a plan out of the archive.
- **Platforms:** `/testplans/{id}/platforms`, answering `status: true` or `false` with a list of problems, as Dave documents.
- **Builds:** `/builds` and `/builds/{id}`:
  - by plan number or API key;
  - a name is unique in a plan;
  - `is_open` closes or reopens it.
- **Spec:** `/testsuites`, `/testcases`, `/testcases/{id}`, `/testcases/{id}/move` and `/testsuites/{id}/move`.
- **Executions and keywords:** `/executions` and `/keywords`.

**Through Testify's own routes** (`writes.ts`): every change is an inner request as the key's user, so Testify's permissions, validation, audit rows ("… (via TestLink API)") and webhooks apply. A refusal comes back in TestLink's envelope.

**Cases:**
- **Approved content:** changing an approved case's summary, preconditions or steps makes a new DRAFT, as MCP does (decided with Elliot); `status: 7` approves it in the same request.
- **Lifecycle:**
  - `status`/`active` go through Testify's approve, deprecate and restore routes (needing `SPEC_APPROVE`, checked first);
  - a deprecated case's content changes only after `active: 1` restores it.
- **Drafts:** a draft status (TestLink's default) makes the new case a DRAFT even for a user who may auto-approve. `startsAsDraft` in `internalRequests.ts` now covers MCP and this.
- **Content and fields:**
  - HTML is stored as text, cleaned as the XML importer does (`cleanHtmlText`, now exported);
  - custom field values are TestLink's strings, each checked before anything changes, with unknown fields skipped;
  - keywords are keyword numbers, and `[]` clears them;
  - a duplicate title in the suite is refused.

**Executions:**
- **Recorded through the CI batch route,** so they never auto-close a run.
- **Refused** when the code isn't p/f/b, the build is closed or isn't the plan's, or the case isn't linked to the plan. Testify's batch would add an approved case to the plan; TestLink refuses, so this does too.
- **Platforms:** migration `017_testlink_platforms` adds `compat_platforms`, `compat_plan_platforms` and `compat_platform_runs`, with `CompatPlatformRepository`.
  - In a plan with platforms, each (build, platform) gets its own run ("Build — Platform") on its first result.
  - The builds list leaves these runs out, and they follow their build's name and `is_open`.
  - Linking platforms writes a `PLAN_PLATFORMS_LINKED` audit row.

**Keywords:**
- **The field:** a keyword is an option of the project's `keywords` MULTI_SELECT field; the first one creates the field (`CUSTOM_FIELD_MANAGE`).
- **Numbers:** changing a field's options replaces their rows, so a keyword's number now hangs on a digest of the field and its text (`keywordKey`), not the option row. Phase 2 used the row id, which changed whenever a keyword was added.

**HTTP codes as Dave documents them:**
- **The rule:** Dave's spec lists 4xx codes for only some routes: builds, case updates and moves, suite moves, the duplicate case. On the others, such as creating a project, plan, suite, keyword or execution, a refusal is reported in the body, as TestLink's PHP does.
- **How:** each route now lists its documented codes (`statuses`). Any other refusal becomes 200 with `status: "ko"`/`"error"`, except an authentication error (400), the rate limit (429) and server errors.
- **Phase 2's not-found answers** for projects and plans are therefore 200 with `status: "error"`; a suite's cases keep their documented 404.
- **The contract test** checks every route's versions and codes against the spec.

**Other changes:**
- Bodies are read as JSON whatever their `Content-Type`, as TestLink reads them. Fastify's text/plain parser is removed in the compat scope.
- The core gains the write-direction mappings in `map.ts`: `priorityFromImportance`, `executionTypeFromCode`, `statusTarget`, `customFieldValueFromString` and `TL_EXECUTION_STATUS`.

**Not in Dave's API,** so done in Testify: adding cases to a plan, and making platforms (the migration brings TestLink's).

**Tests:**
- **`testlink_compat_writes.test.ts` (11):**
  - projects and plans (archived, renamed, refused);
  - builds (by key, duplicate name, open and close, invalid);
  - suites (top level, nested, bad parent);
  - Dave's full case example (HTML, steps, keywords, custom fields, draft for an auto-approving admin, status 7, duplicate, a bad value refused before anything is made);
  - a tester refused approval and a viewer refused creation;
  - case updates (fields in place, a new draft, approving it, clearing keywords, deprecating, refused until restored, restoring);
  - case and suite moves (no-op, cross-project, into a descendant, back to the top);
  - keywords (first makes the field, ids stable as more are added, duplicate);
  - executions (ten results leave the run open; bad code, unlinked case, missing field, closed build);
  - platforms (validation, a run per platform, builds list, a rename and close followed);
  - a text/plain body, an invalid one, and the audit User-Agent.
- **Core (+2):** the write mappings and `keywordKey`.
- **Contract test:**
  - every write's answer conforms to Dave's spec;
  - each route's versions and codes match it.
- **Expectations moved from 403/404/409 to 200** in the read and write tests where the spec documents no such code.

The full suite passes (801, plus the 3 contract tests skipped without Dave's file), and the type check is clean.

**Verified live** on the dev server, with `curl` and a TestLink key:
- **Spec:**
  - created a project (a duplicate prefix answered `200 status:"ko"`);
  - a suite and a nested one;
  - a keyword;
  - a case with HTML, steps, keyword and `status: 7`.
- **Plans and executions:**
  - created a plan and a build;
  - linked the case to the plan in Testify;
  - recorded a failed execution, and the run stayed open with 1 of 1 done.
- **Case updates:**
  - edited the approved case's summary, which made version 2, a DRAFT, and skipped an unknown custom field;
  - `status: 7` approved it.
- **Moves:**
  - moved the case and a suite;
  - moving a suite into its descendant answered the documented 409.
- **Audit:** the rows carry "curl/8.5.0 (via TestLink API)".

## TestLink-compatible API, phase 4: metrics and the SWAG file (2026-10-26)

Phase 4 of the TestLink-compatible API (`docs/testlink_compat_api.md`, roadmap step 10). With it, every route in Dave's API is answered.

**Platforms, decided with Elliot:** Testify won't have a platforms feature. Teams that want to tell platforms apart do it their own way. Phase 3's design stays: TestLink's platform data is kept only as plain runs, one per (build, platform). Recorded in CLAUDE.md's decisions, the roadmap and the compat doc.

**`GET /testcasemetrics`** (`routes/metrics.ts`, with the counting in `packages/core/src/testlink/metrics.ts`):
- **The project:** by `projectApiKey`, or the one `suiteIds` are in.
- **The cases:** the query layer's filters and exclusions, so it counts what the case lists count.
  - The Deprecated suite is left out unless `excludeSuiteNames` is given, and an empty value excludes nothing. That's the one parameter whose empty value matters.
  - A requested suite is never left out.
- **The counts:**
  - `automation_status` gives the five known values, zeros included;
  - `testcases_without_automation_status` lists case ids;
  - `includeExecutionType=1` adds `byExecutionType` and `automated`;
  - the project's SWAG entry is merged in as `testCoverageSWAGS`.

**`GET`/`POST /swagfile`:**
- the file is kept in `system_settings`;
- `GET` answers it as saved, and 404 before the first save;
- `POST` takes a JSON object, stores it pretty-printed, and answers `bytes_written`;
- each save writes a `TESTLINK_SWAG_SAVED` audit row.

TestLink serves this file to anyone, read and write, though it holds every project's API key. Testify asks for a key to read it, and also `PLAN_MANAGE` to replace it. To confirm with Dave: his `manageSWAGS.html` needs an `APIKEY` header.

**Tests:**
- **`testlink_compat_metrics.test.ts` (4):**
  - the counts with the Deprecated suite left out, and with an empty `excludeSuiteNames`;
  - `active`, `executionType`, `cfFilters` and `keyword`;
  - `includeExecutionType`;
  - the project from `suiteIds`, a requested suite never left out;
  - the 400s and 404s, and a hidden project answered as an unknown key;
  - the SWAG file: 404, save, read back, merged into metrics, invalid bodies, a tester reading but refused saving, no key, the audit row.
- **The contract test** now covers both routes, and each route's versions and codes.

The full suite passes (805, plus the 4 contract tests skipped without Dave's file), and the type check is clean.

**Verified live** on the dev server, with the report demo's project and an `automationStatus` field set on five cases:
- **Metrics:** 12 cases, `To Do` 1, `In Progress` 1, `Done` 2, `No` 1, and 7 without a status; `byExecutionType` 2 manual and 10 automated, 2 automated and Done.
- **The SWAG file:** saved (180 bytes) and read back. The metrics for automated cases (10) then carried its coverage.
- **Without a key:** `/swagfile` got the 400 authentication error.

## TestLink-compatible API, phase 5: the migration from TestLink's database (2026-10-26)

Phase 5 of the TestLink-compatible API (`docs/testlink_compat_api.md`, "Migration"; roadmap step 10). TestLink's whole history moves into Testify, keeping its ids, keys and times (decided with Elliot), so TestLink clients pointed at Testify see the same numbers.

**Built against TestLink 1.9.20's published schema:**
- **The schema files:** Elliot approved downloading TestLink's install scripts from its GitHub repository (branch `testlink_1_9_20_fixed`, MySQL and PostgreSQL). They're GPL and Testify is MIT, so they stay outside the repository.
- **The tests' own TestLink:** built from Testify's own DDL of just the tables and columns read.
- **The full schema:** with `TESTLINK_SQL_DIR`, the same tests load TestLink's own schema and default data. That run passes too, and caught two things the small DDL hadn't: TestLink's unique `cookie_string` per user, and its foreign keys.
- **Not yet tested on a real TestLink database.**

**The tool** (`apps/server/src/testlinkMigration/`, `apps/server/scripts/migrate-testlink.ts`):
- **Sources:**
  - `source.ts` reads a PostgreSQL TestLink with Testify's own driver.
  - A MySQL one needs the `mysql2` package, loaded only when used and not installed; the message says how.
  - `read.ts` uses plain SELECTs both databases accept, and normalizes their drivers' types.
- **`migrate.ts`:**
  - one transaction, all or nothing;
  - `--dry-run` is the same migration rolled back, so its report is exact;
  - running again brings only what TestLink gained;
  - rows are written in batches, values still checked by the custom field rules;
  - a `TESTLINK_MIGRATED` audit row per project, and no webhooks.
- **What it brings:**
  - users (no passwords, their TestLink keys);
  - roles mapped by rights (`testifyRoleFor`), and project roles;
  - projects and their API keys;
  - suites, cases, every version with its status, author and times, and steps;
  - custom fields (types mapped, `customFieldTypeFromTestLink`) and values, an unset value kept unset rather than the default;
  - keywords, with their ids, and the estimated duration;
  - plans (archived, locked) with pinned versions;
  - platforms (a plain run per build and platform, as decided);
  - builds;
  - executions with testers, times, durations, notes and step results. A case that left its plan keeps its results on a retired link.
- **The report:** counts per kind (in TestLink, new, already there, skipped), and notes on everything not kept exactly: types, unknown status codes, requirements and attachments.

**Problems the tests found, fixed:**
- **Times:** TestLink stores times without a zone, and PostgreSQL's driver read them in this machine's zone (10:00 became 17:00 UTC). Times are now read back as the wall-clock time stored and placed in `--time-zone` (UTC by default), whatever the driver (`isoTimestamp`).
  - Dates (`wallDate`) aren't moved at all.
  - node-postgres gives a DATE as local midnight and PGlite as UTC midnight; both read right.
- **Migrated users' keys:** a migrated user, who must change a password they don't have, couldn't make changes through their TestLink key. The key isn't the password, so `signedInUser` no longer applies the password-change requirement to TestLink-key requests.
- **A missed collision:** if Testify's compatible API had already numbered its own project 1, the migration took it for TestLink's project 1.
  - `compat_ids` now records each number's `origin`: `testlink` (the migration, an XML import, `assign`) or `testify` (numbered when first shown).
  - The migration refuses a number Testify gave, changing nothing.
  - Added to migration 016, which hasn't shipped.

**TestLink XML imports keep TestLink's ids:**
- **The parser** reads a suite's `id`, a case's `internalid` and its keywords. The parser upper-cases attribute names, so they're matched in any case.
- **The importer** records the ids for new suites and cases when the numbers are free (`keepTestLinkId`). Keywords go into the project's `keywords` field (`addImportedKeywords`).

**Docs:**
- `testlink_compat_api.md`: a Migration section and the status;
- `deployment.md`: "Moving from TestLink";
- CLAUDE.md/AGENTS.md: the command, the layout, the key and `origin` rules;
- RFC 03 (summary) and RFC 04 (key rule 10, the audit action);
- the roadmap.

**Tests:**
- **`testlink_migration.test.ts` (6):**
  - the report's counts and notes;
  - reading back through the compatible API with a migrated user's key: ids, names, keys, versions, steps, keywords, custom fields (unset kept unset, the case-node value, the timestamp date), metrics, plans and builds;
  - the history: a run per build and platform, testers, times, durations, step results, the retired link;
  - users: no password, roles, project role, keys, disabled;
  - new numbers above TestLink's, a second run bringing nothing, a third bringing one new execution;
  - a dry run writing nothing, and a number Testify gave stopping the migration.
- **`testlink_xml_ids.test.ts` (1):** ids and keywords kept; a second project's import of the same file gets new numbers.
- **`packages/core/tests/testlinkMigration.test.ts` (5):** roles, field types, statuses, verdicts, stored values, zones (CDT, CST, Sydney, a driver's Date, an explicit offset) and dates.

The full suite passes (817; the contract tests and the full-schema run pass when given their files), and the type check is clean, the script included.

**Verified:**
- **The script:**
  - its error answers: no `--from`; an in-memory `DATABASE_URL`; a MySQL URL without `mysql2`.
  - It type-checks.
- **Not run end to end:** that needs two real PostgreSQL databases, and this machine has no PostgreSQL image. Pulling one (or getting a copy of Dave's TestLink) needs Elliot's approval.

## Evidence, phase 1: storage, sniffing and the deletion queue (2026-11-09)

Elliot wants evidence on test executions: screenshots, videos, logs (and Playwright traces), one or more per executed case. It must be secure, automation-friendly, and usable through the REST API and MCP. Testify had no file storage; RFC 03 §5 planned one, and this builds it in five phases (the plan: storage first, then REST, S3, MCP, the web app).

**Decided with Elliot:**
- **When:** evidence can be added while the run is open, and for 24 hours after it closes, by whoever recorded the result.
- **Deleting:** the uploader while the run is open, or anyone with `EXECUTE_OVERWRITE`, audited.
- **Storage:** local disk and S3 (with presigned uploads) now.
- **Types:** images, videos, text logs and Playwright traces, recognised by their contents.

**This phase:**
- **Core** (`packages/core/src/evidence/`):
  - `sniffEvidence` decides a file's kind from its first 64 KB: PNG, JPEG, GIF, WebP; MP4 (by `ftyp` brand, not QuickTime) and WebM (not other Matroska); a ZIP only if it's a Playwright trace; and UTF-8 text without NUL characters. Everything else is refused, SVG, HTML and PDF included.
  - `TextCheck` keeps checking a log to its end.
  - `cleanFilename` keeps only the last path segment and drops control characters.
  - `contentDisposition` writes an RFC 5987 header nothing breaks out of.
  - `parseRange` handles one byte range.
  - `evidenceWindow` is the rule above.
- **Migration 018:**
  - `evidence` (each file's run, plan case, result, kind, sniffed type, name, size, SHA-256, storage key, uploader, how, and whether after the run closed), cascading from its result, run and plan case;
  - `storage_deletions`, filled by a trigger whenever an evidence row is deleted. Every path that deletes results (a run, plan, case or project with `force`) then queues its files, with no changes to those repositories.
  - `evidence_uploads`, for upload links;
  - `test_runs.closed_at`, kept by a trigger on every path that closes or reopens a run, and shown on runs in the API.
- **Storage** (`apps/server/src/storage/`):
  - The `StorageProvider` interface, with keys Testify generates (`evidence/<project>/<yyyy>/<mm>/<uuid>`), checked against their pattern.
  - `LocalStorageProvider`: files 0600 in 0700 directories, put in place by a rename from the spool.
  - `MemoryStorageProvider`, for the in-memory database and tests.
  - The `spool`: an upload is streamed to a private temporary file while it's counted, hashed and sniffed, and refused (415, 413 with `limit_bytes`, or a size or checksum mismatch) before anything is stored, leaving nothing behind.
  - S3 comes in phase 3; a stub stands in.
- **The sweeper** (`services/storageSweeper.ts`) deletes queued files after their rows' deletion has committed, keeps failures to retry, and removes expired upload links with their files. It runs at startup and every minute.
- **Configuration** (`resolveEvidenceConfig`):
  - the settings: `EVIDENCE_STORAGE`, `EVIDENCE_DIR`, `EVIDENCE_S3_*`, `EVIDENCE_MAX_FILE_MB` (default 200);
  - **a real database needs storage set**: there's no silent default that would lose files, as with `DATABASE_URL`. Memory storage only goes with the in-memory database.
  - startup checks the directory is writable.
- **Deployment:**
  - Docker Compose mounts the new `evidence-data` volume at `/data/evidence`, which the image creates for its user;
  - `.env.example` and `deployment.md` describe the settings, and backups now include the evidence files;
  - the CI job on PostgreSQL sets `EVIDENCE_DIR`.
- **`createServer`** takes `evidence: { storage, maxFileBytes, now }` for tests. The two tests that start a "real database" server pass memory storage.

**Tests:**
- `packages/core/tests/evidence.test.ts` (7): each accepted type; refusals (SVG with script, PDF, Windows and Linux executables, a non-trace ZIP, QuickTime, Matroska, broken UTF-8, empty); a log turning binary later; file names; the header; ranges; the window.
- `apps/server/tests/evidence_storage.test.ts` (8):
  - the configuration rules, and a server with an unwritable directory refusing to start;
  - the local provider: store, read whole and in part, delete, no keys outside the pattern, the file modes;
  - the spool's refusals, leaving nothing;
  - a run deleted with `force` queueing its file, and the sweeper removing it;
  - a failed deletion kept and retried, and an expired upload link removed with its file;
  - `closed_at` set on closing, kept on other changes, cleared on reopening.

The full suite passes (832), and the type check is clean.

## Evidence, phase 2: the REST API (2026-11-09)

Phase 2 of evidence for test executions: uploading, reading and deleting through the REST API (`apps/server/src/routes/evidence.ts`, `services/evidence.ts`; RFC 03 §5).

**Uploading** (every route needs `EXECUTE_RUN`; API tokens with it qualify):
- `POST /api/v1/runs/{runId}/cases/{caseId}/evidence`:
  - adds to the case's latest result in the run, or `?test_result_id=`;
  - takes multipart/form-data file parts (a `description` field applies to the files after it, a `sha256` field to the next file), or the file as a raw body (`?filename=`, `X-Checksum-SHA256`).
- `POST /api/v1/results/{resultId}/evidence`: the same, for a given result.
- `POST /api/v1/runs/{runId}/evidence`, for CI: one request, file parts named by case (`-F "SHOP-12=@login.png"`).
- JUnit uploads (`/runs/{runId}/results/junit` and `/plans/{planId}/results/junit`) also take multipart: the report as `file`, and other file parts as evidence.
  - Each file goes to the new result of the test that attaches it, matched by file name: `[[ATTACHMENT|path]]` in its `system-out`/`system-err` (the Jenkins and GitLab convention), or an `attachment` property.
  - `parseJUnitResults` now collects `attachments` per test.
  - The route keeps the multipart parser; the raw form is unchanged.
- **Upload links,** for large files and AI agents:
  - `POST .../evidence/uploads` with `filename`, `size_bytes` and `sha256` answers a single-use URL, valid 15 minutes.
  - `PUT /api/v1/evidence-uploads/{token}` needs no sign-in (the link is the credential); it checks the size and SHA-256, and stores the file at once.
  - `POST /api/v1/evidence-uploads/{uploadId}/complete` answers it, or, with S3 (phase 3), checks and records a file put in the bucket directly.
  - Tokens are kept out of the logs (`loggableUrl`), both in request lines and server-error lines.
- **One answer for all:** `{ evidence, refused }`.
  - 201 when all were stored; 200 when all were already there (the same SHA-256 on the same execution, so retries add nothing);
  - 207 when some were refused, each with its status, code and detail;
  - the refusal itself when all were (e.g. 415 `EVIDENCE_TYPE_REFUSED`, 413 `EVIDENCE_TOO_LARGE` with `limit_bytes`).
- **Before any bytes are read,** a closed run (`422 RUN_CLOSED`, except whoever recorded the result within 24 hours), a case with no result (`409 NO_RESULT_TO_ATTACH`), or one that left the plan (`CASE_RETIRED`) is refused. An execution holds at most 50 files.

**Reading** (`SPEC_VIEW` or `EXECUTE_RUN`):
- `GET /runs/{runId}/evidence` (paged; `test_case_id`, `kind`), `GET /runs/{runId}/cases/{caseId}/evidence`, `GET /evidence/{evidenceId}`.
- `GET /evidence/{evidenceId}/content`, with these headers:
  - the sniffed `Content-Type` and `nosniff`;
  - `Content-Security-Policy: default-src 'none'; sandbox`;
  - `Cross-Origin-Resource-Policy: same-origin`;
  - an RFC 5987 `Content-Disposition` (inline; attachment for traces and `?download=1`);
  - the SHA-256 as `ETag` (304 on `If-None-Match`);
  - `Cache-Control: private, immutable`;
  - one Range (206/416);
  - `410 EVIDENCE_FILE_MISSING` when the row's file is gone.
- Results through the API (`GET /runs/{runId}/results`, `/results/{resultId}`) list their `evidence`. Runs show `closed_at`.

**Deleting:** `DELETE /evidence/{evidenceId}`:
- **Who:** the uploader while the run is open, or anyone with `EXECUTE_OVERWRITE` (decided with Elliot).
- **Audit:** `EVIDENCE_DELETED`, with the name, size, SHA-256 and uploader.
- **The file:** queued by the phase 1 trigger and removed by the sweeper.
- **Warnings:** the force-delete warnings for runs, plans, suites, cases and projects now count the evidence a delete would take.

**Audit:** every addition writes `EVIDENCE_ADDED` (name, kind, size, SHA-256, how, `after_close`). Only `EVIDENCE_DELETED` is in the Security Audit Log's list, a change from the plan: CI adds files by the thousand and would bury the log's other entries. Additions remain readable through `GET /admin/audit-logs?action=EVIDENCE_ADDED`.

**Smaller changes:**
- `resolveRequestProject` resolves `:evidenceId` and `:uploadId`, and token routes accept them.
- The OpenAPI spec has an Evidence tag, the shared `Evidence` schema, RunResult's `evidence`, the JUnit multipart body and its `evidence` answer, and Run's `closed_at`: 129 endpoints (`openapi.test.ts`).
- Migration 018 (not shipped yet) gains `evidence_uploads.evidence_id`. A finished link's file belongs to its evidence, so the sweeper no longer removes it with the expired link.

**Docs:**
- RFC 03 (§2 route map, §3.3 JUnit with evidence, §4.2 codes, §5 rewritten as built, the summary);
- RFC 04 (`EXECUTE_RUN`, the audit events, threat 9: malicious evidence files);
- RFC 01 (the tables, §2.5);
- `api_getting_started.md` (a section with the CI recipes);
- CLAUDE.md/AGENTS.md (a domain rule for evidence);
- the roadmap (129 endpoints).

**Tests:** `apps/server/tests/evidence_api.test.ts` (10):
- a screenshot added and served back with every header, ranges, 304, download, and on its result and in the lists;
- raw bodies with checksums, a duplicate, and refusals (checksum, SVG, too large), only the right file stored;
- several files in a request (207);
- the CI batch by case, including a case without a result and an unknown one;
- permissions: a viewer reads but can't add, a token adds, another project's token sees 404;
- the closed-run window: the recorder within 24 hours, others refused, and after 25 hours refused;
- deletes: who may, both audit rows, the sweep;
- upload links: a wrong size, then success, single use, completion by the maker only, expiry, too large, the token kept out of logs;
- JUnit with attachments (stored and not attached), and the raw form unchanged;
- a run's delete warning naming its evidence, and force removing it with its file.

`packages/core/tests/junitResults.test.ts` gains the attachments. The full suite passes (843), and the type check is clean.

**Verified live** on the dev server, with a CI token and `curl`. The dev server running in Elliot's terminal was three days old and lacked the new routes; it was stopped, and a current one started.
- **Uploads:**
  - a real 6.3 MB PNG (multipart, with a description);
  - a log as a raw body with its checksum, and the same log again as a duplicate (200);
  - a real WebM video in the CI batch, with a case without a result refused (207);
  - an SVG refused (415).
- **Reading back:**
  - the video's headers were as above;
  - a range read answered 206 with WebM's magic bytes;
  - the whole file came back byte-identical (SHA-256).
- **Upload link:** the 600 KB video was PUT once (201) and the reuse refused (404).
- **Elsewhere:**
  - the result listed its three files;
  - the token deleted its own upload (204);
  - the getting-started guide's JUnit recipe stored a screenshot with its test's result.

## Evidence, phase 3: S3 storage (2026-11-09)

Phase 3 of evidence for test executions: S3-compatible storage (AWS S3, MinIO, Cloudflare R2), as decided with Elliot, who approved downloading `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` (now dependencies of `apps/server`).

**`S3StorageProvider`** (`apps/server/src/storage/s3.ts`), chosen with `EVIDENCE_STORAGE=s3` and `EVIDENCE_S3_*` (phase 1):
- Objects go under `EVIDENCE_S3_PREFIX`, each written with its SHA-256 (`x-amz-checksum-sha256`), so the bucket refuses a file changed on the way, and with server-side encryption when `EVIDENCE_S3_SSE` asks for it.
- Ranged reads serve videos. A missing object reads as "file missing" (410 from the content route).
- Credentials come from AWS's usual chain (environment, shared files, an IAM role). Startup checks the bucket (`HeadBucket`), with a message naming the settings.
- **Presigned uploads:** an upload link with S3 is a presigned PUT for one object of an exact length and SHA-256. The checksum is a signed header the client must send, so S3 enforces it. Then `POST /evidence-uploads/{uploadId}/complete` checks the object's size, its type (a ranged read of its start; a log read to its end), and deletes it from the bucket if refused.
- **Checksums only when required:** recent SDK versions add a CRC32 checksum to every request by default, which is also signed into presigned URLs and then fails for the file sent to them. The client is set to compute checksums only when required (`requestChecksumCalculation: 'WHEN_REQUIRED'`).

**Tests:** `apps/server/tests/evidence_s3.test.ts` (6), against an in-process S3 (`tests/fakeS3.ts`: path-style buckets, PUT, ranged GET, HEAD, DELETE, presigned PUTs, and S3's BadDigest when a checksum doesn't match):
- **The provider:** store, with the prefix, checksum and encryption; read whole and in part; delete; a missing object.
- **A presigned PUT:** no CRC32 in the URL; the wrong file refused by the bucket; the right one stored.
- **A missing bucket** stops startup.
- **Through the routes:**
  - an upload stored in the bucket, served back by range, deleted and swept;
  - a presigned upload completed (409 `NOT_UPLOADED` before the PUT, 201 after, the same evidence on completing again, the content byte-identical);
  - a presigned SVG refused at completion and removed from the bucket.

The full suite passes, the type check is clean, and the production build keeps the SDK as an external dependency.

**Not verified live:** there's no S3 or MinIO here, and pulling a MinIO image needs Elliot's approval.

`npm audit` lists ten advisories, none from the new packages. They were already there: vite, zod, nodemailer, body-parser, fast-uri, glob, minimatch, qs, ip-address and @fastify/static. They're left for a separate change.

## Evidence, phase 4: MCP tools (2026-11-09)

Phase 4 of evidence for test executions: AI agents attach and look at evidence through MCP. Like the other write tools, these call the REST routes as the caller (`innerRequest`, via `mcp`), so the REST rules apply unchanged: what's accepted, the 24-hour window after a run closes, de-duplication, and the audit rows (marked "(via Testify MCP)").

**Tools** (`apps/server/src/mcp/evidenceTools.ts`):
- **`add_evidence`** (`EXECUTE_RUN`): a file on a case's latest result in a run, as `content_base64` (up to 5 MB decoded) or a log as `text`. It's sent to `POST /runs/{runId}/cases/{caseId}/evidence` as a raw body.
- **`create_evidence_upload`** (`EXECUTE_RUN`): for a large file on disk, a single-use upload link and a ready `curl` command, with the file name quoted for the shell. The link is its own credential, so this works for an MCP-only token too.
- **`complete_evidence_upload`** (`EXECUTE_RUN`): records a file uploaded by link. With local storage the PUT has already recorded it, and this answers the same evidence.
- **`list_evidence`** (read): a run's evidence, or one case's, optionally one kind.
- **`get_evidence`** (read): an image of up to 2 MB comes back as MCP image content, so an agent can look at a failure screenshot. A log comes back as text: its first 100 KB, fetched by Range, with a broken last character dropped and the cut marked. A video, a trace or a larger image is described, with a note to open it in Testify.
- There's no delete tool: an agent's mistake is deleted by a person.
- The tools answer evidence without internal details such as the storage key.

**Elsewhere:**
- `record_results` answers each recorded result's `test_result_id`, and its description mentions `add_evidence`.
- The server's MCP instructions describe evidence.
- `/mcp` takes requests of up to 8 MB (`MCP_BODY_LIMIT_BYTES`), for a 5 MB file as base64; other routes keep 1 MB.
- `ToolDef.run` (`mcp/toolTypes.ts`) may answer content blocks (text and images) as well as text.
- `innerRequest` (`internalRequests.ts`) sends a Buffer as a raw body, takes extra headers (a Range), answers the raw bytes and headers, and passes on the outer request's host and forwarding headers, so the upload links it gets point where the agent's client called.

**Tests:** `apps/server/tests/mcp_evidence.test.ts` (3):
- record a result and get its id; a screenshot and a 130 KB log inline; the same file again (a duplicate); list them, all and by case and kind; the image back as image content, byte-identical; the log's first 100 KB with no broken character; the audit User-Agents;
- the REST rules: no result yet (`NO_RESULT_TO_ATTACH`), an executable refused (`EVIDENCE_TYPE_REFUSED`), over 5 MB inline, neither or both of `content_base64` and `text`, a run or evidence outside the project, a token without `EXECUTE_RUN` not offered the write tools;
- an upload link: the `curl` command exactly as expected (a name with a quote in it), the PUT with only the link, completion answering the same evidence twice, a video described rather than shown.

`mcp.test.ts` lists the new tools with their read-only hints. The full suite passes (856 tests), and the type check is clean.

**Verified live** on the dev server, with an MCP-only token over HTTP: `record_results` gave the result id; a 4 MB image was added inline (5.6 MB of JSON, inside the 8 MB limit); a small image came back as image content, byte-identical; the 4 MB one was described as too large to show; a 9 MB WebM was uploaded by running the tool's `curl` command exactly as given (201) and completed as a video; `list_evidence` listed all three.

A note: an SVG or HTML file with no NUL byte is valid UTF-8 text, so it's accepted as a **log**, and is served only as `text/plain` in a sandbox. That's the design from phase 1 (nothing in it can run). The test for a refused type uses an executable.

## Evidence, phase 5: the web app (2026-11-09)

The last phase of evidence for test executions: people see, add and delete evidence in the web app.

**The Execute pane's Evidence section** (`components/execute/EvidencePanel.tsx`, `hooks/useEvidence.ts`), under the notes:
- **The active case's files in the selected run:** thumbnails for images, tiles for videos, logs and traces, each with its name, kind and size. A tile opens the viewer.
- **Adding** (raw uploads with `?filename=`, one request per file, sent with XMLHttpRequest so each shows its progress):
  - the **+ Add files** button (several at once);
  - **dropping files** on the pane (outlined while dragging);
  - a **pasted screenshot** (Ctrl+V anywhere in Execute mode): an image on the clipboard is added as `screenshot-<time>.png`, while text pastes still go to the notes or search box as before.
- **What the server answers is shown:** a refused file names the reason (a toast), and a file that was already there says so.
- **Disabled, with the reason**, until the case has a result, after the run's 24 hours, or without `EXECUTE_RUN`. The button's tooltip and the empty section show it.
- **Deleting:** a × on files you may delete, then the amber warning and **Delete Anyway**.
- The list reloads when the case or run changes, when a result is recorded (`useExecution` now counts them: `resultsRecorded`), and when the run is closed or reopened. Nothing from the previous case shows while it loads.

**The viewer** (`components/execute/EvidenceViewer.tsx`):
- an image full size; a video with controls (seeking works, by Range);
- a log as text: its first 1 MB, fetched by Range, with a note and the download for the rest;
- a trace as a download, with how to open it (`npx playwright show-trace`).
- It has the name, kind, size, uploader, how it came (API, MCP) and whether it came after the run closed.
- **Download** on every file; ← and → step through the case's files; Esc or a click outside closes. The verdict hotkeys pause while it's open.

**Reports:** the run summary's failures carry `evidence_count` (JSON and CSV). The Run tab shows **📎 n** beside a failure with files, which opens them in the same viewer.

**What the server answers for this:**
- A case's evidence list (`GET /runs/:runId/cases/:caseId/evidence`) answers `can_add`: whether the caller may add evidence now, or the code and reason an upload would be refused with. Each file gets `can_delete`.
  - Both come from the upload's and delete's own checks (`canAddEvidence`, and `mayDeleteEvidence`, which the delete route now uses too), so the app doesn't repeat the rules.
  - On a closed run, a case with no result says the run is closed, not "record a result first".
- Every evidence item also has `uploaded_by_id` (a user or API token id, as `tester_id` on results).

**Not changed, against the plan:** the page's CSP needed no `media-src`. It falls back to `default-src 'self'`, which already allows the app's own videos; a video played and sought live with the policy as it was.

**Tests:**
- `evidence_api.test.ts` (+1): `can_add` with no result, without `EXECUTE_RUN`, with a result, after the close for the recorder and for others, past 24 hours, and on a closed run with no result; `can_delete` for the uploader, an admin and a viewer, and after the close; `uploaded_by_id`; the run summary's `evidence_count`.
- `reports.test.ts`: the new CSV column and field.
- `app.smoke.test.tsx` (+1):
  - the Evidence section waits for a result, then lists the files after Fail;
  - the viewer shows the image and its Download link, → steps to the log, `p` doesn't record a verdict while it's open, and Esc closes it;
  - Delete asks first, then sends the DELETE and the list shrinks.

**Verified live** at `127.0.0.1:3000` (a separate tab), against a seeded run:
- **Before a result:** the section was disabled with the server's reason. After **Fail**, the following were added:
  - a screenshot pasted while the notes box had focus (a canvas PNG, a real paste event);
  - a 4-second WebM recorded from a canvas with MediaRecorder, and a 1.7 MB log, both dropped on the pane in one drop.
- **The thumbnail and the viewer:** the thumbnail showed the image. In the viewer, the video played and sought (it reported its duration; at 2.6 s after seeking to 2 s and playing).
- **The log** showed its first 1 MB with the note. A layout bug was found here and fixed: the long log covered the viewer's header, since the content was centred. It now fills the viewer and scrolls inside it.
- **Keys and deleting:** Esc closed the viewer, and `p` was ignored while it was open. Deleting the log warned, then deleted, and the list reloaded.
- **After Close Run:** the admin, who recorded the result, could still add, and still delete (with `EXECUTE_OVERWRITE`). CHK-2, with no result, said the run is closed (after the fix above; checked through the API after a restart).
- **Reports → Run:** CHK-1 showed **📎 2**, which opened the screenshot in the viewer.

## Dependency security upgrades (2026-11-09)

`npm audit` reported ten advisories from before the evidence work (3 high, 7 moderate). Each was traced to what pulls it in and whether Testify is actually exposed, then fixed with the smallest upgrade. Only two `package.json` ranges changed (`apps/web` vite, `apps/server` nodemailer); the rest is the lockfile. There are no `overrides`. `npm audit` now finds 0 vulnerabilities.

| Package | Pulled in by | Exposed? | From → to |
|---|---|---|---|
| vite (high) | `apps/web` devDependency; vitest at the root | Dev only: the advisories are in the dev server (`fs.deny` bypass, cross-origin script, launch-editor), which binds to localhost. Production ships built files. | 6.4.4 → 6.4.5 (`^6.4.5`); vitest's 7.3.6 → 7.3.7 |
| zod (high) | `@modelcontextprotocol/sdk` | Yes, to signed-in callers: the SDK validates every `/mcp` message with zod, so an oversized body (up to 8 MB) could exhaust memory. | 4.6.5 → 4.6.7 |
| nodemailer | `apps/server`, direct | Low: `parseRecipients` allows `(`/`)`, so a crafted address could split into extra recipients, but whoever can do that can already add any recipient. | 10.0.15 → 10.1.4 (`^10.1.4`) |
| body-parser (high), qs, ip-address | the MCP SDK's express and express-rate-limit | No: Testify loads the SDK's `server/index.js`, `streamableHttp.js` (Hono) and `types.js`; only its `express.js` and `auth/router.js` import express. | 2.3.0 → 2.4.0; 6.16.0 → 6.17.1; 10.7.3 → 10.7.6 |
| fast-uri (3 copies) | ajv, fastify's ajv-compiler and fast-json-stringify, @fastify/swagger's json-schema-resolver | Low: it resolves `$ref`s in Testify's own schemas; no schema uses `format: 'uri'`, and webhook addresses are checked with WHATWG `URL`. | 3.1.8 → 3.1.9 (×2), 4.2.2 → 4.2.3 |
| @fastify/static, glob, minimatch | `@fastify/swagger-ui` (the `/docs` page's files) | No: glob's patterns are fixed, never user input. | 10.1.6 → 10.1.10; 13.0.6 → 14.0.3; 10.2.6 → 11.0.4 |

**How:** `npm install vite@6.4.5 -D -w apps/web`, `npm install nodemailer@10.1.4 -w apps/server`, then `npm update` of the transitive packages, all with `--before=2026-11-05` so nothing published in the last few days was taken (vite 7.3.8 and 6.4.6 came out today). glob 14 and minimatch 11 are majors, but only @fastify/static uses them and its fixed release asks for `glob ^14` itself. They bring in `path-scurry` 3.0.0 and `@isaacs/nonrecursive-glob-match` 1.0.3; `@fastify/send` went 4.1.2 → 4.2.1.

**Decided with Elliot:** the exact minimum for the two direct dependencies, the newest fix within range for the transitive ones, but with the date cutoff.

**Tests:** none added (no code changed).

**Verified:**
- `npm audit` (0 vulnerabilities), `npm run typecheck`, `npm run build` (vite 6.4.5), and the full suite (`npx vitest run --maxWorkers=3`: 854 passed, 4 skipped).
- Live, on the production bundle (`dist/server.js`, in-memory database, port 3101):
  - `/docs` and its static files (`swagger-ui-bundle.js`, `swagger-ui.css`) were served, so the @fastify/static/glob upgrade works; so was `/docs/json` and the web app at `/`.
  - On `/mcp` with a bearer token, `initialize`, `tools/list` (24 tools) and `tools/call list_projects` answered, and a call with non-object `arguments` was still refused by zod's validation.

## "Email not sent" warnings (2026-11-09)

An email captured because no mail server is set up used to be reported as a short green note with a check mark ("✓ Captured, not sent -- ..."), which read as success. On the schedules' **Send now** it also vanished after 4 seconds. Elliot asked for it to look like the app's amber warnings, persist, and drop the check mark.

**Now:** one shared amber warning, `EmailNotSentWarning` in `EmailSettingsPanel.tsx` (the colours of the banners under the header, `role="alert"`, "⚠️ <title>", an OK button where there's nothing else to close it). It stays until dismissed and is used wherever an email went nowhere:
- **Email this report** (`EmailReportDialog`): "⚠️ Email not sent" replaces the form until Close, for a captured email and for a failed one (which was red before). "✓ Sent to n recipients." stays green.
- **Scheduled emails → Send now** (`SchedulesTab`): "⚠️ "<schedule>" not sent" above the list, until OK or the next Send now. Sent and Skipped keep the short note; so do request errors.
- **Admin Panel → Email → Send test email:** "⚠️ Test email not sent", for captured and failed.
- The captured text says why and where to fix it, for people who aren't admins too (`CAPTURED_NOT_SENT`): no mail server is set up, so nothing was sent; Admin Panel → Email shows the last one, and an admin can set up the mail server there.
- The "captured" status in the schedule list and in Last email is amber instead of light blue.

**Tests:** `apps/web/src/tests/email_not_sent.test.tsx` (new, 3): the dialog's captured and failed warnings (no check mark), and Send now's warning still showing 10 seconds later (fake timers) until OK.

**Verified live** on this worktree's production bundle (`127.0.0.1:3101`, in-memory database, the report demo and a weekly schedule, no mail server): Email this report showed the amber "Email not sent"; Send now showed "⚠️ "Weekly health" not sent", still there after 7 seconds, gone after OK, with "captured" in amber in the list; the Admin Panel's test email showed "⚠️ Test email not sent".

## Evidence additions in the Security Audit Log, grouped; the manual test backlog (2026-11-09)

**Evidence additions now show in the Security Audit Log, grouped by time.** In phase 2 they were kept out of it (only deletions showed), because CI adds files in bulk. Elliot asked whether CI would really flood it more than a tester, and suggested organising the entries by time so they can all be kept without showing every one.

The answer: per file, both write one row. But a Playwright suite with screenshots on failure, or traces on every test, sends hundreds of files per build, several builds a day. A tester adds a handful.

**How the grouping works:**
- **One entry per uploader, run and clock hour.** The default view of `GET /admin/audit-logs` (no `action`) merges these in by time (`services/auditGroups.ts`, one SQL query).
- **A group of several** is answered as its latest row, with the run as its resource, plus `grouped_count`, `first_created_at`, and a summary as its `diff`. The summary gives the number of files, the total bytes, the count of each kind, how many came after the run closed, how they came, and the first five names.
- **A single addition** is shown as itself.
- **Paging is unchanged.** Each group pages by its latest row's time and id, so walking the pages meets every entry once.
- **Every row stays in `audit_logs`.** `?action=EVIDENCE_ADDED` still lists each addition.
- **The grouping runs on the server** because the Admin Panel shows only the newest page (100 entries). Grouping in the browser would still let one CI build fill that page.

**In the Admin Panel**, a grouped line shows `EVIDENCE_ADDED ×n`, its time span and a readable summary: "5 files (5 images), 143 KB via API · ci-shot-0.png, …". **×n ▸** lists each addition, with its time, file, kind, size, SHA-256 prefix and evidence id. It does this by fetching `?action=EVIDENCE_ADDED` for that uploader since the first, kept to that run and time span.

**The manual test backlog** (`docs/manual_test_backlog.md`, decided with Elliot): for the sake of progress, the agent verifies UI changes itself and records the checks Elliot wants to do himself, to catch up on later. Each entry says what the agent checked and how, and what only a person's run adds (the real clipboard, file picker and desktop drag, other browsers, the look). It starts with the evidence work. CLAUDE.md's workflow says to add to it after each change.

**Tests:** `evidence_api.test.ts` (+1):
- three additions by one person and one by another become a group of 3 (resource, summary, `first_created_at`) and a single row, newest first, after a later deletion;
- `?action=EVIDENCE_ADDED` lists all 4;
- paging with `limit=1` meets each entry exactly once, the group included.

**Verified live** at `127.0.0.1:3000` (a separate tab), after five CI-style API uploads by the admin and one log by `tester`:
- the Security Audit Log showed the tester's addition as its own line, and the admin's as one `EVIDENCE_ADDED ×5` line with its summary;
- **×5 ▸** listed the five files;
- the run id appeared twice in the grouped line (its resource column and the summary), so it was dropped from the summary.

Also checked live, from the backlog: a PDF and an executable renamed `setup.png`, dropped on the Execute pane, were both refused. The message named each file.

## Longer toasts; the Security Audit Log fits without scrolling sideways (2026-11-15)

**Toasts stay twice as long:** 6 seconds instead of 3 (`TOAST_MS` in `hooks/useToast.ts`), at Elliot's request, since they went too fast to read. Showing a toast now restarts the hide timer. Before, the first toast's timer cut short the same message shown again within 3 seconds. The hook's comment said the toast is at the top of the screen; it's at the bottom right.

**The Security Audit Log no longer scrolls sideways.** Elliot asked whether its horizontal scroll bar could go for most screen sizes.
- **Why it scrolled:** the Admin Panel is a fixed 840 px wide on every screen, so screen size didn't matter. The table's narrowest possible width was 773 px, against 749 px inside the panel, because:
  - the resource id (a UUID) couldn't wrap: 250 px;
  - the timestamp and the action name didn't wrap.
- **The fix:**
  - the timestamp is the date above the time;
  - action names may wrap after an underscore (`PERMISSION_OVERRIDES_`/`UPDATED`);
  - ids may wrap onto two lines (at least 130 px), and a click still selects the whole id.
- **The result:** the table's narrowest width is now 594 px, so it fits the panel with room to spare, with a group of evidence additions expanded too.
- **Not changed:** on a window narrower than about 890 px, the whole Admin Panel (every tab) is wider than the window. That's the panel's fixed width, not the table, and is left as it was.

**Verified live** at `127.0.0.1:3000` (a separate tab), measured in the page:
- **The audit log:** no horizontal scroll (scroll width 773 = client width), with and without the ×5 group expanded. Column widths 148/91/72/139/300 px.
- **A toast:** a refused file's toast was showing at 4.5 seconds and gone at 7.

The web tests pass (56).

## Duplicate a test case (2026-11-15)

Elliot asked for a simple **duplicate + edit**, so a person can make a similar test case quickly and an AI agent can do it in fewer calls. Before this, a copy meant creating a case and retyping its content (an agent had to read the case and send it all back).

**Decided with Elliot:** a copy **always starts as a DRAFT**, even for someone with `SPEC_AUTO_APPROVE`. A copy is meant to be edited, and an untouched identical copy shouldn't go straight into plans. Kept simple: one case at a time, within its project.

**`POST /api/v1/cases/:caseId/duplicate`** (`routes/specEditing.ts`; the case may be named by its readable id):
- **What's copied:**
  - the title (as "`<title>` (copy)", shortened to fit 255 characters), the suite, priority and execution type;
  - the **latest** version's summary, preconditions and steps (with each step's execution type), as version 1, DRAFT. That's the version the editor shows, even a draft or a deprecated one;
  - the custom-field values, in the same transaction.
- **What isn't copied:** plan membership, results, evidence or other versions. The copy gets the next `PREFIX-n`.
- **Changes in the body** replace what's copied, so a copy with changes is one request: `title`, `test_suite_id` (another suite in the project), `priority`, `execution_type`, `summary`, `preconditions`, `steps` (all of them). They're checked like creating a case (`INVALID_NAME`, `INVALID_STEPS`, `INVALID_REQUEST`, a suite from elsewhere).
- **Needs `SPEC_CREATE`, and `SPEC_VIEW`** since it reads the source: a token with only `SPEC_CREATE` gets 403 with `required_permission: SPEC_VIEW`.
- **The answer** is 201 with `test_case`, `version` and `duplicated_from` (the source's id, readable id and the version copied).
- **Shared with creating a case:** the core of `POST /projects/:projectId/cases` moved into `createCaseWithVersion`. That covers the per-project id lock, the case and version 1 in one transaction, the `CASE_CREATED` audit row (which for a copy names `duplicated_from`), and the `test_case.created` webhook. Creating keeps its auto-approve rule.
- **OpenAPI:** `duplicateCaseSchema` (operation `duplicateTestCase`). There are now 130 endpoints.

**MCP `duplicate_case`** (`mcp/writeTools.ts`, `SPEC_CREATE`) takes the same optional changes and calls the route as the caller. It answers like `create_case`, with `duplicated_from`. Its description tells agents it's cheaper than reading a case and creating a new one. The server's instructions list it.

**The web app:** a **⧉ Duplicate** button in the case header (Spec mode, beside Edit and Delete), for people with `SPEC_CREATE`. It copies the case, selects the copy, and focuses and selects its title, so typing renames it. A toast says "Duplicated as SHOP-13 (draft): edit it, then approve". There's no hotkey: a single key that creates a case is too easy to press by accident.

**Found along the way, not fixed here:** the in-memory database's driver (`packages/db/src/dialects/postgres.ts`) runs overlapping transactions on one shared connection without separating them. So two duplicates at once in a test failed with a duplicate `PREFIX-n`: the per-project lock doesn't separate them there. Real PostgreSQL, with its connection pool, is unaffected. `external_ids.test.ts`'s comment, which says they run one after another, is wrong; its parallel creations pass on timing. This is suggested as a separate task, and the concurrency test was left out of `case_duplicate.test.ts`.

**Tests:**
- `case_duplicate.test.ts` (4):
  - what's copied, DRAFT despite auto-approve, the custom field, the next id, the source unchanged, the audit row, the webhook;
  - changes, including a new suite, `summary: null` and new steps;
  - copying a draft or a deprecated latest version, and a 255-character title;
  - the refusals: a blank title, bad steps, an unknown priority, an unknown field, an unknown case, a suite from another project, a viewer, a token without `SPEC_VIEW`, a token for another project.
- `mcp_write.test.ts` (+1): `duplicate_case` with changes and with new steps, the audit User-Agent, and not offered without `SPEC_CREATE`.
- `mcp.test.ts`: the tool is listed as a write tool.
- `openapi.test.ts`: 130 routes.
- `app.smoke.test.tsx` (+1, and the Viewer test): Duplicate posts, selects the copy with its title focused, and shows the toast; a Viewer has no button.

**Verified live** on the dev server:
- **REST:** a plain copy of CHK-1 became CHK-4, "(copy)", a DRAFT with its step, and its custom field `component=payments`. A copy with a new title and steps applied them.
- **MCP**, with an MCP-only token: `duplicate_case` on CHK-2 with a new title and priority made a DRAFT. The same token was refused on REST (403).
- **The web app** at `127.0.0.1:3000` (a separate tab):
  - **⧉ Duplicate** on CHK-1 selected the copy (CHK-7, v1 DRAFT), with its title focused and selected;
  - typing a new name and pressing Enter saved it, and **✓ Approve** approved it;
  - read back through the API: the new title, v1 APPROVED, its step and the custom field.

## Renamed: Testify is now Tessick (2026-11-15)

Elliot renamed the project from **Testify** to **Tessick**: the old name clashed with a popular Go testing library. Nothing is deployed, so nothing keeps working under the old names.

**Decided with Elliot:**
- **Everything is renamed**, not only the visible name.
- **API tokens start `tk_ci_`** (were `tf_ci_`, "tf" for Testify).
- **History keeps the old name:** the entries above this one, and the original planning briefs in `.antigravity/agents/`, say Testify, as they were written. CLAUDE.md says so.
- **Elliot renames the GitHub repo and the local folder himself**, afterwards.

**What changed** (218 files; case kept: `Testify`/`testify`/`TESTIFY` → `Tessick`/`tessick`/`TESSICK`):
- **npm workspaces:** `tessick`, `@tessick/core`, `@tessick/db`, `@tessick/server`, `@tessick/web`, with imports and the lockfile. `node_modules` was relinked offline (no downloads).
- **What browsers and clients see:**
  - the session cookie `tessick_session`; the web app's header `X-Tessick-Client`; the internal request headers;
  - the webhook headers `X-Tessick-Event`, `X-Tessick-Event-Id`, `X-Tessick-Delivery` and the `Tessick-Webhooks/1` User-Agent;
  - error type URLs `https://api.tessick.dev/errors/...`;
  - the `Bearer realm`;
  - the MCP server name `tessick`, its instructions, and "(via Tessick MCP)" in audit User-Agents.
- **Running it:** the Docker image, the Compose services, the database name, volumes and paths. The guides' shell variables are now `TESSICK`, `TESSICK_TOKEN` and so on.
- **What people read:** the page title, the sign-in screen and the header logo, plus every current doc. That covers the README, CLAUDE.md = AGENTS.md, the deployment and API guides, the RFCs, the blueprint, the roadmaps, the TestLink compatibility doc and the manual test backlog.
- **Dev data:** the dev fixture e-mail addresses (`@tessick.local`), the example hosts, and test fixtures.

**What anyone using Testify must redo:**
- **Sign in again:** the cookie has a new name.
- **Make new API tokens:** `tf_ci_` tokens no longer match the prefix. On the dev server they go anyway at every restart.
- **Point MCP clients at `tessick`,** e.g. `claude mcp add --transport http tessick …`, replacing a `testify` entry.
- **With Docker Compose,** expect a new, empty database and evidence volume under the new names.

**Verified:**
- The type check is clean, and every test passes.
- **Live on the restarted dev servers:**
  - signing in sets `tessick_session`;
  - a new API token starts `tk_ci_` and works;
  - an error's `type` is `https://api.tessick.dev/errors/NOT_FOUND`;
  - MCP `initialize` names the server `tessick`, with instructions that begin "Tessick is a test case management system";
  - the web page's title is "Tessick - High-Density Test Management Workspace".
- Outside the history files, no "testify" is left in any case.

## The in-memory database runs one transaction at a time (2026-11-15)

**The bug:** the in-memory PGlite driver (`packages/db/src/dialects/postgres.ts`) gave Kysely a new connection object each time, but every one of them shared PGlite's single Postgres session, and nothing took turns. So two requests' `db.transaction()` calls at once ran inside each other: one BEGIN, both callers' queries, and the first COMMIT or ROLLBACK ending both. The per-project id lock (`lockExternalIds`, a transaction-level advisory lock) is re-entrant within a session, so it didn't keep them apart either. Two cases created at once could both pick the same PREFIX-n, and the second failed with `duplicate key value violates unique constraint "uq_test_case_external"` and then "current transaction is aborted". Found by running two `POST /cases/:caseId/duplicate` at once. Real PostgreSQL (a `pg.Pool`, one session per connection) was never affected.

**The fix,** in the driver:
- **A transaction holds the session** from BEGIN to COMMIT/ROLLBACK, under a FIFO lock; the others wait their turn. A failed COMMIT keeps the lock until Kysely's ROLLBACK that follows it.
- **A query outside any transaction waits for the open one,** so it doesn't see that transaction's uncommitted rows, and isn't rolled back with it or failed by its aborted state.
- **Except a `db` query from inside the open transaction's own callback**, which would otherwise wait forever for its own caller. It runs at once, inside the transaction, as before. The driver can tell because the PGlite client (`PGliteKysely`) marks each `db.transaction().execute(...)` call with an `AsyncLocalStorage` value, which the callback and anything it starts carry.
- **A `db.transaction()` started inside another's callback is refused** with an error saying to use `trx`, rather than waiting forever.

Kysely 0.29's own `PGliteDialect` was considered. It makes every query wait for the one connection, so a `db` query inside a callback would hang. PGlite's `transaction()` alone doesn't help: its plain `query()` doesn't wait for an open transaction.

**`db` inside transaction callbacks:**
- **A static search** (every `.transaction().execute` callback, for `db`, `this.db` and methods on `this`) found none. `AdminGuard.run` passes its trx-based `RoleRepository` to `ceiling`.
- **The full test suite was run with the pass-through branch logging each use.** Only the new test's deliberate one appeared. So nothing needed fixing.
- **CLAUDE.md now says to use only `trx` inside a callback:** on PostgreSQL a `db` query there runs on another connection, outside the transaction.

**Tests:**
- `packages/db/tests/pglite_transactions.test.ts` (new, 4 tests):
  - two overlapping transactions run one after the other, and the second's rollback leaves the first's row;
  - a query outside a transaction, asked while its row is uncommitted, waits and sees nothing after the rollback;
  - a `db` query inside the callback runs and sees the transaction's row;
  - a nested `db.transaction()` is refused, and the outer one rolls back.
- `external_ids.test.ts` (+1): two case creations whose transactions overlap. `getNextExternalId` is wrapped to pause 50 ms after picking, and the second request starts once the first has picked. Both are 201, with SHOP-1011 and SHOP-1012.
- `external_ids.test.ts` comment: its 12-parallel-creations test said the in-memory database ran these transactions one after another. They didn't; the test passed on timing. The comment is corrected.
- **Checked against the old driver:** all four new driver tests fail, and the overlap test gets `[201, 500]`. On the new driver they pass.
- `npx vitest run --maxWorkers=3`: 863 passed, 4 skipped. `npm run typecheck` is clean.

**Docs:** CLAUDE.md/AGENTS.md (the development database runs one transaction at a time; `trx` only inside a callback) and RFC 01 §4.1 (the concurrency difference between PGlite and PostgreSQL).

**Merged after the rename** (applied onto `main`, after the duplicate feature and the Testify → Tessick rename):
- `external_ids.test.ts`'s new import now reads `@tessick/db`;
- `case_duplicate.test.ts` gets back the test that two duplicates made at once get different readable ids, which couldn't pass on the old driver.

The merged suite passes: 870 tests, 4 skipped. The type check is clean.

An earlier full run from the repo root stalled for hours with no output and no CPU, before any test ran. Stopped, each workspace then passed on its own, and a second full root run passed in 7.4 minutes. It looked like a startup stall, not a deadlock in the tests.

## JUnit import: file-path classnames become folders (2026-10-22)

Elliot imported a real Playwright report (`results.xml`, 47 tests, one `<testsuite>` per file). The dry run reported 188 suites for 47 cases.

**Before:** `JUnitXmlParser` split every `classname` on dots, under a suite per `<testsuite>`. Playwright, Vitest and some Jest and pytest setups put a file path in `classname`, often in the `<testsuite>` name too. So `condor\end-user\activity-center\01_EndUser_Dashboard.spec.ts` became `<that path>` › `<that path minus .spec.ts>` › `spec` › `ts`, once per file, with no folders shared.

**Now** (new `packages/core/src/ingestion/junitClassname.ts`, used by the parser and by `junitSuiteName`):
- **A classname with `/` or `\` is a path.** Its folders are nested suites. The file, without its source extension (`.ts`, `.js`, `.py`, ...) and then its test markers (`.spec`, `.test`, `.e2e`, `.cy`, ...), is the innermost suite holding the tests. `.`/`..` parts and a Windows drive are left out. Unknown extensions stay (`notes.v2`).
- **A `<testsuite>` named after the same file** (compared as suites, so `/` vs `\` doesn't matter) adds no level; its tests go straight into the folder tree.
- **One tree per import.** Folder trees are merged across every `<testsuite>` and yielded once the file is read; root `<testsuite>`s holding them (e.g. one named `chromium`) are merged by name too. The importer already merged suites by name and parent, but the dry run counted each repeat, and the tree was built repeatedly.
- **Dotted classnames are unchanged.** Suites that hold no path classnames still stream out as they close, exactly as before.
- **Results match by file.** `junitSuiteName` (the suite a JUnit upload matches by, with the title) returns the same innermost suite: `tests/checkout/payment.spec.ts` → `payment`.
- **Bug fix found by the new server test: matching by suite and title in `services/batchResults.ts`.** When a test's suite and title weren't in the plan, the batch took *any* plan case with that title before looking for the project's case in the named suite. Two files with an `opens` test both recorded onto the first one linked. The plan's same-titled case in another suite is now used only when no project case is named exactly (by id, or by title in the named suite); that case is linked as before. This also affects the JSON batch's `by_path_title` and a readable id that isn't in the plan: it no longer falls back to a same-titled plan case when the project has the case it names.

**Real report** (`~/Downloads/results.xml`, in-process through the API): the dry run now gives 62 suites for 47 cases. That's `condor` › `end-user` (5 folders) and `portal-console-lms-admin` (7 folders) › one suite per spec file. Importing creates the same 62. Uploading the same file as results to a new plan records all 47 onto 47 distinct cases (34 passed, 12 failed, 1 skipped).

**Docs:** RFC 03 §3.3 (matching order, `junitSuiteName`) and §6 (JUnit XML nesting); `api_getting_started.md` (a suite per test file).

**Tests:**
- `JUnitXmlParser.test.ts` +4:
  - Windows paths across three Playwright-style `<testsuite>`s merge into one tree, with no per-file level.
  - POSIX paths under a differently named `<testsuite>`, with `./`, `.e2e.spec.tsx`, `.cy.js` and `.py`.
  - Dotted and path classnames in one file.
  - `junitClassnameSuites` cases: drive letters, `..`, a folder named `v1.2`, a file that's only markers, an unknown extension.
- `junitResults.test.ts`: `junitSuiteName` for Windows and POSIX paths.
- `junit_results.test.ts` +1: a Playwright-style report goes through dry run (6 suites, preview tree) and import. Uploading the same file then puts each of two `opens` tests on its own file's case. That's how the matcher bug turned up.

716 tests pass; typecheck clean.

**Merged 2026-11-16.** The branch sat unmerged in its worktree while main went on (29 commits, including the Tessick rename); Elliot asked for it to be merged. Rebased onto main, with three conflicts resolved:
- `junitResults.ts`: main's `MAX_DB_INTEGER` import and this change's `junitClassnameSuites` import, both kept.
- RFC 03 §3.3: main's **Fields** line (the duration limit, NULs) kept; this change's **Matching** line, with `testify_id` renamed `tessick_id`.
- This entry, moved to the end of the changelog.

Each workspace's tests pass on their own (875 passed, 4 skipped: core 219, db 138, server 461 + 4 skipped, web 57; a full run from the repo root stalled again before any test started, as on 2026-11-15); typecheck clean.

## License: AGPLv3 plus a commercial license (2026-11-16)

Elliot asked to change the license from MIT to dual licensing, AGPLv3 plus a commercial license (a suggestion from Gemini), to protect the product and allow selling commercial licenses.

**Checked first:**
- **Elliot holds the copyright to everything:** all 222 commits are his, and there have been no outside pull requests or forks. So he can relicense without anyone's agreement.
- **Every production dependency is permissive** (MIT 187, Apache-2.0 26, ISC 24, BSD 9, BlueOak 7, MIT-0, 0BSD; tallied from `package-lock.json`). All of them can be used in AGPL code and in a commercial version.
- **What the AGPL does and doesn't do,** corrected with Elliot: it doesn't stop anyone offering Tessick as a paid hosted service. It requires them to offer their users the source of Tessick and their changes to it, not of the rest of their stack. The commercial license is for those who won't publish their changes, or whose policy forbids AGPL software.

**Decided with Elliot:**
- `AGPL-3.0-only` rather than "or later", so later AGPL versions don't apply unless he chooses.
- Commercial licensing enquiries go to his GitHub profile; no email address is published.
- The copyright line is "Elliot Newton-Miller".

**Changed:**
- `LICENSE` is the AGPLv3 text, unchanged from `https://www.gnu.org/licenses/agpl-3.0.txt` (34,523 bytes, SHA-256 `0d96a4ff…abcb0`; downloaded with Elliot's permission).
- `"license": "AGPL-3.0-only"` in the five `package.json` files, and in their `package-lock.json` entries, as npm writes them.
- README's License section: the copyright, both licenses, how to ask for a commercial one, that versions up to `f530a5c` stay available under MIT, and that outside contributions need a contributor license agreement.
- CLAUDE.md/AGENTS.md: the license, plus a decision to keep: new dependencies must be permissive, and no copyleft code may be copied in, so the commercial license stays possible.

**Not done:** there's no contributor license agreement yet (none is needed until someone outside sends code), and no commercial license terms. Elliot was advised to have a lawyer look at both before selling one, and at the open question of who owns the rights to AI-generated code.

Typecheck clean; no code changed.

## The backlog holds Elliot's other tasks too (2026-11-16)

Elliot asked for what selling a commercial license needs (from the entry above) to go into his backlog. `docs/manual_test_backlog.md` is his only backlog, so it gets a section at the end, **Elliot's other tasks**, for tasks that aren't tests. The first is **Before selling a commercial license**: commercial terms, a contributor license agreement, and the rights to AI-generated code, each for a lawyer. The file's introduction and the doc map in CLAUDE.md/AGENTS.md mention the section.

Docs only; nothing to test.


## A one-command demo, with the image published to GHCR (2026-11-16)

Elliot is preparing to release Tessick. Step 1 of his launch list is a demo that someone evaluating it can start with one command and use within about a minute, with no database or secrets to set up. Before this, `docker-compose.yml` needed a `.env` with two secrets, built the image from source (minutes), started with no projects, and printed the admin's password once in its log.

**Decided with Elliot:**
- CI publishes the image to GHCR, so the demo downloads a ready-made image.
- The demo data is the existing report demo (12 cases, 8 runs), unchanged.
- The sign-in page shows the demo's credentials.
- "No sample projects on startup" stays the default; demo mode is an opt-in exception (CLAUDE.md, Decisions to keep).

**The demo** (`docker-compose.demo.yml`, README "Try it in a minute", `deployment.md` "Trying it"):
- `curl -fsSLO …/docker-compose.demo.yml && docker compose -f docker-compose.demo.yml up`, then sign in at http://localhost:3001 as `admin` / `tessick-demo-admin`.
- `name: tessick-demo`, so its containers and volumes never mix with `docker-compose.yml` in the same folder (both would otherwise be project `tessick`, sharing `tessick_db-data`).
- PostgreSQL with a fixed password and no published port; Tessick only on `127.0.0.1` (`TESSICK_PORT`, default 3001); evidence on a volume. `down -v` resets it.

**Demo mode** (`TESSICK_DEMO=true`, `resolveDemoMode` in `config.ts`; refuses anything but true/false):
- The first admin's password is `DEMO_ADMIN_PASSWORD` (`tessick-demo-admin`, not forced to change), unless `ADMIN_PASSWORD` is set. Demo mode wins over the in-memory database's `password`, so the dev server in demo mode matches what the sign-in page shows.
- `JWT_SECRET` and `SECRETS_KEY` may be unset even with a real database: each is random for the process, as on the in-memory database. A restart signs everyone out; no secret is ever written in the compose file.
- **The project is loaded once, into a fresh database:** when the first admin is created on this start, `createServer` loads the Report Demo through its own routes in-process (`app.inject`, User-Agent "Tessick demo loader"), as that admin, after every route is registered. The plan said "when there are no projects". The change is that a demo project someone deleted doesn't come back on a restart. A failure is logged and leaves the demo without its project.
- A log block (`demoBanner` in `demo/demoMode.ts`): it's a demo with a public password, how to sign in, and the first time the demo project's token in a ready-to-paste `claude mcp add` command.
- **`GET /api/v1/instance`** (`routes/instance.ts`, no sign-in, `operationId: getInstance`): `{ demo: null }`, or in demo mode `{ demo: { username: 'admin', password } }`, with `password: null` when `ADMIN_PASSWORD` chose it, so a chosen password is never published.
- **Shared data:** the report demo's data and steps moved from `scripts/report-demo.ts` into `src/demo/reportDemo.ts` (`loadReportDemo(api, credentials, log)`), so the script (over HTTP) and demo mode (in-process) load the same project. The script's output is unchanged.

**Sign-in page** (`LoginPage.tsx`): reads `/instance` once; in demo mode an amber note ("Demo instance. Sign in as admin with the password … It's for trying Tessick: don't keep real data here.") and both fields filled in, unless someone has typed in them. If the request fails, the page is as before.

**The image** (`.github/workflows/ci.yml`, `Dockerfile`):
- The `docker` job builds the image under its published name and starts `docker-compose.demo.yml` from it (`--wait`). It then checks `/instance`, signs in with the demo password and finds Report Demo.
- A new `publish` job, only on pushes to `main` after the test, PostgreSQL and Docker jobs pass:
  - builds `linux/amd64` and `linux/arm64` with Buildx (QEMU for arm64) and pushes `ghcr.io/elliotnewtonmiller/tessick`, tagged `latest` and `sha-<commit>`;
  - adds the OCI labels: the source repository, `AGPL-3.0-only` and a description;
  - logs in with `GITHUB_TOKEN` (`packages: write` on that job only) and caches layers in GitHub Actions.
- The Dockerfile's build stage runs on the build machine's own platform (`--platform=$BUILDPLATFORM`): its output is plain JavaScript, so only the runtime stage's `npm ci --omit=dev` is emulated for arm64.
- **Elliot's step:** a new GHCR package is private. He makes it public once, after the first publish (backlog, "Make the Docker image public").

**Also:** `.claude/launch.json` gets `api-server-demo` (the dev server with `TESSICK_DEMO=true`).

**Docs:** README, `deployment.md` (the demo; the published image; `TESSICK_DEMO` in the table; the security checklist), RFC 03 (the route, and which routes need no credential), CLAUDE.md/AGENTS.md (configuration, commands, layout, the decision), `manual_test_backlog.md` (the demo from a clean machine; making the package public).

**Tests:**
- New `apps/server/tests/demo_mode.test.ts` (6):
  - `resolveDemoMode`;
  - random secrets in demo mode on a real database;
  - the demo admin password, with `ADMIN_PASSWORD` winning;
  - a fresh database in demo mode gets Report Demo (12 cases, one plan, 8 runs, 88 results) and the demo sign-in, and its token reads reports;
  - deleted, it stays deleted after a restart against the same database;
  - with `ADMIN_PASSWORD`, `/instance` shows no password; without demo mode, `demo: null` and no project.
- `openapi.test.ts`: 131 documented routes; `/instance` needs no credential and is `getInstance`.
- `app.smoke.test.tsx` +1: the note and the filled-in fields, and no note without demo mode.

**Verified:**
- **Browser:** the dev server in demo mode, at `127.0.0.1:3000` in a separate tab. The log showed the demo block, and the sign-in page the note with both fields filled. Log In worked; Report Demo was selected; Reports' Overview showed 88 results with the activity chart; in Execute, `p` on DEMO-12 recorded Passed.
- **Script:** `scripts/report-demo.ts` against the same server made "Report Demo 2" with the same output as before.
- **Docker** (`postgres:17-alpine` and `node:22-slim` pulled with Elliot's permission): the image built in 90 seconds. `TESSICK_PORT=3091 docker compose -f docker-compose.demo.yml up -d` answered `/instance` and signed in, with Report Demo, 13 seconds after `up`. The database had no published port, Tessick listened only on `127.0.0.1`, and the log showed the demo block. `down -v` removed both `tessick-demo_*` volumes.
- **Not verified:** the publish job and the arm64 image run only on GitHub after a push.

Each workspace's tests pass on their own (882 passed, 4 skipped: core 219, db 138, server 467 + 4 skipped, web 58); typecheck clean; the Docker build ran the production build.

## The root test run no longer runs out of memory; the image's GHCR details (2026-11-17)

**The root `npm test` stall.** Twice on 2026-11-16 the root run printed Vitest's start line and then nothing for hours (once taking the agent's session down with it), while each workspace's tests passed on their own.
- **The cause** (measured with `free` and each worker's RSS every 5 seconds): a Vitest worker running server tests settles around 1.3 to 1.6 GB, since every test starts a server on its own in-memory Postgres (PGlite). Vitest's default is one worker per core but one: 7 on Elliot's 8-core, 16 GB laptop. Within 30 seconds the 7 workers held about 8 GB and climbing, with 2.5 GB of RAM left beside Chrome and the Claude app, so the machine swapped and the run looked stalled. CI's 4-core runner starts 3 workers, which is why CI never showed it.
- **Ruled out:** a leak. `createServer()` doesn't close a database it made itself, and about 70 test files rely on `app.close()` alone. Closing it in an `onClose` hook was tried and measured: the largest file (26 tests) peaked at the same 1.3 to 1.6 GB either way, as unreachable PGlite instances are collected anyway. So that change wasn't kept.
- **The fix** (`vitest.config.ts`): `maxWorkers` is as many workers as free memory allows at 2.5 GB each (`os.freemem()`, which on Linux is MemAvailable), at least 1 and at most Vitest's default. `--maxWorkers=N` still overrides it. On this laptop that's 4 workers; on CI it stays 3.
- CLAUDE.md/AGENTS.md (Testing): the worker limit and why.

**The published image's details on GHCR** (`.github/workflows/ci.yml`, `publish` job):
- GHCR's package page reads a multi-platform image's description and license from the image index's annotations, and the first publish set only labels (on each platform's image). The metadata action's annotations had defaulted to the repository's GitHub description and license, which GitHub reports as `AGPL-3.0`: the AGPL's text is the same for "-only" and "-or-later", so its license detector can't tell them apart. `LICENSE` is right and unchanged; the "-only" is stated in the README and the `package.json` files.
- Now the job sets the title, description and `AGPL-3.0-only` as annotations too, at the manifest and index levels (`DOCKER_METADATA_ANNOTATIONS_LEVELS`), and passes them to the build.
- The Docker actions moved to their Node 24 majors (GitHub warned that the Node 20 ones are deprecated): `setup-qemu-action` v4, `setup-buildx-action` v4, `login-action` v4, `metadata-action` v6, `build-push-action` v7. Their breaking changes (removed deprecated inputs and environment variables) touch nothing the workflow uses. Tessick itself still runs on Node 22.

**Verified:**
- The root `npm test` on the laptop, twice in a row, with memory sampled every 5 seconds and a guard that would stop the workers below 1.5 GB free (it never fired): 117 files passed and 1 skipped, 882 tests passed and 4 skipped, in 349 and 376 seconds. The first run chose 4 workers (peak 5.4 GB together, at least 4.8 GB of RAM always free); the second, starting with less free memory, chose 3. Before, the same command had 7 workers holding 8 GB after 30 seconds and was stopped.
- Typecheck clean.
- On GitHub, after the push (CI run 44032849224, commit `3cffbc8`): every job passed, the tests in 6m25s with 3 workers as before, with no Node 20 warning. The publish took 32 seconds from the layer cache. The published `latest` index, read from the registry without signing in, has amd64 and arm64 and the annotations: title Tessick, our description, `AGPL-3.0-only`, the source repository and the commit.

## Moving from TestLink: a guide, and TestLink's two other export shapes (2026-11-17)

**Why:** TestLink admins looking for a way out are a large part of Tessick's audience, and nothing showed them the simplest path: TestLink's XML export, then Tessick's Import wizard. `deployment.md` had one paragraph pointing to the database migration, and `testlink_compat_api.md` covers that migration as a reference. Asked for by Elliot as one short Markdown guide.

**The guide:** a new `docs/migrating_from_testlink.md`. It covers:
- the two ways out, with a table of what each brings;
- creating the project with TestLink's prefix;
- TestLink's export and each step of the Import wizard;
- what comes across and how;
- importing from a script with `curl` and a project API token;
- the database migration, including `mysql2` for MySQL/MariaDB and a `docker-compose.override.yml` that opens Tessick's database to the machine while migrating;
- keeping TestLink scripts on the compat API;
- what's different after the move.

It's linked from:
- the README's feature list;
- `deployment.md`'s "Moving from TestLink";
- CLAUDE.md/AGENTS.md's doc map.

**Two gaps found while writing it,** both in `packages/core/src/ingestion/SaxXmlParser.ts`, and both confirmed by parsing hand-made files before changing anything:
- **TestLink's export of a whole project** wraps its suites in a nameless `<testsuite id="" name="">`, the project itself. That became a top-level suite "Unnamed Suite" holding the whole tree. Now its suites are the top-level suites.
- **TestLink's export of single test cases** (`<testcases>`, with no suite) imported nothing, without a word, since cases were only kept inside a suite.
  - Now such cases go into one top-level suite, `Imported cases` (`LOOSE_CASES_SUITE_NAME`), each with a `CASE_OUTSIDE_SUITE` warning in the dry run.
  - A file that starts with `<testcases` is also recognised without a `.xml` name.
- RFC 03 §6.2's TestLink XML table has both.

**Tests:**
- `packages/core/tests/ingestion.test.ts` +2: the whole-project export, and `<testcases>`.
- `apps/server/tests/testlink_xml_ids.test.ts` +1: a whole-project import keeps TestLink's suite ids at the top level. A `<testcases>` dry run warns and names the suite, and the import adds it with the case's TestLink id.

**Verified:**
- **Following the guide in the browser:** the dev server at `127.0.0.1:3000`, in a separate tab.
  - Created the project Shop with prefix TL, then imported a hand-made whole-project export through every step of the wizard.
  - Result: 3 suites at the top. TL-331 was HIGH, MANUAL, approved, with plain-text steps (`&mdash;` decoded), its Component value and both keywords.
- **The guide's `curl` commands, with a project token holding `IMPORT_DATA`:**
  - the same file again gave 3 new versions and no copies;
  - a `<testcases>` file went into "Imported cases", with the warnings.
- **`docker compose config`:** with the guide's override file, the database port is published on `127.0.0.1:5432`.
- The guide's labels were checked against the app: Preview Import, Create New / Map to Existing / Drop, Run Import, User Roster → Reset Password. The counts and warnings are on the Duplicates step.
- **Not verified:** a real TestLink's export, and the migration against a real TestLink database (as before: TestLink 1.9.20's PostgreSQL schema only). Both are in the backlog, and the guide says so.


The root `npm test` passed: 117 files passed and 1 skipped, 885 tests passed and 4 skipped. Typecheck clean.

## A real TestLink export: lists and tables, cases sharing a title, line breaks on screen (2026-11-18)

**Why:** Elliot gave a real TestLink 1.9 export of a whole project to test the migration guide with: 724 cases in 178 suites, 1.9 MB. It's the whole-project shape fixed on 2026-11-17 (a nameless outer `<testsuite>`), and it came in with its real top-level suites. It also found three problems that hand-made files hadn't.

**1. HTML lists, tables and editor whitespace** (`cleanHtmlText` in `packages/core/src/ingestion/SaxXmlParser.ts`). TestLink's editor indents its HTML and wraps list items and table cells in `<p>`. The old cleaner only removed tags. So list items lost their bullets and were separated by blank lines and tabs, and table cells ran together. Now:
- In text with HTML tags, the source's own line breaks and indents collapse to spaces, as a browser shows them.
- `<br>` and paragraphs make the lines.
- `<ul>` items become `- item` lines, and `<ol>` items `1. item` lines (nested lists numbered separately).
- A table row becomes one line, with its cells joined by ` | `.
- There's at most one blank line, and none between a list's items.
- Text without tags keeps its own line breaks, as before. This matters for TestLink API clients and CSV.

The same function serves the XML import, the database migration and the TestLink-compatible API's writes, so all three get this.

**Left as they are:** two cases whose HTML is escaped twice inside TestLink itself (`&lt;p&gt;`, and one literal `\u2014`). TestLink shows those as text too, so Tessick keeps what TestLink holds.

**2. Two TestLink cases with one title in a suite became one** (`routes/ingestion.ts`).
- TestLink allows that (here cases 1388 and 1451). A case counted as a duplicate when its id or its title-in-suite matched. So the second case matched the first, created moments earlier in the same import, and became its version 2: one case lost, and the import said 723 cases from 724.
- The import also asked for "id or title" in one query, so a re-import could version the wrong case.
- **Now:** a case that has an id in the file is matched by that id only. Title in the same suite is used only for cases without an id. This applies to the dry run and the import.
- RFC 03 §6.4 and the guide say so.

**3. Line breaks on screen** (`spec/CaseDetailPane.tsx`, `execute/ExecutionPane.tsx`). An approved case's summary, preconditions and step cells were plain blocks, so every line break in them showed as a space: lists and tables ran into one paragraph. (Drafts use text boxes, which is why this hadn't shown.) Imported cases arrive approved, so every TestLink case looked like that. Those blocks now use `white-space: pre-wrap`, with `overflow-wrap: anywhere` for long URLs.

**Docs:**
- the guide: what the text becomes, the duplicate rule, and its tested-with line (now the real export, without its name);
- RFC 03 §6.2 (the conversion) and §6.4 (the duplicate rule);
- the backlog.

**Tests:**
- `packages/core/tests/ingestion.test.ts` +1: lists (with a nested numbered list), a table with paragraphs in its cells, editor whitespace, and plain text keeping its line breaks.
- `apps/server/tests/testlink_xml_ids.test.ts` +1: two cases with one title in a suite are two cases on import, and each gets its own version on re-import. It fails on the old matching.

**Verified with the real file:**
- **Dry run:** 0.2 seconds, 724 cases to create, 10 custom fields to map.
- **Import:** 7 seconds, with the mappings someone would choose (Type and automationStatus as single selects; Sprint, References, automationReference and jiraKey as text; the 4 empty ones dropped). 178 suites and 724 cases, every TestLink id there as `CT-n` (checked against the file: none missing, none extra), and 6 fields created, with no values skipped.
- **A second import:** 724 versions, no new cases.
- **In a separate tab at `127.0.0.1:3000`:**
  - CT-1851's table reads as rows, and CT-1818's list as `- ` lines, in the Spec pane and, after adding both to a plan and run, in the Execute pane.
  - CT-1818's Automation Status, Jira Key, Sprint and Type are there.

**Not changed, for Elliot to decide:** TestLink's workflow status isn't read from XML, so every imported case is APPROVED. In this file, 617 cases are drafts in TestLink (status 1), 105 are final (7), and 2 are in review or rework. The database migration does map the status.


The root `npm test` passed: 117 files passed and 1 skipped, 887 tests passed and 4 skipped. Typecheck clean.

## TestLink XML imports keep TestLink's status (2026-11-18)

**Decided with Elliot:** drafts stay drafts. Until now the TestLink XML import made every case APPROVED. In his real export that's 619 TestLink drafts (617 drafts plus one each in review and rework) shown as approved, beside 105 final cases. The database migration already kept TestLink's status.

**Now:**
- **The parser** (`SaxXmlParser.ts`) reads each case's `<status>` and `<active>` into `ParsedCase.status`, with the migration's own mapping (`versionStatusFromTestLink`): final → APPROVED, obsolete or `active` 0 → DEPRECATED, any other status → DRAFT. With only one of the two, it takes TestLink's default for the other (draft, active). With neither (older exports), `status` stays unset.
- **The import** (`routes/ingestion.ts`) writes that status on a new case's version, on a VERSION_UP's new version, and on OVERWRITE's version when the case had none. A draft gets no reviewer. Unset means APPROVED, so CSV, JSON, JUnit and TestRail imports are unchanged.
- OVERWRITE of an existing version keeps that version's status, as before. Webhooks are unchanged: an import sends only `import.completed`.

**Docs:**
- **The guide:** the status mapping. It says drafts must be approved before a plan can hold them, with **✓ Approve** or `POST /projects/:id/cases/bulk` with `action: "approve"` (up to 500 per call). It also says a re-import's versions take TestLink's status at the time.
- RFC 03 §6.2 has a `<status>`/`<active>` row, and `testlink_compat_api.md` has the XML import's note.

**Tests:**
- `packages/core/tests/ingestion.test.ts` +1: statuses 7, 1, 2, 4 and 5, inactive, `<active>` alone, and no status.
- `apps/server/tests/testlink_xml_ids.test.ts` +1: a draft, a final and a status-less case come in as DRAFT, APPROVED and APPROVED, read with `GET /cases/:caseId/versions/latest`.

**Verified with the real export** (dev server, a fresh project):
- 724 cases, of which 619 are DRAFT and 105 APPROVED. Each case's status was compared with its `<status>` in the file: no mismatches, and the same 724 ids.
- In a separate tab at `127.0.0.1:3000`, the draft CT-1413 shows "v1 DRAFT" with **✓ Approve** and editable text boxes, and its "+ Add" to a plan is greyed out.
- `cases/bulk` with `approve` approved two of the drafts.


The root `npm test` passed: 117 files passed and 1 skipped, 889 tests passed and 4 skipped. Typecheck clean.

## MCP can approve test cases; the token form warns about it (2026-11-18)

**Decided with Elliot:** AI agents may approve test cases over MCP, with a warning in the token form when that's switched on. This changes the 2026-10-12 decision that MCP has no approve tool. Deprecate, restore and delete stay off MCP.

**What blocked it:** only the missing tool. `SPEC_APPROVE` could already be given to a token, and the approve routes don't refuse MCP's inner requests.

**The tool:** `approve_cases` (`apps/server/src/mcp/writeTools.ts`).
- It takes `project_id` and up to 500 case ids or readable ids, and calls `POST /projects/:id/cases/bulk` with `action: "approve"` as the caller. Each case succeeds or fails on its own: a case with no DRAFT, or a required custom field unset, gets the route's message.
- It's offered to API tokens holding `SPEC_APPROVE` (`write.permissions`), and an MCP-only token can use it.
- Its description and the MCP instructions (`mcpServer.ts`) tell the agent to approve only when the user asks, and to say which cases it approved.
- Audit: the approval's `CASE_VERSION_APPROVED` row says "(via Tessick MCP)", with the token as a `SERVICE_ACCOUNT`, beside the usual `MCP_WRITE` row.

**The warning** (`AdminPanelModal.tsx`, API Tokens, New Token):
- An amber banner shows while SPEC_APPROVE is on and the token works with MCP ("REST API and MCP" or "MCP only"). It says an agent could approve drafts, its own included, skipping a person's review. It doesn't block Create Token.
- The "MCP only" hint no longer says "no approving".

**Docs:**
- CLAUDE.md/AGENTS.md (Decisions to keep: AI agents);
- `reports_api_and_mcp.md` (the token advice, the tool table, how write tools are kept safe);
- RFC 04's threat model;
- `api_roadmap.md` (step 6, and the Decisions row);
- the README.

**Tests:**
- `apps/server/tests/mcp_write.test.ts` +1:
  - an MCP-only token with SPEC_APPROVE is offered `approve_cases`, and a token without it isn't (calling it says it lacks SPEC_APPROVE);
  - it approves the agent's own draft, while an approved case fails on its own;
  - the approval's audit row is marked as made through MCP;
  - the token is refused on the REST route itself.
- `mcp.test.ts`: `approve_cases` is in the write tools' list (`readOnlyHint: false`).

**Verified live** (dev servers, a separate tab at `127.0.0.1:3000`):
- **In Admin Panel → API Tokens:** turning SPEC_APPROVE on with "REST API and MCP" showed the warning. "REST API only" hid it, "MCP only" brought it back, and turning SPEC_APPROVE off hid it.
- **Then an MCP-only token** with SPEC_VIEW, SPEC_CREATE and SPEC_APPROVE was created from the form. With it, over `/mcp`:
  - `tools/list` had `approve_cases`;
  - `create_case` made TL-351 as a DRAFT, and `approve_cases` approved it;
  - approving an already approved case failed alone with `VERSION_NOT_DRAFT`;
  - the token got 403 on the REST API.
- **The audit log:** `MCP_WRITE` rows for each call, and the `CASE_VERSION_APPROVED` row with "claude-code/2.0 (via Tessick MCP)".


The root `npm test` passed: 117 files passed and 1 skipped, 890 tests passed and 4 skipped. Typecheck clean.

## Ready to go public: the README, releases, and the arm64 image checked in CI (2026-11-18)

**Why:** Elliot is preparing the launch (logo, GIFs, a website), and asked whether the README is ready to be public.

**README:**
- "Coming from TestLink?" now sits right under the first line, rather than as the 8th feature bullet. TestLink admins are the main audience.
- The sections are in a visitor's order: try it, run it for real, the API, then development. The development quick start is merged into Development.
- **Contributions:** not accepted for now (decided with Elliot): the README says so and asks for bug reports and ideas as issues. The contributor license agreement it promised is gone. CLAUDE.md/AGENTS.md (Decisions to keep) say a CLA comes first if that changes.

**Releases** (`.github/workflows/ci.yml`):
- A git tag `v1.2.3` runs CI and publishes the image as `1.2.3`, `1.2` and `1`.
- `latest` is now only `main`'s newest image, so a tag doesn't move it. `sha-<commit>` stays.
- `deployment.md` recommends pinning `1` or a full version for a real installation, and its `docker run` and compose examples use `:1`.
- `v1.0.0` is to be the first release (root `package.json` 1.0.0), with a GitHub release.

**arm64 checked in CI:** a new job, "The published image runs on arm64", runs after each publish on GitHub's arm64 runner (`ubuntu-24.04-arm`).
- It pulls the image just published (by its `sha-` tag), checks it's arm64, and starts the demo with the same checks as the amd64 job: the sign-in, and Report Demo loaded.
- Docker on an Apple Silicon Mac runs this same linux/arm64 image, so it stands in for the Mac check in the backlog, which Elliot can't do. The job reads the token with `python3`, since the arm64 runner's image may not have Node.

**Backlog:** Elliot's launch tasks, in order:
1. the logo;
2. the README's hero GIF and screenshots;
3. demo videos;
4. the website;
5. then on GitHub: the website link, topics, a social preview image and a new description (suggested);
6. a way to reach him about the commercial license;
7. optionally, the word "faster".

The CLA task became a note, and the Mac check points to CI.

## The logo: Elliot's mark and wordmark replace the ⚡ emoji (2026-11-18)

**Why:** Elliot made the logo (a mark, the T with a check, as SVG; and a white "TESSiCK" wordmark, as WebP) and asked for it in the app in place of "⚡ TESSICK", keeping only the mark in the top bar if both took too much room.

**Files** (moved from the repo root, where Elliot put them):
- `branding/`:
  - `tessick-mark.inkscape.svg` is his file, unchanged, for editing;
  - `tessick-mark.svg` is a clean copy: 2 KB instead of 79 KB (Inkscape had kept 94 gradients, of which 7 are used, plus an unused shadow filter), and its `viewBox` cropped to the artwork, so it sizes like the art in a line of text;
  - `tessick-wordmark.webp`;
  - `README.md` says which file is which, and how to make a clean copy after editing.
- `apps/web/src/assets/` has the app's copies (the Dockerfile copies only `apps/` and `packages/`). Vite hashes them in the build; the small mark is inlined as a `data:` URL, which the page's CSP already allows (`img-src 'self' data:`).

**In the app:**
- **Top bar:** the mark at 22 px, then the wordmark at 13 px. Together 119 px wide, against about 105 px for the old text, so both stay.
- **Sign-in page:** the mark at 56 px above the wordmark (inside the `h1`, alt "Tessick"), in place of the emoji box and the gradient text.
- **Loading screen:** the mark before "Initializing Tessick...".
- **Favicon:** the mark (`index.html`; there was none).

**README:** the mark before the title. The white wordmark would disappear on GitHub's light theme, so it isn't used there.

**Verified:** typecheck and the web tests; live at `127.0.0.1:3000` (the sign-in page, the top bar, the images loaded, the favicon answering `image/svg+xml`); `npm run build` gives hashed files and rewrites the favicon link.

## A project for filming, plus two fixes it turned up: case order and checkbox imports (2026-11-20)

**Why:** Elliot is making the demo clips for the README and website. The Report Demo's cases have placeholder steps ("Do: Add item to cart" / "It works"), which look thin on camera, and the TestLink import clip needed a TestLink export that isn't anyone's real data.

**The showcase** (`apps/server/scripts/showcase/`):
- `load-showcase.ts` loads "Storefront" (SHOP) into a running server over the API: 34 cases in 14 suites (accounts, catalog, cart and checkout, orders) with real summaries, preconditions and steps, a Platforms multi-select field, and the plan "Release 2.4 Regression" with runs `2.4.0-rc.1` to `rc.8`, two days apart.
  - The history gives every report something: a flaky case (Pay with a saved card), a regression (Apply a discount code), a new failure (the cart after signing in again), a slowing case (Search by product name), a pass on retry, a blocked result.
  - `rc.8` is left open: CI has recorded its 22 automated cases (20 passed, 2 failed), and its 12 manual cases wait for the keyboard-execution clip.
  - The manual results of earlier runs go in as a batch with their run's date. One at a time, the API dates them now, and the Overview's activity chart became one spike on today. So they count as API results; the first results "by people" are the ones recorded on camera.
  - At the end, it prints the commands for the CI clip, with the token and plan id to set off camera.
  - The case data is in `cases.ts`.
- `junit-rc9.xml`: the CI clip's report, 22 tests named by suite (class) and title, with one failure and one skip. Checked: all 22 match their cases.
- `testlink-export.xml`: a TestLink 1.9 "Export All Test Suites" file for a made-up "Mobile Banking" project (prefix BANK): 13 cases in 7 suites, HTML lists and a table in steps, two custom fields (Component; "Regulatory requirement", Yes/No), keywords, two drafts and an obsolete case. Checked: the import gives BANK-101 to BANK-113, the drafts and the deprecated case, and every field value.

**Fix: cases listed in number order.** The spec tree and searches listed SHOP-1, SHOP-10, SHOP-11 ... SHOP-19, SHOP-2: the database's text order. `TestCaseRepository.findByProject` and `findBySuiteIds` now sort with numbers in order (`localeCompare` with `numeric`, as reports already did). Test: `external_ids.test.ts` (11 cases come back ORD-1 to ORD-11).

**Fix: CHECKBOX values in imports.** The import's preview suggests a checkbox for a field whose values are all yes/no, true/false or 1/0, but the import then refused every such value ("expected a boolean"), since text was passed through as it was. Every "Regulatory requirement" value in the sample export was skipped. Now `checkboxFromText` (`packages/core/src/ingestion/importFieldValues.ts`) reads those six words in any case, and anything else is skipped with `Not yes or no: "…"`. RFC 03 §6 says so. Tests: `importFieldValues.test.ts`, and `import_ids_and_numbers.test.ts` (a TestLink file's Yes, No and "maybe").

**Verified:** typecheck and the full test suite. On the dev server: the load, the Storefront in Spec, Execute (`rc.8`) and Reports at `127.0.0.1:3000` in a separate tab, the JUnit file into a throwaway run (deleted after), and the TestLink file into a throwaway BANK project (the server was restarted after, so both clips start clean).

## The SVG wordmarks, and the full logo in the README (2026-11-20)

**Why:** Elliot made the wordmark as SVG, in white and black, and asked for them in place of the WebP.

**Files** (`branding/`, its README says which is which):
- `tessick-wordmark-white.svg` and `-black.svg`: clean copies of his files (about 5 KB instead of 8): no Inkscape metadata, and without an empty `<text>` element left in them. The letters were already a path, so no font is needed. Drawn the same as his files (Inkscape renders differ only by anti-aliasing).
- `tessick-wordmark-white.inkscape.svg` and `-black.inkscape.svg`: his files, renamed to match the mark's (`tessick-logo-text-*.svg` before).
- `tessick-logo-white.svg` and `-black.svg`: new, the full logo, the mark and the wordmark side by side (the word 13/22 of the mark's height, centred, as in the app's header; the gap 5/22). GitHub can't line up two images or style them, so the README's heading needs one image; also for the website and social preview.
- `tessick-wordmark.webp` is removed, from `branding/` and the app.

**App:** `apps/web/src/assets/tessick-wordmark.svg` (the white one) in the header and on the sign-in page. The header's gap between the mark and the word is 5 px, as in the full logo.

**README:** the heading is the full logo in a `<picture>`: the white one when GitHub is dark (`prefers-color-scheme: dark`), the black one otherwise. Its text (`alt`) is "Tessick".

**Verified:** the header and sign-in page at `127.0.0.1:3000` (a separate tab); both full logos in Chrome on dark and light backgrounds, and rendered with Inkscape; the web tests and the production build.

**Update (same day):** Elliot moved the wordmark's dot down, closer to the "i" (both Inkscape files), and deleted the clean copies and full logos so they'd be remade. They're rebuilt from his files the same way (the clean copies render as his do, up to anti-aliasing), with the app's copy (`apps/web/src/assets/tessick-wordmark.svg`); checked on the sign-in page.

## Released: Tessick 1.0.0 (2026-11-20)

The tag `v1.0.0` (commit `fd71c4a`) and its [GitHub release](https://github.com/ElliotNewtonMiller/Tessick/releases/tag/v1.0.0), with notes on trying it, the image tags, what's in it and moving from TestLink.

- **CI:** the `main` run (44827338963) and the tag's run (44828445291) passed every job, including the arm64 check. The tag's run published `ghcr.io/elliotnewtonmiller/tessick:1.0.0`, `1.0` and `1`. Checked with `docker manifest inspect`: each holds amd64 and arm64.
- **Versions from here** (asked by Elliot): semantic versioning, as CLAUDE.md now says. A patch is fixes only (1.0.1), a minor adds without breaking (1.1.0), a major breaks something users rely on (2.0.0). To release: change the root `package.json` version, push a `v<version>` tag, and write the GitHub release from the changelog's entries since the last tag.

## The demo clips run through: three fixes, and a tested filming guide (2026-11-23)

**Why:** Elliot started recording the clips from the list the agent gave him, and they "quickly failed". The agent ran every clip itself, at `127.0.0.1:3000` in its own tab.

**What went wrong in the instructions** (not the app):
- **Clip 1** said to click the **Accounts** suite in Execute mode and press `j` to SHOP-4, 8 and 9. In Execute mode a suite shows only its *own* cases (decided 2026-11-15), and Accounts has none, only sub-suites, so the queue was empty ("None of this suite's cases are in this test plan"); `j` also stays within one suite. The rule is kept. The clip now filters the queue to **Verdict: UNTESTED**: each `p` records, the case drops off, the next one opens.
- **Clip 2** said the discount code shows under Test Health's "Always failing"; it has failed twice, not enough for that list.
- **Clip 5** said to add steps and then Approve, but an admin's new case starts approved (`SPEC_AUTO_APPROVE`, as for Test Lead); steps go in a draft made with **Edit**, or a **Duplicate**.

**Fixes in the app:**
- **New runs show up without a reload.** After CI made `2.4.0-rc.9` (a JUnit upload with `run_name`), the Run picker didn't list it until the page was reloaded, which also drops you into Spec mode. Now the window's `focus` event refreshes what the app shows (`App.tsx`):
  - the spec tree;
  - in Execute mode, the queue with its runs; elsewhere, the run list.

  So a run CI made, its results, and cases an agent wrote over MCP appear when you come back from the terminal. Selections stay. Execute mode refreshes the whole queue rather than the run list alone, because the two share a request sequence and the runs-only request would cancel a queue load in flight.
- **An import ends where its cases are.** After importing into a new project from Execute mode, the wizard closed onto an empty screen (no plan yet). Now a successful import switches to Spec mode, and to the project the file went into (`onImportComplete(projectId)`).
- **The Import wizard follows the current project.** Reopened, it kept the project of its previous import, even after switching projects: an easy way to import into the wrong one. Closing it now forgets the project; "Import Another File" (same session) still keeps it.
- A comment in `registry.ts` still said MCP has no approve tool; fixed.

**The filming guide:** `apps/server/scripts/showcase/README.md`, the eight clips with the steps as run, in recording order. The loader's printed `curl` now pipes to `jq -c '.summary, .run'`, two lines instead of a screen of JSON.

**Tests:** `app.smoke.test.tsx`: a run added after loading appears on `focus` in Spec and Execute mode, the chosen run stays chosen, and the queue stays (checked to fail without the listener).

**Verified live** (the agent's tab):
- **Clip 1:** with the filter, `j`, `p` and `f` + a note + Ctrl+Enter; the note was saved (API).
- **Clip 2:** Overview, Run, Test Health and a case's history.
- **Clip 3:** the `curl`; the new run appears on focus in Spec and Execute mode.
- **Clip 4:** a new project, then the whole wizard with the sample file: 13 cases, 2 fields, 0 values skipped. It ends in Spec mode on that project, also when imported from Execute mode on another project; reopening the wizard follows the current project.
- **Clip 5:** + Case, Edit, a step, Approve, + Add.
- **Clip 6:** a pasted PNG (a synthetic paste event); the viewer opens it.
- **Clip 7:** an MCP-only token creates a draft through `/mcp`, which appears in Payment on focus, and REST refuses the token; `claude mcp add`'s syntax checked against `claude mcp add --help`.

The dev server was then restarted and Storefront reloaded, so the clips start clean.

## A token for a project that's gone: a 500, from a picker that kept a stale project (2026-11-23)

**Why:** Elliot, filming clip 7, got `500` from `POST /projects/01a205c6…/api-tokens`. That project was Mobile Banking, made in the agent's test run and wiped when the dev server restarted for his clean start.

**What happened:**
- `useScope` lives in `App`, which stays mounted across a sign-out, so the project list from before the restart was still there when he signed in again.
- The Admin Panel's token form took that list's first project (Mobile Banking) a moment before the fresh list arrived, and never checked again.
- The picker then *showed* Storefront, while tokens went to the missing project.
- The server let the insert reach the database, whose foreign key refused it: a 500.

**Fixes:**
- **Server:** `authenticateRequest` answers `404 Project not found` when a known caller names a `:projectId` that doesn't exist (`sendIfProjectMissing` in `middleware/auth.ts`; the old body is now `authenticateCaller`). It covers every route, whether it authenticates through `requirePermission` or directly. Creating a token, a suite or a webhook in a missing project were all 500s, and several lists answered 200 with nothing. Someone not signed in still gets 401, so the check tells them nothing. The OpenAPI spec documents the 404 on every route naming a project (`completeOperation`).
- **Web:** signing out clears the project list (`useScope`), so the next sign-in, perhaps as someone else, never works with the last one's. And every project picker falls back to a project that exists when its choice leaves the list:
  - the Admin Panel's token form;
  - the Webhooks panel;
  - the Export and Import dialogs, which also open on the current project each time.

**Tests:** `missing_project.test.ts`:
- creating a token, a suite or a webhook in a missing project is a 404;
- every documented `/projects/{projectId}` route answers 404 (or 400 where body validation runs first), never 500, and documents its 404;
- without a sign-in it's still 401.

**Verified live** (the agent's tab, without restarting the API, so Elliot's recording data stayed): a throwaway project was chosen in the token form, then deleted; after signing out and in again in the same page, the form pointed at Storefront and created a token (201). The test token was revoked afterwards. The server's 404 reaches the dev server at its next restart.

## The README gets a GIF and screenshots; GitHub's social preview image (2026-11-23)

**Why:** the README was text only, and visitors decide in seconds. Elliot filmed the demo clips (`apps/server/scripts/showcase/README.md`) and took two screenshots from the Storefront project.

**What changed:**
- **`docs/media/`**, a new folder for the README's images:
  - `tessick-keyboard-execution.gif`: clip 1 (keyboard execution), under the README's first line. Elliot's own GIF of it was 45 MB at 1378 × 782 and 100 fps, over GitHub's 10 MB limit for showing an image. This one is made from his `clip1_processed.mp4` with ffmpeg at 960 px wide, 15 fps and a 256-colour palette: 3.8 MB, still 15 s. A 128-colour version (2.9 MB) made the small text softer; a full-width one (5.9 MB) is shown smaller on GitHub anyway.
  - `tessick-reports-overview.png` and `tessick-edit-testcase.png`: Elliot's screenshots, side by side under the feature list, with captions.
  - The other clips (2-8) are for the website and stay out of the repo, so cloning it stays light.
- **`branding/tessick-social-preview-logo.png`**: Elliot's 1280 × 640 image for GitHub's social preview (uploaded in the repo's settings; `branding/README.md` says so). Its GIMP file is kept out of git: `.gitignore` now ignores `*.xcf`.
- CLAUDE.md and AGENTS.md list `docs/media/` and the social preview.

**Verified:** frames from the GIF read clearly (case titles, steps, the note being typed, the status bar); every image path in the README exists; `git check-ignore` ignores the `.xcf`. How GitHub draws the README is checked after the next push (manual test backlog).

## A user guide to the web app (2026-11-23)

**Why:** the docs covered installing, migrating, the API and reports, but nothing explained the app's own screens. The website's Documentation page (aimed at TestLink users) needs one to link to.

**What changed:**
- **`docs/user_guide.md`**, in task order: signing in and the header; Spec mode (suites, cases, steps, versions with Edit/Approve/Deprecate/Restore and Duplicate, custom fields, search and filters); plans and runs (adding cases, retiring removed ones, closing and auto-closing runs); Execute mode (the queue and its filters, the hotkeys, notes, overwriting, evidence by button, drop and paste, the viewer and who may add or delete); Reports (each tab, case history, Limit to cases, links, report emails and schedules); Import and Export; the Admin Panel tab by tab; My Account with the TestLink API key; and a table of what each built-in role can do. It reuses the README's GIF and two screenshots from `docs/media/`; no new images.
- **Links:** the README (under "Try it in a minute"), and CLAUDE.md/AGENTS.md (repo layout and doc map, with a note to keep the guide current when a screen changes).

**How it was checked:** every statement against the web app's source (`apps/web/src`), the server where the UI defers to it (permissions, evidence rules, webhook retries, password policy) and CLAUDE.md's domain rules. Then live in the agent's own tab at `127.0.0.1:3000` against the running dev server, with Storefront loaded: the Spec panes (a suite lists only its own cases; no suite lists all), Execute mode in a throwaway project (`f`, a note and Ctrl+Enter moving to the next case; `p` on the last case auto-closing the run; the evidence panel asking for a result first; a pasted screenshot added after the close and shown in the viewer, "added after the run closed"), the Admin Panel's tabs, My Account, and the Run, Trends and Test Health reports. The throwaway project was deleted afterwards; Storefront's rc.8 was left untouched for filming.

**Found on the way, not changed:** the `[` and `]` hotkeys only show a message ("Toggled suite folder tree state"); they don't collapse or expand the tree, though CLAUDE.md says they do. The guide points to the **Expand all / Collapse all** button instead.

## The `[` and `]` hotkeys collapse and expand the suite tree (2026-11-23)

**Why:** Elliot found that `[` and `]` only showed "Toggled suite folder tree state" (the user guide's session noticed while writing it). CLAUDE.md and RFC 02 said they collapse and expand the tree: `useHotkeyEngine` sent the right signal, but `App.tsx`'s `onToggleSuiteExpand` was a placeholder that never changed the tree.

**Fix:** `[` collapses and `]` expands every suite with sub-suites, in Spec and Execute modes, exactly as the filter panel's **Collapse all / Expand all** button does (whose label follows). Both use a new helper, `withAllSuitesExpanded` in `utils/suiteTree.ts`. Chosen over changing the docs, since RFC 02 has always specified these keys.

**Docs:** CLAUDE.md and AGENTS.md, RFC 02's hotkey table and the user guide (its hotkey table and the tree's button) say what the keys do.

**Tests:** `suiteTree.test.ts`: the helper closes or opens every suite with sub-suites and keeps other entries. `hotkeys.test.ts` already checked that `[` and `]` send collapse and expand.

**Verified live** (the agent's tab at `127.0.0.1:3000`, Storefront): in Spec mode `[` left only the top-level suites showing, and `]` brought the sub-suites back, with the button reading "Expand all" and then "Collapse all"; `[` did the same in Execute mode.


## The website's address and the commercial-license email (2026-11-24)

**Why:** Elliot chose the commercial-license address, TessickTesting@gmail.com, and bought tessick.com for the website.

**What changed:**
- **README:** links to tessick.com under the GIF, and the License section's commercial license now says to email TessickTesting@gmail.com (it said to contact Elliot on GitHub).
- **CLAUDE.md and AGENTS.md:** the doc map's item 7 says where the website lives and that its copy describes Tessick's features.
- **Backlog:** the email and domain are ticked; Elliot's remaining steps (verifying the domain in GitHub, "publish", the DNS records, HTTPS) are spelled out.
- **The site's repo** (separate): the email in place of the highlighted placeholder; tessick.com in the canonical, social, JSON-LD, sitemap and robots addresses; the 404 page's links start at `/`; the local preview serves the folder itself; its README has the DNS records. A site published by a GitHub Actions workflow ignores a `CNAME` file, so the domain is set in the repo's Pages settings instead, and the workflow no longer copies one.

**Verified:** the site served locally: every page, the 404 page's links and assets answer 200; the email link reads and opens TessickTesting@gmail.com with no highlight. The README's tessick.com link works once the site is published and DNS is set.

## Importing TestLink test plans (2026-11-24)

**Why:** Elliot wants to bring TestLink's test plans across without the database migration. TestLink exports a plan's linked test cases as its own file (`linkedItems_<plan>.xml`: the plan's name and, for each case, its number, name, version, platform and execution order). The XML import brought only test cases.

**Found on the way:** the test case import read such a file as test cases. Its `<externalid>`s matched the project's cases, so under the default "Version up" each case in the plan got a new, empty, APPROVED latest version. It now refuses the file (`400 TESTLINK_PLAN_FILE`).

**What changed:**
- **Parser:** `packages/core/src/ingestion/testlinkPlanXml.ts` reads the plan file, and refuses anything else (a spec export, unreadable or cut-short XML). `SaxXmlParser` throws `TestLinkPlanFileError` on a `<testplan>` root.
- **Routes:** `POST /projects/:projectId/imports/testlink-plan/dry-run` and `/execute` (`routes/ingestion.ts`, logic in `services/testlinkPlanImport.ts`). The file is read as the other imports read it (multipart or JSON, the same slots and limits). `configuration` is `{ plan_name?, test_plan_id?, approve_drafts? }`. They need IMPORT_DATA and PLAN_MANAGE, and SPEC_APPROVE to approve drafts.
- **Matching:** each case by its TestLink number in the project (`PREFIX-n`, as the case import numbers it). Its state is READY, DRAFT, DEPRECATED, NOT_FOUND or ALREADY_IN_PLAN, and `title_differs` is set when Tessick's title isn't the file's. Warnings cover missing cases, renamed cases, drafts, deprecated cases, platforms, and "probably another project" when most are missing or renamed.
- **Execute** goes through the ordinary routes as the caller (`innerRequest`, as bulk changes do):
  - it creates the plan or uses an ACTIVE one (`422 PLAN_LOCKED` otherwise);
  - it approves drafts if asked;
  - it adds the cases in TestLink's execution order, then the file's;
  - it ends with an `IMPORT_EXECUTED` audit row on the plan and `import.completed` (format `TESTLINK_PLAN_XML`, with its own Slack line).

  So the plan rules hold (approved cases only, pinned at their current version). Like a bulk change it isn't one transaction, and each case gets an `outcome`.
- **Platforms:** Tessick has none. A case on several platforms is added once, and the platforms are linked to the plan (`compat_plan_platforms`), because the TestLink-compatible API refuses a result for a platform the plan doesn't have.
- **Web:** the Import wizard has **TestLink test plan (XML)**. Auto-detect switches to it on the server's `TESTLINK_PLAN_FILE`, so detection lives only on the server. Its steps are Upload → Test Plan → Results:
  - the Test Plan step (`PlanImportPanels.tsx`, helpers in `utils/planImport.ts`) offers a new plan (named from the file) or the existing plan of that name;
  - it shows tiles and the approve-drafts tick box (only with SPEC_APPROVE in the target project);
  - it lists every case with both titles when they differ.

  Afterwards `useScope.showImportedPlan` selects the plan once its project's plan list loads.
- **Docs:**
  - `migrating_from_testlink.md`: the table, and a new section 3, "Import your test plans";
  - RFC 03: §6, and the new §6.6;
  - the user guide;
  - CLAUDE.md and AGENTS.md;
  - the website's `/testlink/` and home page (its own repo, not published).

**Decided with Elliot:** drafts are offered for approval in the preview, to people who can approve, rather than skipped silently or linked as drafts. The entry point is the existing Import wizard.

**Known limit:** a second import into the same plan adds the missing cases after those already in it. TestLink's whole order holds when the drafts are approved in the first import. Tessick pins each case's current approved version; TestLink's version numbers aren't kept by the XML import.

**Tests:**
- `ingestion.test.ts`: the parser (platforms, repeated cases, empty order, not a plan, cut short), and the case parser refusing a plan.
- `testlink_plan_import.test.ts`:
  - states and order;
  - creating, then adding approved drafts to the same plan;
  - names, locked plans and both options at once;
  - the permissions;
  - the case import refusing a plan file without touching a case;
  - multipart.
- `webhooks.test.ts`: the Slack line. `planImport.test.ts` (web): the configuration sent and each case's text.
- `openapi.test.ts`: 133 documented routes.

**Verified live** (the agent's tab at `127.0.0.1:3000`), with Elliot's real exports, kept out of the repo:
- The spec: 724 cases.
- The plan, through the wizard on Auto-detect: 79 cases, 20 approved, 59 drafts, 12 with titles changed since the spec export.
- Without approving: 20 added and the plan selected. Into the same plan with approval: 59 approved and added, 20 already there.
- Spec mode showed 79/724 in the plan. No server errors.

## The plan's total above the suite tree (2026-11-25)

**What changed:** in Spec mode with a plan chosen, the suite tree's header shows how many of the project's cases are in the plan (`79/725 in plan`, `components/workspace/SuiteTreePane.tsx`), counted from the spec tree's cases (so deprecated cases count only with **Show deprecated**, as in the suites' counts).

**Why:** Elliot imported a 79-case TestLink plan and saw 76 on the first top-level suite, which reads like a master suite. The other three cases were in two other top-level suites: TestLink's export has several, and Tessick has no folder above them, so nothing showed the plan's whole count. Decided with Elliot: show the total.

**Tests:** none new (a count in a header); typecheck and the web tests pass.

**Verified live** (the agent's tab at `127.0.0.1:3000`): the Training project's plans showed 20/725 and 79/725; Execute mode doesn't show it.

## Suite counts: own cases, then the whole suite (2026-11-25)

**What changed:**
- **Spec mode:** each suite row in the tree shows the suite's own cases first (`in plan/cases`), then, dimmer after a dot, the whole suite's with its sub-suites, when they hold cases (`1/1 · 7/33`). `—` means no cases of its own; a suite without sub-suites with cases shows one count, as before. A tooltip says it in words. Without a plan, the rows count cases only (`4 · 33`) instead of `0/33`. The tri-state square still follows the whole suite.
- **The suite details header** says "N cases here, M with sub-suites · x in plan here, y with sub-suites" for a suite with sub-suites holding cases.
- **Execute mode:** the pill was the suite's own cases only, so parent suites showed nothing. It now has the same two parts (`— · 5/9 P`), summed over the full tree so a search doesn't shrink them, and turns green once the whole suite has passed.
- **Code:** `ownPlanCountsBySuite`, `withSubtreeTotals` and `suiteCountText` in `apps/web/src/utils/suiteTree.ts`; `buildSuiteNodes` now takes its counts as one object. The own counts come from the spec tree's cases (no API change).

**Why:** Elliot saw `3/40` on a suite, `2/20` on a sub-suite and `1/6` on several below, and could only tell a case sat in the top suite itself by adding up every child. Decided with Elliot: "own, then total" (over the count following folding, or "+N in sub-suites"), and the same in Execute mode.

**Tests:** `suiteTree.test.ts`: own counts, sums over a tree with an empty middle suite, and the count text (leaf, parent with and without its own cases, no plan, Execute's `P`, nothing anywhere).

**Verified live** (the agent's tab at `127.0.0.1:3000`): Elliot's Training plan showed `— · 76/196`, `1/1 · 7/33` and `1/1 · 12/24`, and the own count matched the case list and the details pane. In a scratch project (deleted afterwards): case counts without a plan; in Execute mode, passes moved the counts up the tree and a finished sub-suite turned green while its parent didn't.

**Seen while testing, not changed:** one pass recorded with the `p` key (saved on the server) disappeared from the queue and tree until the next reload. A queue refresh (the window's focus event) already in flight when the verdict was recorded probably replaced the optimistic update with older data. It wasn't reproduced on purpose.

## A result recorded during a queue refresh stays on screen (2026-11-25)

**What was wrong:** in Execute mode, a result recorded while a queue refresh was on its way could vanish from the queue (and the suite counts) until the next refresh, although the server had saved it. The refresh had been sent before the result was saved, so it answered with the case untested, and the queue was replaced with that answer, overwriting the optimistic update. Coming back to the window sends such a refresh (its focus event), so clicking into the window and pressing `p` at once could do it. Seen while testing the suite counts (the entry above); confirmed by slowing the refresh down in the page.

**The fix:** `apps/web/src/utils/unsettledVerdicts.ts` keeps track of results recorded in this window until a refresh sent after their save answers: `submitVerdict` (`useExecution`) reports each save, and its outcome, and `refreshExecutionWorkspace` (`useExecutionWorkspace`) keeps what the queue shows for cases its answer may not include (saved after it was sent, or still saving), in the same run. Everything else comes from the server as before, so results recorded elsewhere (CI, another tester) still show, and a refused result still goes back.

**Tests:** `unsettledVerdicts.test.ts`: a result saved after the refresh was sent is kept and forgotten after a later refresh; one still saving is kept; a refused one, or one for another run, isn't; a case recorded twice stays kept until its latest save is answered.

**Verified live** (the agent's tab at `127.0.0.1:3000`, a scratch project deleted afterwards): with the plan's cases request delayed 3 seconds in the page, a focus refresh and then `p`: before the fix the case went back to U when the refresh answered, after it the P stayed; a failure recorded by the batch API meanwhile showed after the next refresh.


## Docs caught up with the suite counts and the queue refresh (2026-11-25)

- **User guide:** the plan-total bullet no longer says a top-level suite counts "its own cases", which now means the cases directly in it.
- **RFC 02** (Pane 1): the tree's two-part counts in both modes, and the plan's total above the tree.
- **CLAUDE.md / AGENTS.md:** a queue refresh keeps the results this window recorded that it may not include yet (`utils/unsettledVerdicts.ts`), and anything else that replaces the queue must do the same.

## Version history in Spec mode, and for agents (2026-11-25)

**What changed:**
- **Spec mode:** the version badge in a case's details (`v3 APPROVED ▾`) opens a menu of every version, newest first, with who made it and when, and who approved it (`components/spec/VersionMenu.tsx`).
  - Picking an earlier one shows it read-only under an amber banner ("Viewing v2 … The latest is v3"), with **Back to v3**. Approve, Edit, Deprecate or Restore and the custom fields are hidden meanwhile: the buttons act on the latest version, and custom fields aren't versioned.
  - **Show changes since vN** compares it with the latest (`components/spec/VersionChanges.tsx`): summary and preconditions line by line, steps matched in order by their action and expected result, a removed step where another was added counted as changed. The comparison is a small LCS in `utils/versionHistory.ts` (no new dependency).
  - The list loads each time the menu opens (`useCaseEditor`, with a request sequence), and the view goes back to the latest when another case is selected or the latest version changes.
- **REST:** `GET /cases/:caseId/versions` adds `author_name` and `reviewer_name` to each version (`services/actorNames.ts`; optional on the `Version` schema).
- **MCP:** `get_case` takes `version` and answers that version's content beside the latest; an unknown number is refused, naming the versions there are. A new read tool, `list_case_versions`, lists them without content.

**Why:** Tessick kept every version but showed only the latest. Elliot asked for a history in the case details; he chose the dropdown on the badge, "compare with latest", and MCP and API support. Not this time: starting a draft from an old version, and which plans use each version.

**Tests:** `versionHistory.test.ts` (line and step comparisons: changed, added, removed, moved; the menu's text); `mcp.test.ts` (a case through three versions: the REST list with names, `list_case_versions`, `get_case` with `version`, an unknown version, an unknown argument).

**Verified live** (the agent's tab at `127.0.0.1:3000`; the dev API server was restarted for the new fields, and a scratch project deleted afterwards): the menu, viewing v1, its changes against the draft v3, Back to v3, switching cases, approving v3 and the menu showing it, Escape. MCP over HTTP with an MCP-only token.

## A public demo mode, and the files for demo.tessick.com (2026-11-28)

**What changed:**
- **`TESSICK_DEMO=public`** (`config.ts`, `demo/publicDemo.ts`): demo mode for a demo on the internet. As with `true`, a fresh database gets the Report Demo project and `JWT_SECRET`/`SECRETS_KEY` may be unset. The difference is who visitors sign in as:
  - **The shared account:** `demo` / `tessick-public-demo`, which the sign-in page shows and fills in (`GET /instance` answers it, with `public: true`), with a note that everyone shares the demo and it starts over every night.
  - **Its role, Demo Visitor:** Test Lead without `WEBHOOK_MANAGE` and `REPORT_EMAIL` (both send things off the server), plus `PROJECT_CREATE` so an import can be tried in a project of its own. No administration besides API tokens, and no deleting projects.
  - **Kept for everyone:** `PATCH /auth/me` refuses it (`403 DEMO_ACCOUNT`), so no visitor can change its password and sign the others out. Wrong passwords never lock it; the per-address limit still applies. At every start, the role, password, status and global role are put right, and its overrides and project roles are removed.
  - **The admin:** a random password, printed once in the demo's log block (or `ADMIN_PASSWORD`), not the well-known `tessick-demo-admin`.
- **`deploy/public-demo/`:** the server's files and how it's set up:
  - `compose.yml`: Tessick and PostgreSQL, Tessick on 127.0.0.1 only, evidence up to 2 MB, `TRUST_PROXY`;
  - `Caddyfile`: HTTPS for demo.tessick.com;
  - `reset.sh` with a systemd timer: the latest image, an empty database and no evidence, every night at 04:00 UTC;
  - `README.md`.
- **`.claude/launch.json`:** `api-server-public-demo`, the dev server in public demo mode.

**Why:** the launch plan's first step is a demo people can click (the site's "Try the demo"). Today's demo mode gives everyone the admin password, so on the internet one visitor could change it, add users or set up webhooks. Decided with Elliot: a shared account rather than one per visitor; Test Lead minus what sends things out; evidence uploads, small files only; a nightly reset. `PROJECT_CREATE` was added so the import wizard can be tried without filling the demo project.

**The server:** a Hetzner CPX02 in Helsinki (Ubuntu 26.04), set up by the agent: a 2 GB swap file, Docker and Caddy from their own repositories, automatic security updates with a 04:30 UTC restart, and Hetzner's firewall (22, 80, 443, ping). Tessick isn't on it yet: the server pulls the published image, which has public demo mode only after a push to `main`.

**Tests:** `demo_mode.test.ts`:
- `TESSICK_DEMO=public` is read;
- the public demo's admin password is random;
- a public demo server: the sign-in information; the admin password not being the well-known one; the account seeing the project, making a plan and a project, and being refused webhooks, the Admin Panel's users and deleting a project; `DEMO_ACCOUNT` on a password change; 25 wrong passwords and still signing in; a restart putting right an account disabled, given a new password and made Admin by hand, without loading the project twice.

**Verified live** (the agent's tab at `127.0.0.1:3000`, the dev server in public demo mode): the sign-in note with the filled-in account, signing in to the Report Demo project, the Admin Panel showing only API Tokens, and the log block.

## The public demo's server: SSH by key only (2026-11-30)

**What changed:** on the demo server, `/etc/ssh/sshd_config.d/00-keys-only.conf` turns off SSH password and keyboard-interactive sign-ins; `deploy/public-demo/README.md` says so.

**Why:** the first check after the nightly resets found over 10,000 password attempts in a day and a half. None could succeed (root signs in by key only and has no password), but refusing passwords outright stops the checks and covers any account added later. Elliot agreed.

**Verified:** `sshd -t` passed before the reload; afterwards a key sign-in worked, and a password-only attempt got `Permission denied (publickey)`. The same check found both nightly resets ran cleanly, and an unexplained stop at 06:38 UTC on 2026-11-30 (no OOM, kernel error or shutdown in the log; likely on Hetzner's side), after which the demo came back by itself.

## The public demo says so inside the app too (2026-11-30)

**What changed:** in a public demo (`TESSICK_DEMO=public`), a slim amber note under the header says it's a public demo, shared by everyone signed in and started over every night, and not to enter anything private (`components/layout/PublicDemoBanner.tsx`, reading `public` from `GET /instance` as the sign-in page does). Nothing shows on any other server, including a local demo.

**Why:** only the sign-in page said so, and the launch plan (LAUNCH-1) asked for a banner. Elliot agreed.

**Tests:** `app.smoke.test.tsx`: a public demo's note on the sign-in page and its banner once signed in; no banner for a local demo.

**Verified live** (the agent's tab at `127.0.0.1:3000`, the dev server in public demo mode): signed in as `demo`, the banner shows under the header.

## The architecture blueprint caught up (2026-11-30)

`docs/MASTER_ARCHITECTURE_BLUEPRINT.md` still said attachments and storage weren't built, from before evidence existed. Now: evidence (and where its files are kept) in the diagram, §5 and the requirements matrix; the TestLink-compatible API and database migration in the diagram and §5; TestLink test plan imports; Teams cards for webhooks; every version readable; 20 permission keys, not 19; and "not built" is now the retention purge and malware scanning of evidence. Found while listing what Tessick doesn't do yet; Elliot asked for the fix.

## Single sign-on with OpenID Connect (2026-11-30)

**What changed:**
- **Signing in through an identity provider** (Entra ID, Okta, Google, Keycloak, Authentik, …):
  - **The sign-in page** shows **Sign in with {label}**, a link to `GET /api/v1/auth/oidc/start`. That route discovers the provider and redirects there with PKCE, `state` and `nonce`, kept in a signed, 10-minute `tessick_oidc` cookie (SameSite=Lax, path `/api/v1/auth/oidc`).
  - **`/callback`** checks the code and ID token with `openid-client`, then finds the person by `(issuer, sub)` in the new `user_identities` table (migration 019). Else it links the account with their email, only if the provider says `email_verified` or the admin trusts its addresses. Else it makes an account with the default role.
  - **Sign-in:** the same server-side session cookie as a password sign-in.
  - **Refusals** (a disabled account, a domain that isn't allowed, no account with creating off, an unverified email matching another account, a failed check, the provider saying no) go back to `/?sso_error=CODE`, which the sign-in page explains.
- **Admin Panel → 🔐 SSO** (SYSTEM_ADMIN), like Email:
  - **The provider:** Tessick's address with the redirect URI to copy, issuer, button label, client ID, and secret (encrypted with `SECRETS_KEY`). **Check provider** reads the discovery document.
  - **Who can sign in:** create accounts and their role (never an admin role), allowed email domains, trusting the provider's emails, and password sign-in for everyone or admins only.
  - **Routes:** `GET`/`PUT /admin/sso-settings`, `POST /admin/sso-settings/test`.
- **Password sign-in for admins only:** `POST /auth/login` answers `403 PASSWORD_SIGN_IN_OFF` (with `sso_label`) after a correct password for anyone without `SYSTEM_ADMIN`.
- **Accounts made by SSO** have no password (`!sso`). `GET /auth/me` adds `has_password`, and My Account says so. The User Roster shows **🔐 SSO** on users who have signed in this way (`sso_linked`).
- **`GET /instance`** adds `sso: { label } | null`.
- **Audit rows:** `SSO_ACCOUNT_LINKED`, `SSO_SETTINGS_CHANGED`, and `USER_CREATED` with `via: "sso"`, all in the Security Audit Log.
- **Dependency:** `openid-client` 6.9.1 (MIT, with `oauth4webapi` and `jose`, both MIT).

**Why:** companies expect test tools to sign in through their identity provider, and TestLink teams will ask. Decided with Elliot: OpenID Connect first (no LDAP or SAML yet); make accounts on first sign-in with a chosen role, optionally by domain; roles stay in Tessick (no group mapping); set up in the Admin Panel.

**Defaults chosen in the plan:**
- Passwords keep working unless limited to admins, and admins always may.
- One provider.
- Sign-out ends only Tessick's session.
- The default role can't be an admin role.
- **A change from the plan:** no `SSO_SIGN_IN` audit row for each sign-in. Password sign-ins write none either, and it would flood the Security Audit Log; `user_identities.last_sign_in_at` records the latest.

**Tests:** `sso.test.ts`, against `tests/fakeOidcProvider.ts` (a provider on 127.0.0.1 signing RS256 ID tokens with Node's crypto):
- **Issuer addresses:** https only; plain http only for loopback.
- **Turned off:** no button, and start refuses.
- **The full flow:** a new account with the default role and a unique username, and the same account next time; SSO accounts have no password; audit rows; `sso_linked`.
- **Linking an existing account:** refused without a verified email, allowed with it or with a trusted provider.
- **Refusals:** a domain that isn't allowed, no email, a disabled account, creating off.
- **A broken flow:** no flow cookie, a forged one, a wrong nonce, another issuer, a provider error; none of them made an account.
- **Password sign-in for admins only:** a wrong password is still 401, a right one gets 403, and admin gets in.
- **Settings:** SYSTEM_ADMIN only; the secret encrypted and never returned; the essentials needed to turn SSO on; no admin default role; an http issuer refused.
- **Check provider:** both outcomes.

The OpenAPI test now accepts a 302 as the success answer for the two SSO redirect routes. `app.smoke.test.tsx`: the button, and an `sso_error` message taken off the address.

**Verified live** (the agent's tab at `127.0.0.1:3000`, the fake provider on 127.0.0.1:3009):
- set up SSO in the new tab, with Check provider and Save;
- signed out; the button showed;
- signed in through the provider as a new Viewer `jane`, and My Account said she has no password;
- a disallowed domain came back with its message;
- `pat`'s correct password was refused with the hint, while admin signed in;
- the roster showed 🔐 SSO on `jane`.

The live check caught one bug: `?sso_error` was read and cleared inside a state initializer, which React's StrictMode runs twice, so no message showed. It's now cleared in an effect.


## Issue tracker links: Jira, GitHub, GitLab, Azure DevOps (2026-11-30)

**What:** testers can link the bugs they file to a failed case, and file them from Execute mode.
- **A project's tracker** (`issue_trackers`, migration 020; `routes/issueLinks.ts`): Jira, GitHub Issues, GitLab Issues, Azure DevOps, or a custom one by its link addresses (`{id}`, and optionally `{title}`/`{body}` for its new-issue page). Set in a new Admin Panel tab, **🐞 Issue Tracker**, with a project picker, a live preview of how a key becomes a link, and **Try the new-issue page**. Setting it needs `PROJECT_CREATE` (as editing a project), which now also opens the Admin Panel; changes write `ISSUE_TRACKER_CHANGED` to the Security Audit Log. Routes: `GET`/`PUT`/`DELETE /projects/{projectId}/issue-tracker`.
- **Issue links** (`issue_links`): an issue belongs to a case's execution in a run, like evidence, and names the result it was linked with.
  - A key in the tracker's form (`SHOP-12`, or `12` with a project key; `#12` or `acme/api#5`; `12` for Azure DevOps), or a link: the tracker's own links become its key, any other http(s) link is kept as itself, other schemes are refused (`400 INVALID_ISSUE`).
  - Needs `EXECUTE_RUN` and a result for the case (`409 NO_RESULT_TO_ATTACH`); a retired case is refused; a closed run still takes links. The same issue again is answered, not added; at most 20 per execution (`ISSUE_LINK_LIMIT`).
  - Removing is for whoever linked it, or `EXECUTE_OVERWRITE`.
  - Routes: `GET`/`POST /runs/{runId}/cases/{caseId}/issues` (with `earlier`, the case's issues in its other runs, and `can_add`), `DELETE /issue-links/{issueLinkId}`.
- **Execute mode's Issues section** (`hooks/useIssueLinks.ts`, `components/execute/IssuesPanel.tsx`), between Notes and Evidence: chips that open each issue, a "Link an issue" box, **Linked before** with **+ Link here too**, and **🐞 File a bug in {tracker}**. File a bug opens the tracker's new-issue page in a new tab, filled in with the case, its steps, the run, the verdict and the notes being typed, plus a link back to the case in Reports. It's built in the browser (`packages/core/src/issues`, shared with the server) and cut to stay under 7,000 characters. The whole report is copied to the clipboard too.
- **Where issues show:** `issues` on each result (results API), run_summary failures and case_history rows (and their CSVs, as an `issues` column), chips in the Reports run summary and case history, and MCP: the report tools, plus a new write tool `link_issue`.
- **TestLink database migration:** each project's tracker is brought from its config's addresses only (`uriview`, `uribase`, `projectkey`; never its credentials), and the executions' bug ids become issue links (`created_via: MIGRATION`). The migration's old warning about attachments ("Tessick has no file storage") now says to add them again as evidence.

**Why:** TestLink teams expect bug ids on executions, and it's the main thing Kiwi TCMS has that Tessick lacked. Decided with Elliot: **links now, the trackers' APIs later** (no credentials stored; creating issues and showing their status can be added per tracker without changing the data); trackers known by name: Jira, GitHub, GitLab and Azure DevOps, plus a custom template; issues belong to a case's execution in a run, like evidence.

**Defaults chosen in the plan:**
- The tracker is set with `PROJECT_CREATE`, in the Admin Panel like webhooks.
- Links are allowed after a run closes: a link is a pointer and changes no verdict.
- File a bug always copies the report as well: prefilling is documented for GitHub, GitLab and Jira Data Center, not for Jira Cloud or Azure DevOps.
- Links aren't audited (the tracker settings are); each row records who, how and when.
- Not in this change: the trackers' APIs, issue keys from CI, a webhook event, issue keys in report emails, a TestLink-compatible `bugid`, a queue marker.

**Tests:**
- `packages/core/tests/issues.test.ts`: settings checks, each tracker's keys and links, refusing other schemes, the reports in Markdown and plain text, each new-issue address, and the length cap.
- `apps/server/tests/issue_links.test.ts`: tracker permissions, validation and audit; linking by key and link, duplicates, no result, retired cases, closed runs, the limit; who may unlink; "earlier"; issues in results, run_summary (and its CSV) and case_history; cascades when a run or project goes; no tracker; MCP `link_issue`.
- `testlink_migration.test.ts`: the tracker and bug ids brought, the config's password never stored, a second run adding nothing; `trackerFromTestLink` for GitHub, GitLab, custom, Jira without `uriview`, and unusable configs.
- `app.smoke.test.tsx`: File a bug's GitHub address and clipboard text, linking, Link here too, and removing.
- `openapi.test.ts` (144 routes), `mcp.test.ts` (the tool list) and `reports.test.ts` (the CSV header) updated.

**Verified live** (the agent's tab at `127.0.0.1:3000`, the Report Demo loaded):
- set a GitHub tracker in the new tab (its `/issues` address tidied, the preview right), and tried a custom one (the missing-`{id}` message, then the preview);
- in Execute mode, typed notes on DEMO-2 and clicked File a bug: the opened address (captured in the page) was GitHub's new-issue page with the title and a body holding the notes, the step and a link back, and the same text was copied;
- linked `#12` and a plain bug link, and saw both chips; in Run 1.0.7 "Linked before" listed them, **+ Link here too** linked `#12`, and × removed it;
- the Reports run summary showed both chips on DEMO-2's failure, and its case history showed them on the right result.

The live check led to one change: the tracker form's preview said "url is required" before anything was typed; it now asks to fill in the fields, and names fields by their labels.

## The GitHub repo's front page (2026-12-01)

**What:**
- **On GitHub:** the repository's website link is now https://tessick.com, and it has topics (`test-management`, `test-case-management`, `testlink`, `testlink-alternative`, `testrail-alternative`, `self-hosted`, `qa`, `quality-assurance`, `test-automation`, `junit`, `mcp`, `typescript`, `postgresql`), set with `gh repo edit`.
- **The README:**
  - links the online demo at demo.tessick.com next to the website, and offers it first under "Try it in a minute", before Docker;
  - says near the top that bug reports, questions and ideas are welcome as issues (the note that pull requests aren't accepted stays at the end);
  - lists issue links and single sign-on among the features.

**Why:** step LAUNCH-4 of the launch plan, approved by Elliot. Topics are how GitHub's search and topic pages find a project. Most visitors won't run Docker to look, so the demo comes first. Early users should feel free to write, even though code contributions aren't accepted.

**Checked:** `gh repo view` shows the website link and the 13 topics; demo.tessick.com answered its health check; the description and the custom social preview were already set.
