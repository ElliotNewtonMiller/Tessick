# RFC 04: Role-Based Access Control (RBAC), Token Architecture & Audit Logging Specification

- **Document Status:** Design document, updated 2026-10-11 to match what's built
- **Author:** Security & RBAC Analyst
- **Date:** September 8, 2026
- **Target Version:** Tessick v1.0
- **Upstream Alignment:** [00_requirements_alignment.md](00_requirements_alignment.md), [.antigravity/agents/security_rbac.md](../.antigravity/agents/security_rbac.md)

---

## 1. Executive Summary & Security Architecture

### 1.1 Context & Objectives
Legacy TestLink implementations relied on coarse, monolithic and brittle permission models. Permissions were hard to audit, didn't separate human users from automated runners, and allowed silent test case tampering and execution spoofing.

Tessick's security model enforces:
1. **String-constant permission keys** instead of bitmasks, from one registry (`packages/core/src/rbac/registry.ts`).
2. **Global roles with per-project roles and per-user overrides**, resolved deterministically for the project each request touches.
3. **Machine API tokens:** high-entropy, project-bound tokens (`tk_ci_...`) shown once and stored only as a SHA-256 digest. A token can never do more than the person who issued it can do now.
4. **An append-only audit log:** the `audit_logs` table is protected by database triggers that reject UPDATE and DELETE, and nothing deletes rows automatically (locked requirement from [00_requirements_alignment.md](00_requirements_alignment.md)).
5. **Defense in depth** against execution spoofing, spec tampering, credential leakage, privilege escalation and data exfiltration.

---

## 2. Permission Key Registry

Permissions are string constants named `<DOMAIN>_<ACTION>`, e.g. `SPEC_APPROVE`, `EXECUTE_RUN`, `API_TOKEN_MANAGE`. The registry holds 20 keys. Any key can be granted globally (through the global role or a global override) or for one project (through a project role or a project override).

### 2.1 Permission Keys

| Permission Key | Group | What it allows | Risk |
| :--- | :--- | :--- | :--- |
| `SYSTEM_ADMIN` | Administration | Everything, in every project. Passes every permission check. Never grantable to an API token. | **CRITICAL** |
| `USER_MANAGE` | Administration | Create users, assign roles and overrides, reset passwords, edit role templates, view the security audit log. | **HIGH** |
| `API_TOKEN_MANAGE` | Administration | Create and revoke machine API tokens for a project. | **HIGH** |
| `CUSTOM_FIELD_MANAGE` | Administration | Create, edit and delete global custom field definitions. | **MEDIUM** |
| `PROJECT_CREATE` | Projects | Create projects, and edit a project's name, prefix, description and issue tracker. | **HIGH** |
| `PROJECT_DELETE` | Projects | Delete a project and everything in it (after a confirmation). | **CRITICAL** |
| `SPEC_VIEW` | Specifications | View test suites, test cases, steps and custom field values, and read reports. | **LOW** |
| `SPEC_CREATE` | Specifications | Create test suites and test cases. | **MEDIUM** |
| `SPEC_EDIT` | Specifications | Edit draft versions and steps, rename and move suites and cases. | **MEDIUM** |
| `SPEC_APPROVE` | Specifications | Approve a draft version; deprecate and restore cases. | **HIGH** |
| `SPEC_DELETE` | Specifications | Delete test suites and test cases (after a confirmation). | **HIGH** |
| `SPEC_AUTO_APPROVE` | Specifications | New cases this user creates start approved instead of as a draft. | **MEDIUM** |
| `PLAN_MANAGE` | Planning | Create, edit and delete test plans; manage which cases are in one; edit custom field values. | **HIGH** |
| `RUN_MANAGE` | Planning | Create, edit, close, reopen and delete test runs (including CI creating a run by name with `run_name`). | **MEDIUM** |
| `EXECUTE_RUN` | Execution | Record results (verdicts and notes) for test cases, and add evidence to them (screenshots, videos, logs, traces; while the run is open, or within 24 hours of its closing for one's own results). | **MEDIUM** |
| `EXECUTE_OVERWRITE` | Execution | Record a new result for a case that already has one in the run. Results are never edited; the new result becomes the latest. | **HIGH** |
| `IMPORT_DATA` | Data | Import suites and cases (TestLink XML, JUnit XML, TestRail CSV, CSV, JSON), including creating custom fields for that project while mapping. | **HIGH** |
| `EXPORT_DATA` | Data | Export suites, cases and run results (JSON, CSV). | **HIGH** |
| `REPORT_EMAIL` | Data | Email reports to any address and manage scheduled report emails. | **HIGH** |
| `WEBHOOK_MANAGE` | Data | Set up webhooks that send the project's events to any address. Never grantable to an API token. | **HIGH** |

---

## 3. Built-in Role Templates & Scoping Hierarchy

Tessick ships with six built-in role templates. Admins can edit or delete them (once no one holds them) and create their own.

### 3.1 Role Profiles

1. **`Admin`:** holds `SYSTEM_ADMIN`, so it can do everything everywhere.
2. **`Test Lead`:** specification authoring and approval, plans, runs, overwriting results, import and export, API tokens and report emails.
3. **`Tester`:** views and drafts specifications, records results and exports. Can't approve, delete or manage plans and runs.
4. **`Automation Service`:** for CI accounts. Views specifications, manages runs and records results.
5. **`Viewer`:** views specifications and reports, and exports.
6. **`No Access`:** grants nothing. Used as a global role to limit someone to the projects where they're given a project role (see §3.3).

New users default to `Tester`.

### 3.2 Role vs. Permission Key Matrix

✓ = granted by default.

| Permission Key | Admin | Test Lead | Tester | Automation Service | Viewer | No Access |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `SYSTEM_ADMIN` | ✓ | | | | | |
| `USER_MANAGE` | ✓ | | | | | |
| `API_TOKEN_MANAGE` | ✓ | ✓ | | | | |
| `CUSTOM_FIELD_MANAGE` | ✓ | | | | | |
| `PROJECT_CREATE` | ✓ | | | | | |
| `PROJECT_DELETE` | ✓ | | | | | |
| `SPEC_VIEW` | ✓ | ✓ | ✓ | ✓ | ✓ | |
| `SPEC_CREATE` | ✓ | ✓ | ✓ | | | |
| `SPEC_EDIT` | ✓ | ✓ | ✓ | | | |
| `SPEC_APPROVE` | ✓ | ✓ | | | | |
| `SPEC_DELETE` | ✓ | ✓ | | | | |
| `SPEC_AUTO_APPROVE` | ✓ | ✓ | | | | |
| `PLAN_MANAGE` | ✓ | ✓ | | | | |
| `RUN_MANAGE` | ✓ | ✓ | | ✓ | | |
| `EXECUTE_RUN` | ✓ | ✓ | ✓ | ✓ | | |
| `EXECUTE_OVERWRITE` | ✓ | ✓ | | | | |
| `IMPORT_DATA` | ✓ | ✓ | | | | |
| `EXPORT_DATA` | ✓ | ✓ | ✓ | | ✓ | |
| `REPORT_EMAIL` | ✓ | ✓ | | | | |
| `WEBHOOK_MANAGE` | ✓ | ✓ | | | | |

Because `SYSTEM_ADMIN` passes every check, an Admin effectively holds every key; the Admin role's bundle also lists them all explicitly.

---

### 3.3 Access Evaluation

Every request is evaluated for the project it touches. `authenticateRequest` (`apps/server/src/middleware/auth.ts`) works the project out from the route: `:projectId` or `project_id` if given, otherwise from the plan, run, case or suite ids the route names. Ids from different projects get `400 PROJECTS_DIFFER`.

```mermaid
flowchart TD
    A[Request] --> B{Signed in, or a valid API token?}
    B -- No --> X[401 Unauthorized]
    B -- Token --> T[Token's capabilities ∩ issuer's current permissions in the token's project]
    B -- User --> P{Does the request touch a project?}
    P -- No --> G[Global role + global overrides]
    P -- Yes --> R{Project role for this user?}
    R -- Yes --> PR[Project role]
    R -- No --> GR[Global role]
    PR --> O[Apply global overrides, then project overrides]
    GR --> O
    G --> C
    O --> C{Holds SYSTEM_ADMIN or the required key?}
    T --> C
    C -- Yes --> OK[Allow]
    C -- No --> D[403 Forbidden]
```

#### Evaluation Rules
1. **Base permissions:** the user's project role in that project if they have one; it **replaces** the global role there. Otherwise the global role. A user holding `SYSTEM_ADMIN` gets the whole registry.
2. **Overrides:** per-user grants or denials, global ones first and then the project's, so a project override wins a conflict. Overrides have the final say, and can even remove a key from an admin.
3. **Check:** the route's required key, or `SYSTEM_ADMIN`. Routes use `requirePermission(key)` or `requireAnyPermission(keys)`. Reads that executing tests needs accept `SPEC_VIEW` or `EXECUTE_RUN`.
4. **Default deny:** otherwise `403 Forbidden`.

#### Limiting a user to some projects
A global role applies in every project, including ones created later. To limit someone to certain projects, give them the `No Access` global role and a project role in each project they should see (Admin Panel → Privilege & Access Matrix). They see no other project: `GET /api/v1/projects` lists only projects where the caller holds `SPEC_VIEW` or `EXECUTE_RUN`. With each project it returns the caller's permissions there, which the web app uses for the selected project.

#### Changing who can do what
Every role, override, status and password change in the Admin Panel goes through `apps/server/src/services/adminGuard.ts`, in one transaction that rolls back on any violation:
- **Ceiling:** nobody can give anyone (themselves included) a permission they don't hold at that scope (`403 PERMISSION_CEILING`).
- **Rank:** nobody can change a user, or edit or delete a role, that has permissions they don't (`403 TARGET_OUTRANKS_ACTOR` / `ROLE_OUTRANKS_ACTOR`).
- **Last admin:** no change may leave zero active users holding `SYSTEM_ADMIN` (`409 LAST_ADMIN`).

---

## 4. Authentication Architecture & Token Lifecycle

Tessick has two kinds of credentials: **sign-ins** for people, and **machine API tokens** for CI pipelines and agents. A third, **TestLink API keys**, works only on the TestLink-compatible API (§4.4).

### 4.1 Interactive User Sessions
- **Passwords** are checked against a password policy (`packages/core/src/security/passwordPolicy.ts`) and stored as a PBKDF2-SHA512 hash at 210,000 iterations (OWASP's recommendation) with a 16-byte random salt, as `pbkdf2_sha512$<iterations>$<salt>$<key>` (`UserRepository`). Hashes from before 2026-10-22 (100,000 iterations, `<salt>:<key>`) still work and are re-hashed at the current setting when their user next signs in. Hashing runs on Node's thread pool, so sign-ins don't stall other requests. A sign-in naming an unknown account still checks a password, so response times don't reveal which usernames exist.
- **Sign-in tokens:** HMAC-SHA256 JWTs carrying `sub` (user id), `username`, `sid` (session id) and `exp`, valid for 7 days, signed with `JWT_SECRET`. The web app keeps its token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` over HTTPS) and sends `X-Tessick-Client: web` on every change, as a CSRF guard. Scripts send the token as `Authorization: Bearer`.
- **Server-side sessions:** every token names a session row (`sessions` table), checked on every request. A session ends when any of these happens:
  - 8 hours pass without a request (each request extends it);
  - 7 days pass since sign-in;
  - the user signs out;
  - the user's password changes (their other sessions);
  - an admin resets the password;
  - the user is disabled.

  There are no separate refresh tokens; the session itself is what's renewed (`apps/server/src/sessionLifetime.ts`).
- **First admin:** on a real database, the first admin's password comes from `ADMIN_PASSWORD`, or is generated, printed once, and must be changed at first sign-in. Until a flagged user changes their password, every route except `/auth/me` and `/auth/credentials` answers `403 PASSWORD_CHANGE_REQUIRED`.
- **Single sign-on** (OpenID Connect, `services/sso.ts`, set up in the Admin Panel by a system admin; decided with Elliot 2026-11-30):
  - **The flow:** the authorization code flow with PKCE (S256), `state` and `nonce`, through `openid-client`. They travel between start and callback in a 10-minute `tessick_oidc` cookie, signed with `JWT_SECRET`, `HttpOnly`, `SameSite=Lax` (it has to come back with the provider's redirect) and limited to `/api/v1/auth/oidc`.
  - **The ID token** is checked for signature, issuer, audience, nonce and expiry. The issuer must be https; plain http is allowed only for loopback addresses (local development and tests).
  - **Who it is:** found by `(issuer, sub)` in `user_identities`. Else linked to the account with the same email, only when the provider says `email_verified` or the admin chose to trust its addresses, so someone who can set any email at the provider can't take over an account. Else a new account, if allowed, with the admin's default role, which can't hold `SYSTEM_ADMIN`.
  - **Refusals:** allowed email domains apply on every sign-in, and a disabled user is refused.
  - **The result** is the same server-side session as a password sign-in. An account made by SSO has no usable password (`!sso`).
  - **Passwords:** an admin can keep password sign-in for `SYSTEM_ADMIN` holders only (`403 PASSWORD_SIGN_IN_OFF`, answered only after a correct password, so it reveals nothing).
  - **The client secret** is encrypted with `SECRETS_KEY`, as the SMTP password is.
- **Password changes** need the current password. An admin with `USER_MANAGE` can reset another user's password to a temporary one that must be changed at next sign-in.

---

### 4.2 Machine API Token Lifecycle

API tokens let CI runners and agents use the API without a person's credentials.

```
Token format: tk_ci_<64 hex characters>   (32 random bytes)
Example:      tk_ci_64a0e7aa89701aae3a92c2bab4804c9837de313c04c132fb3b8ae5aeac5026bf
```

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Test Lead / Admin
    participant System as Tessick API
    participant DB as Database (api_tokens)
    actor Runner as CI Runner

    Admin->>System: POST /api/v1/projects/{projectId}/api-tokens (name, capabilities, optional expiry)
    System->>System: Check capabilities ⊆ issuer's permissions in the project, never SYSTEM_ADMIN
    System->>System: Generate tk_ci_..., compute SHA-256 digest
    System->>DB: Store digest, 8-character prefix, capabilities, project, issuer
    System-->>Admin: Return the plaintext token ONCE
    Note over Admin: Admin stores it as a CI secret

    Runner->>System: POST /api/v1/runs/{runId}/results/batch (Bearer tk_ci_...)
    System->>DB: Look the token up by digest
    System->>System: Check revoked, expired, issuer still active and allowed, project matches, rate limit
    System->>DB: Update last_used_at
    System-->>Runner: Per-item results
```

#### Token Security Specifications
1. **Shown once:** the plaintext token is in the creation response only. It's never stored and can't be retrieved again; the UI shows it once with a copy button.
2. **Stored as a digest:** `api_tokens.token_hash` is an unsalted SHA-256 digest, looked up by value. A 32-byte random token has enough entropy that a slow, salted hash isn't needed (the same approach GitHub and Stripe use).
3. **Bound to one project:** anything in another project is not found to a token, `404` as if it didn't exist (it was `403 TOKEN_PROJECT_MISMATCH` until 2026-10-25, which confirmed the other project's item existed), checked centrally for every route and every MCP tool call. A route that isn't part of any project (the `/api/v1/admin/...` routes, creating a project, changing your own account) refuses tokens outright with `403 TOKEN_NOT_ALLOWED`: deny by default, except `GET /auth/me`, `GET /projects` (only the token's project) and `/mcp` (which checks each call). See `tokenMayUseRoute` in `middleware/auth.ts`.
4. **Capped by its issuer:** a token's capabilities can't exceed the issuer's permissions at creation. On every use they're intersected with the issuer's **current** permissions in the project. If the issuer is disabled or loses `API_TOKEN_MANAGE` there, the token stops working (`401 TOKEN_ISSUER_INACTIVE`), and disabling the issuer revokes their tokens for good.
5. **System-wide permissions are never grantable** to a token, even by an admin (`TOKEN_EXCLUDED_PERMISSIONS` in `packages/core/src/rbac/registry.ts`): `SYSTEM_ADMIN` (it would be a cross-project superuser), `USER_MANAGE`, `CUSTOM_FIELD_MANAGE`, `PROJECT_CREATE` (their routes reach the whole system), `API_TOKEN_MANAGE` (a token can't issue tokens), `WEBHOOK_MANAGE` (a webhook sends project data anywhere, so only people set them up) and `PROJECT_DELETE` (since 2026-10-23: one call deletes the project and everything in it for good, and there's no trash). Asking for one is `400 CAPABILITY_NOT_GRANTABLE`; the API Tokens tab doesn't offer them, and a token made before the exclusion that holds one loses it on every use.
6. **Expiry is optional:** no expiry by default, since a token can't outlive its issuer's access.
7. **Works with the REST API, MCP, or both** (`api_tokens.interfaces`: `BOTH` by default, `MCP`, `REST`; `API_TOKEN_INTERFACES`). Checked centrally in `authenticateApiToken`. An `MCP` token works on `/mcp` and on the requests MCP's write tools make on its behalf (`internalVia(request) === 'mcp'`), and nowhere else; a `REST` token is refused on `/mcp`. Either refusal is `403 TOKEN_INTERFACE_NOT_ALLOWED`.
8. **Self-describing:** `GET /auth/me` with a token returns its name, project, capabilities, interfaces and expiry. `GET /projects` (and MCP's `list_projects`) adds `api_token` with a note that only the token's project is listed.
7. **Revocation:** anyone with `API_TOKEN_MANAGE` on the project can revoke a token at once (`DELETE /api/v1/api-tokens/{tokenId}`). Revoked tokens are kept, greyed out, with their last-used time, for investigation.
8. **Rate limit:** 1,200 requests per minute per token (and, separately, per signed-in user).

---

### 4.3 Token Validation Pipeline

```mermaid
flowchart TD
    A[Request with Authorization: Bearer ...] --> B{Starts with tk_ci_?}
    B -- No --> J[Validate as a sign-in JWT and session]
    B -- Yes --> C[SHA-256 the token, look it up]
    C --> D{Found, not revoked, not expired?}
    D -- No --> X[401 Unauthorized]
    D -- Yes --> E{Issuer active and still holds API_TOKEN_MANAGE in the project?}
    E -- No --> X
    E -- Yes --> F{Request's project is the token's project?}
    F -- No --> Y[404 Not found]
    F -- Yes --> G{Within 1,200 requests/minute?}
    G -- No --> Z[429 RATE_LIMITED]
    G -- Yes --> H[Permissions = capabilities ∩ issuer's current permissions]
    H --> I[Route's permission check]
```

---

### 4.4 TestLink API Keys

A third credential, only for the TestLink-compatible API (`/lib/api/rest/{v1,v2,custom}`, [testlink_compat_api.md](testlink_compat_api.md)), so Dave's TestLink clients keep working:
1. **One per user,** made in My Account (`POST /api/v1/auth/me/testlink-key`) and shown once. A new one replaces the old. 32 hex characters, like TestLink's; stored only as a SHA-256 digest (`user_api_keys`), with its first 6 characters and last use for display.
2. **Sent** as the `APIKEY` header (v2, custom) or the HTTP Basic user name (any version; v1 takes only that).
3. **Acts as its user,** with the user's permissions in each project, as a sign-in would. Unlike an API token it isn't bound to a project, as TestLink's key isn't.
4. **Only on the TestLink paths.** `/api` and `/mcp` don't accept it, so the project-bound tokens and MCP's limits are unaffected. Writes reach Tessick's routes as inner requests naming the user (`x-tessick-internal-user`), honoured only with the per-process secret and `via: 'testlink'`.
5. **Ends** when the user removes it, an admin removes it (`DELETE /api/v1/admin/users/{userId}/testlink-key`), or the user is disabled. A disabled user's key is refused even before then.
6. **Rate limit:** the user's own, 1,200 requests a minute.
7. **Failures** answer TestLink's `400 {"status":"ko","message":"authentication error"}`, for a missing, wrong or removed key alike.
8. **Audited:** `TESTLINK_KEY_CREATED` and `TESTLINK_KEY_REVOKED` (with `by_admin` when an admin removed it), shown in the Security Audit Log. API tokens can't make or remove keys.
9. **The SWAG file** (`/swagfile`), which TestLink serves to anyone and which holds every project's API key, needs a key to read and `PLAN_MANAGE` to replace.
10. **The migration** brings users' TestLink keys (`users.script_key`, stored as a digest like any key), but not their passwords (TestLink's are unsalted MD5): a migrated user signs in once an admin sets a password. Their key works from the start, and the password-change requirement doesn't hold key requests (the key isn't the password).

---

## 5. In-Database Append-Only Audit Subsystem

### 5.1 Retention & Immutability Rules
As locked in [00_requirements_alignment.md](00_requirements_alignment.md) Section 1:
- Audit records in `audit_logs` are stored in the primary database with **no automatic deletion**.
- Audit records are **append-only**: database triggers reject every UPDATE and DELETE. Purging requires direct database maintenance by a database administrator.

### 5.2 Schema (`audit_logs`)

```sql
CREATE TABLE audit_logs (
    id            VARCHAR(36) PRIMARY KEY,
    actor_id      VARCHAR(36) NOT NULL,       -- user id, API token id, or 'SYSTEM'
    actor_type    VARCHAR(32) NOT NULL,       -- 'USER', 'SERVICE_ACCOUNT' or 'SYSTEM'
    action        VARCHAR(64) NOT NULL,       -- e.g. 'CASE_VERSION_APPROVED'
    resource_type VARCHAR(64) NOT NULL,
    resource_id   VARCHAR(36) NOT NULL,
    project_id    VARCHAR(36),
    diff          TEXT NOT NULL DEFAULT '{}', -- JSON: what changed
    ip_address    VARCHAR(45),                -- the client's real address (follows TRUST_PROXY)
    user_agent    TEXT,                       -- the client's User-Agent (up to 500 characters)
    created_at    VARCHAR(30) NOT NULL        -- ISO timestamp
);
CREATE INDEX idx_audit_logs_actor ON audit_logs(actor_id, created_at);
CREATE INDEX idx_audit_logs_resource ON audit_logs(resource_type, resource_id);

CREATE OR REPLACE FUNCTION suppress_audit_log_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'MUTATION_DENIED: audit_logs table is append-only.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_prevent_audit_update BEFORE UPDATE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION suppress_audit_log_mutation();
CREATE TRIGGER trg_prevent_audit_delete BEFORE DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION suppress_audit_log_mutation();
```

Rows record where an action came from (`requestOrigin` in `apps/server/src/audit.ts`). Actions with no request behind them, such as scheduled emails, have no address.

### 5.3 Audit Events

Actions written today, by area. The Admin Panel's Security Audit Log shows those listed in `securityActions` (`apps/server/src/routes/admin.ts`); every row stays in the table regardless.

| Area | Actions |
| :--- | :--- |
| Users and access | `USER_CREATED` (`via: "sso"` when single sign-on made the account), `SSO_ACCOUNT_LINKED`, `SSO_SETTINGS_CHANGED`, `USER_DISABLED`, `USER_ACTIVATED`, `ROLE_ASSIGNED`, `PROJECT_ACCESS_GRANTED`, `PERMISSION_OVERRIDES_UPDATED`, `ROLE_CREATED`, `ROLE_UPDATED`, `ROLE_DELETED` |
| Sign-in security | `CREDENTIALS_CHANGED`, `PASSWORD_RESET`, `ACCOUNT_LOCKED`, `ACCOUNT_UNLOCKED` |
| API tokens | `API_TOKEN_GENERATED`, `API_TOKEN_REVOKED` |
| TestLink API keys | `TESTLINK_KEY_CREATED`, `TESTLINK_KEY_REVOKED`; `TESTLINK_SWAG_SAVED` (the SWAG file replaced); `TESTLINK_MIGRATED` (a project moved from TestLink's database) |
| Projects | `PROJECT_CREATED`, `PROJECT_UPDATED`, `PROJECT_DELETED`, `ISSUE_TRACKER_CHANGED` (the project's bug tracker set, changed or removed; shown in the Security Audit Log) |
| Specifications | `SUITE_CREATED`, `SUITE_UPDATED`, `SUITE_DELETED`, `CASE_CREATED`, `CASE_UPDATED`, `CASE_DELETED`, `CASE_DRAFT_CREATED`, `CASE_VERSION_UPDATED`, `CASE_VERSION_APPROVED`, `CASE_VERSION_DEPRECATED`, `CASE_VERSION_RESTORED`, `SPEC_ITEMS_MOVED` |
| Plan membership | `PLAN_CASE_ADDED`, `PLAN_CASE_REMOVED`, `PLAN_CASE_RETIRED`, `PLAN_CASE_CASCADE_ADD`, `PLAN_CASE_CASCADE_REMOVE` |
| Evidence | `EVIDENCE_ADDED` (every file, with its SHA-256; shown in the Security Audit Log grouped by uploader, run and hour, each one listed by `?action=EVIDENCE_ADDED`), `EVIDENCE_DELETED` (shown one by one) |
| Results | `RESULT_RECORDED`, `RESULTS_BATCH_RECORDED`, `RUN_AUTO_CLOSED` (rows written before 2026-10-12 say `EXECUTION_RECORDED`, `BATCH_EXECUTION_RECORDED`, `BUILD_AUTO_CLOSED`; audit rows can't be changed) |
| Custom fields | `CUSTOM_FIELD_DEFINITION_CREATED`, `CUSTOM_FIELD_DEFINITION_UPDATED`, `CUSTOM_FIELD_DEFINITION_DELETED` |
| Data and email | `IMPORT_EXECUTED`, `DATA_EXPORTED`, `REPORT_EMAILED`, `REPORT_SCHEDULE_CREATED`, `REPORT_SCHEDULE_UPDATED`, `REPORT_SCHEDULE_DELETED`, `EMAIL_SETTINGS_UPDATED` |
| Webhooks | `WEBHOOK_CREATED`, `WEBHOOK_UPDATED`, `WEBHOOK_DELETED`, `WEBHOOK_SECRET_ROTATED`, `WEBHOOK_AUTO_PAUSED` (by the system) |
| Agents | `MCP_WRITE` (one per MCP write-tool call) |

Plans and runs are audited too (`PLAN_CREATED`, `PLAN_UPDATED`, `PLAN_DELETED`, `PLAN_PLATFORMS_LINKED` (the TestLink-compatible API), `RUN_CREATED`, `RUN_UPDATED`, `RUN_CLOSED`, `RUN_REOPENED`, `RUN_DELETED`), with what changed (`changes: { field: { from, to } }`), how a run was made or closed (`via: run_name` or `close_run` for CI), and what a delete destroyed (`deleted_runs`, `deleted_results`). Of these, only the deletes show in the Admin Panel's Security Audit Log; the rest are read with `GET /api/v1/admin/audit-logs?action=...`.

---

## 6. Threat Model & Mitigation Matrix

Seven attack vectors targeting a test management platform:

```mermaid
graph TD
    A[Attacker Vectors] --> B[1. Unauthorized Spec Tampering]
    A --> C[2. Execution Verdict Spoofing]
    A --> D[3. Mass Exfiltration via Export]
    A --> E[4. Privilege Escalation]
    A --> F[5. API Token Leakage]
    A --> G[6. Brute Force & Request Floods]
    A --> H[7. Aggregate Data Exposure via Reports & MCP]

    B --> B1[SPEC_EDIT / SPEC_APPROVE split + version pinning]
    C --> C1[Token project binding + closed-run / locked-plan 422 + overwrite permission]
    D --> D1[EXPORT_DATA + rate limit + audit log]
    E --> E1[AdminGuard ceiling, rank and last-admin rules]
    F --> F1[Shown once, SHA-256 digest, issuer binding, revocation]
    G --> G1[Account lockout + per-address limit + token rate limit]
    H --> H1[SPEC_VIEW per project + central token binding + MCP writes as the caller, drafts only]
```

### 6.1 Attack Vectors & Controls

#### 1. Unauthorized Test Case / Specification Tampering
- **Risk:** A malicious or compromised user changes test steps or assertions to hide a defective release.
- **Mitigation:**
  - Editing (`SPEC_EDIT`) and approving (`SPEC_APPROVE`) are separate permissions.
  - Content can only be edited in a draft. Changing an approved case means creating a new draft version, which someone must approve.
  - Only approved cases can be added to a plan, unless the project setting `allow_draft_plan_linking` is on (see [00_requirements_alignment.md](00_requirements_alignment.md)).
  - A plan pins each case to a version. Every result keeps the version it ran against, and old versions are never deleted. Approving a new version re-pins only ACTIVE plans; LOCKED and ARCHIVED plans keep theirs.
  - Every content change is audit-logged.

#### 2. Execution Verdict Spoofing
- **Risk:** A compromised CI pipeline or user submits false `PASSED` results, or changes earlier results.
- **Mitigation:**
  - API tokens are bound to one project and to their issuer's current permissions.
  - Results to a closed run or a locked plan are refused with **HTTP 422** (`RUN_CLOSED` / `PLAN_LOCKED`).
  - Results are never edited. Recording a new result for a case that already has one in the run needs `EXECUTE_OVERWRITE`.
  - Results record the real user or token as tester (never a client-supplied name), and are validated (known verdicts, steps that belong to the case).
  - Every result is audit-logged.

#### 3. Mass Data Exfiltration via Export
- **Risk:** An insider uses export to scrape the whole test repository.
- **Mitigation:**
  - `EXPORT_DATA` permission required, per project.
  - Exports are rate limited: 120 exports per hour per user or API token (`apps/server/src/services/rateLimits.ts`). The limit is generous on purpose, for automation; it stops runaway scripts and bulk scraping, not normal use.
  - Every export writes a `DATA_EXPORTED` audit row with the record count and the client's address.

#### 4. Privilege Escalation
- **Risk:** A user with `USER_MANAGE` grants themselves admin rights, demotes the real admins, or takes over an admin's account.
- **Mitigation:** the `AdminGuard` rules in §3.3 (ceiling, rank, last admin). They apply to role assignments (`PATCH /api/v1/admin/users/{userId}/roles`), overrides, role templates, enabling and disabling users, and password resets. Every change is audit-logged.

#### 5. API Token Leakage
- **Risk:** A token ends up in CI logs or a leaked environment.
- **Mitigation:**
  - The distinctive `tk_ci_` prefix makes leaked tokens easy to find with secret scanners and log searches.
  - Tokens are shown once and stored only as a digest, so a database dump yields no usable token.
  - A token is limited to one project and to its issuer's current permissions, and can never hold `SYSTEM_ADMIN` or `PROJECT_DELETE`, so a leaked token can't delete its project.
  - One-click revocation, with last-used time shown.
- **TestLink API keys** (§4.4) are weaker on two counts, by design for compatibility: they have no prefix (TestLink's shape, 32 hex characters), and they aren't bound to a project (they act as their user everywhere). They're stored only as a digest, work only on the TestLink-compatible paths, carry no more than their user's own permissions, and can be removed by the user or an admin at once, with their last use shown in My Account and the Admin Panel.

#### 6. Brute Force & Request Floods
- **Risk:** Bots guess passwords at `/api/v1/auth/login`, or flood the API with a token.
- **Mitigation:**
  - Sign-in (`apps/server/src/services/loginThrottle.ts`): an account locks for 15 minutes after 20 wrong passwords in a row, and an address is blocked after 50 failed sign-ins in 15 minutes. The current-password check on a password change counts too. Admins can unlock accounts.
  - Every request made with an API token (REST, CI batches, MCP): 1,200 per minute per token, as a token bucket (`apps/server/src/services/rateLimits.ts`). Every request made with a sign-in: 1,200 per minute per user (since 2026-10-25; before, signed-in users had no limit). A batch request can carry up to 5,000 results, a JUnit file up to 20,000 tests.
  - Imports: at most 50 MB per file and 2 at a time per server.
  - Over a limit the API answers `429` with `Retry-After`. Address and rate counts are kept in memory per server process; account lockouts are in the database.

#### 7. Aggregate Data Exposure via Reports & the MCP Endpoint
- **Risk:** The reports API (`/api/v1/projects/:projectId/reports/...`) and the MCP endpoint (`POST /mcp`) are read surfaces built for scripts and AI agents. In a few calls they expose a whole project's failure messages, stack traces, CI runner metadata (commit SHAs, CI URLs), environment tags and tester identities. A leaked agent credential, or an agent tricked by prompt injection in test content (case titles, notes and failure messages are user- or CI-controlled text), could read more than intended.
- **Mitigation:**
  - Every report and MCP tool requires `SPEC_VIEW` on the specific project, evaluated per call: project roles and overrides for users, the issuer-capped capabilities for tokens.
  - A token is refused on any project other than its own, centrally for every route and per tool call on `/mcp`.
  - MCP write tools (`apps/server/src/mcp/writeTools.ts`) call the REST routes as the caller (`apps/server/src/internalRequests.ts`): no permission or rule of their own, and an API token is offered only the tools its capabilities allow. Read tools carry `readOnlyHint: true`, write tools `readOnlyHint: false` (and `destructiveHint` for removing cases from a plan), so MCP clients can ask the user before a write.
  - What injected instructions could do through MCP is limited: cases an agent creates are always DRAFT (even with `SPEC_AUTO_APPROVE`), editing an approved case's content creates a new DRAFT, and there are no tools to deprecate, restore or delete. Results go only to approved cases in open runs. A token holding `SPEC_APPROVE` can approve drafts with `approve_cases`, its own included, so injected instructions could get unreviewed cases approved: the token form warns when that capability is given to a token MCP can use, and agents' tokens should leave it off unless approving is the agent's job.
  - Every write is traceable: its usual audit row has "(via Tessick MCP)" in its User-Agent and the token as a `SERVICE_ACCOUNT` actor, and each write-tool call adds an `MCP_WRITE` row to the Security Audit Log.
  - Agents should use a dedicated token with only the capabilities they need (`SPEC_VIEW` alone to read), revocable on its own, and **MCP only**. MCP's own limits (new cases are drafts; no deprecate, restore or delete tools; changes marked "via Tessick MCP") hold only on `/mcp`. An agent holding a token that also works on the REST API can step around them, for example by falling back to REST routes when MCP doesn't connect. An MCP-only token is refused there (`403 TOKEN_INTERFACE_NOT_ALLOWED`).
- **Gaps:**
  - Report reads aren't audit-logged; only exports are.

**Report emails** send report data to arbitrary addresses outside Tessick, which makes them a direct exfiltration channel.

Mitigations:
- A dedicated `REPORT_EMAIL` permission (Admin and Test Lead by default), project-scoped like every other route.
- Every send writes a `REPORT_EMAILED` audit row (manual or scheduled, with the recipient count). The most recent email is kept for admins to review.
- At most 50 recipients per email.
- Every user- and CI-supplied string is HTML-escaped, so case titles or failure messages can't inject markup into recipients' mail.
- On every send, a scheduled email re-checks that its creator is still active and still allowed to email that project.
- Sending is rate limited to 60 emails per hour per user or token. That covers manual sends, a schedule's Send now, and the admin's test email; previews and scheduled sends aren't counted.
- The SMTP password is encrypted at rest with `SECRETS_KEY` and never returned by the API.

**Webhooks** send project events to an address someone typed in, from the server: an exfiltration channel like report emails, and a way to make the server call into its own network (server-side request forgery).

Mitigations:
- A dedicated `WEBHOOK_MANAGE` permission (Admin and Test Lead by default), project-scoped, which API tokens can never hold, so a leaked token or an agent can't set one up.
- Creating, changing, deleting a webhook and rotating its secret are audit-logged (`WEBHOOK_*`).
- Addresses (`apps/server/src/services/webhookTargets.ts`): loopback, unspecified, link-local (cloud metadata at 169.254.169.254) and multicast addresses are refused, when the URL is saved and again on every connection, after DNS, so a name that later resolves to 127.0.0.1 can't get through (DNS rebinding). Redirects aren't followed. Private networks are allowed (self-hosted Jenkins or Jira); `WEBHOOK_ALLOW_LOCAL=true` also allows local addresses.
- Only the event is sent: no credentials, and the receiver's answer is kept only as its first 2 KB in the delivery log, visible to `WEBHOOK_MANAGE` holders.
- Each delivery is signed (HMAC-SHA256 with a per-webhook secret, encrypted at rest with `SECRETS_KEY`, shown once), so receivers can reject forgeries and replays.
- Test content in Slack-format messages is escaped, so it can't mention `@channel` or add links.

#### 8. Browser Attacks: Cross-Site Scripting, Clickjacking, Downgrade
- **Risk:** Test content (titles, steps, notes, failure messages, imported files) is text from users and CI. Shown unsafely, it could run script in another user's browser and act with their session. Another site could also show Tessick in a hidden frame to trick clicks, or an attacker on the network could strip HTTPS.
- **Mitigation:**
  - The web app is React, which escapes every value it displays; it never inserts raw HTML (`dangerouslySetInnerHTML` isn't used). Imported HTML (TestLink) is reduced to plain text.
  - Every reply carries browser security headers (`apps/server/src/securityHeaders.ts`):
    - a Content-Security-Policy. The web app's page may load only its own scripts and API, and Google Fonts. Inline styles are allowed, inline scripts aren't. Every other reply loads nothing. The `/docs` page keeps the policy its library sets.
    - `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no framing), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, and a `Permissions-Policy` turning off camera, microphone, location, payment and USB.
    - `Strict-Transport-Security: max-age=31536000` on replies served over HTTPS (through a proxy with `TRUST_PROXY=true`), so browsers then refuse plain HTTP. Subdomains aren't included, since they may be other services.
  - The session cookie is `HttpOnly` (scripts can't read it) and `SameSite=Strict`, and every change needs the `X-Tessick-Client` header (CSRF).
- **Gaps:** the development web server (Vite, port 3000) doesn't send these headers; only the production server does.

#### 9. Malicious Evidence Files
- **Risk:** Evidence (RFC 03 §5) is files uploaded by users, CI and agents. Several things could go wrong:
  - a file disguised as an image (an SVG or HTML page with script, renamed `.png`) could run in a viewer's browser;
  - a huge or endless upload could fill the disk;
  - an upload link could leak;
  - evidence could be added to a closed run after the fact;
  - a file could be swapped under its record.
- **Mitigation:**
  - **Files are recognised by their contents,** never their name or declared type. Only PNG, JPEG, GIF and WebP images, MP4 and WebM videos, UTF-8 text logs (checked to the end) and Playwright trace archives are accepted; SVG, HTML, PDF and executables are refused.
  - **Files are always served by Tessick** with their sniffed type and a policy that makes them inert: `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, and a download disposition for archives. Permissions are checked on every read.
  - **Uploads are streamed through a spool** that counts, hashes and sniffs them. A file over `EVIDENCE_MAX_FILE_MB` is cut off mid-stream (413) and nothing is kept. An execution holds at most 50 files, and requests count against the per-user and per-token rate limits.
  - **Storage keys are generated,** never taken from input, and checked against their pattern: no path traversal. Local files are 0600 in 0700 directories. S3 can encrypt at rest (`EVIDENCE_S3_SSE`).
  - **Upload links** are 256-bit random tokens, stored as SHA-256 digests, used once, for one file of a stated size and SHA-256, and valid 15 minutes. Tessick never writes them to its logs (`loggableUrl`). A proxy's own access log may still record one, as with any presigned URL.
  - **After a run closes,** only whoever recorded a result may add evidence to it, for 24 hours. Late additions are marked `after_close`, and every addition and deletion is audited with the file's SHA-256, which also ties a record to its file.
- **Gaps:** no malware scanning. Accepted files are inert in the browser, but a downloaded trace or video is opened by other software at the viewer's own risk.

---

## 7. Verification

The server test suite (`apps/server/tests/`) checks these properties, among others:

1. **Permission isolation:**
   - A `Tester` gets `403` approving a version (`POST /api/v1/versions/{versionId}/approve`).
   - A `Viewer` gets `403` recording a result (`POST /api/v1/runs/{runId}/results`).
   - A token or a per-project role for one project gets `403` on another project's routes, and a request naming ids from two projects gets `400 PROJECTS_DIFFER` (`project_scoping.test.ts`, `api_conventions.test.ts`).
   - `USER_MANAGE` can't be used to escalate (`admin_privilege_guard.test.ts`).
2. **Tokens:**
   - Plaintext tokens never reach the database or the token list.
   - Revoked, expired or issuer-inactive tokens get `401`.
   - `SYSTEM_ADMIN` can't be granted (`api_tokens.test.ts`, `api_token_auth.test.ts`, `api_token_issuer.test.ts`).
3. **Audit log:** an `UPDATE` or `DELETE` on `audit_logs` is rejected by the trigger (`MUTATION_DENIED`) (`packages/db/tests`).
