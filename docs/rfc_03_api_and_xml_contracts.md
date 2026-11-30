# RFC 03: API Contracts, High-Throughput Ingestion & Multi-Format Migration Engine

**Document Status:** Describes the API as built (§1-4 rewritten 2026-10-12 after the API consistency work; §5-9 updated 2026-10-11)
**Date:** September 8, 2026
**Author:** API & Integration Architecture Team
**Target Platform:** Tessick
**Related Documents:** [00_requirements_alignment.md](00_requirements_alignment.md), [rfc_01_domain_model.md](rfc_01_domain_model.md), [rfc_04_rbac_security_matrix.md](rfc_04_rbac_security_matrix.md), [reports_api_and_mcp.md](reports_api_and_mcp.md), [api_roadmap.md](api_roadmap.md)

> This RFC describes the API as it works today. Every running server also serves a generated OpenAPI spec at `/docs/json` and a docs page with "Try it out" at `/docs`, covering every route with its fields, allowed values and errors ([api_roadmap.md](api_roadmap.md) step 3). This document gives the conventions and the overview; the spec has the field-level detail, and [api_getting_started.md](api_getting_started.md) is a step-by-step guide for scripts and CI. Reports, report email and MCP are covered in more depth in [reports_api_and_mcp.md](reports_api_and_mcp.md). Where something from the original design isn't built, the section says so.

---

## 1. Principles & Conventions

The API serves two kinds of client:
1. **The web app:** many small requests while people browse suites, edit cases and record verdicts with hotkeys.
2. **CI runners and agents:** large batches of results (up to 5,000 per request) from GitHub Actions, GitLab CI, Jenkins, Playwright, PyTest and the like, plus report reads over REST and MCP.

```
+-----------------------------------------------------------------------------------+
|                                 API clients                                       |
|  +------------------------------+             +--------------------------------+  |
|  | Web app (session cookie)     |             | CI runners, scripts, agents    |  |
|  +--------------+---------------+             +---------------+----------------+  |
+-----------------|---------------------------------------------|-------------------+
                  | JSON requests                               | Batch POSTs, reports, /mcp
                  v                                             v
+-----------------------------------------------------------------------------------+
|                        Tessick server (Fastify, one process)                      |
|  +-----------------------------------------------------------------------------+  |
|  | Authentication (session cookie / Bearer JWT / Bearer tk_ci_...), project     |  |
|  | resolution, permissions, rate limits (middleware/auth.ts, rateLimits.ts)     |  |
|  +-----------------------------------------------------------------------------+  |
|  | Routes (apps/server/src/routes) and services; problem-details errors         |  |
|  +-----------------------------------------------------------------------------+  |
+-----------------|---------------------------------------------|-------------------+
                  v                                             v
+------------------------------------+        +-------------------------------------+
| Specification and plans            |        | Batch results: bulk lookups,        |
| (projects, suites, cases, plans)   |        | multi-row inserts, one transaction  |
+-----------------+------------------+        +-----------------+-------------------+
                  +----------------------+----------------------+
                                         v
+-----------------------------------------------------------------------------------+
|                 PostgreSQL (PGlite in development and tests)                      |
|        One transaction per change; results and audit rows append-only            |
+-----------------------------------------------------------------------------------+
```

### 1.1 Conventions

- **Base path:** `/api/v1` for everything except the MCP endpoint (`POST /mcp`). The API is stable from here on: additions are fine, and breaking changes would go into `/api/v2` ([api_roadmap.md](api_roadmap.md) step 2).
- **Addresses:** lists and creation sit under the parent; each item has its own short address.
  - `GET`/`POST /projects/{projectId}/plans`, then `PATCH`/`DELETE /plans/{planId}`.
  - Path names are short plurals: `/projects`, `/suites`, `/cases`, `/versions`, `/plans`, `/runs`, `/results`.
- **Verbs:**
  - `GET` reads; `POST` creates, or runs an action (`POST /versions/{id}/approve`);
  - `PATCH` changes only the fields sent;
  - `PUT` replaces a whole thing: a custom-field value, a user's set of permission overrides, a report schedule, the email settings;
  - `DELETE` removes.
- **Status codes:**
  - create: `201` with the new item wrapped in its name, e.g. `{ "plan": { ... } }`;
  - read and update: `200`, the item wrapped the same way, a list as `{ "plans": [ ... ] }`;
  - delete: `204` with no body;
  - "delete anyway" (when the item still contains things): `?force=true` in the query. Without it the server answers `409` naming what would be lost.
  - A few actions answer `200` with a summary instead: e.g. removing a whole suite from a plan returns `{ added, removed, retired, skipped }`.
- **Bodies:** JSON, snake_case field names. Only send `Content-Type: application/json` when there is a body; Fastify answers `400` to an empty JSON body.
- **Ids:** UUIDs. A field holding an id is named after its database column, so each id has one name everywhere: `project_id`, `test_suite_id`, `test_case_id`, `test_case_version_id`, `test_plan_id`, `test_plan_case_id` (a case's link to a plan), `test_run_id`, `test_result_id`. Runs and results are never called "builds" or "executions".
- **Readable case ids:** wherever a case id is taken (`:caseId`, `test_case_id`, `case_ids`), the case's readable id works too, e.g. `GET /cases/SHOP-12`. Readable ids are normally unique, but imported cases keep the ids from their file, so two projects can share one; then the request's project (from its other ids, or an API token's project) decides, and without one the answer is `400 AMBIGUOUS_CASE_ID`.
- **The project comes from the ids:** the server works out the project from every id a request names (in the path, query and JSON body) and checks permissions in that project. A request naming ids from two projects is refused with `400 PROJECTS_DIFFER`. To an API token, anything in another project is not found (`404`, as if it didn't exist, so it learns nothing about other projects), and it's refused on routes that aren't part of a project at all, such as `/admin/...` (`403 TOKEN_NOT_ALLOWED`).
- **Authentication:** every route except sign-in (including single sign-on's `GET /auth/oidc/start` and `/callback`), `GET /api/v1/health` and `GET /api/v1/instance` needs a credential (§7.1, RFC 04 §4).
- **Paging:** lists that grow without bound are paged: a project's cases (`GET /projects/{projectId}/cases`), a run's results (`GET /runs/{runId}/results`), a plan's runs (`GET /plans/{planId}/runs`, newest first; one per CI build adds up), a webhook's deliveries, the audit log, and the case-history report. Each takes `limit` (a default and a maximum per list) and `cursor`, and answers `next_cursor`: pass it as `cursor` for the next page; it is null on the last page. Cursors are opaque (keyset paging, so a page never skips or repeats an item when new ones arrive); one the server didn't give out gets `400 INVALID_CURSOR`. Lists that stay small (projects, suites in the spec tree, plans, versions, tokens, users) return everything, and so does a plan's Execute queue (`GET /plans/{planId}/cases`): it's the plan's own chosen cases, and the queue shows them all.
- **Bulk changes:** `POST /projects/{projectId}/cases/bulk` (`update`, `approve`, `deprecate`, `restore`) and `POST /plans/{planId}/cases/bulk` (`add`, `remove`) take up to 500 `case_ids`. Each case goes through its single-item route (`apps/server/src/routes/bulkChanges.ts`, via `internalRequests.ts`), so its rules, errors and audit rows are the same; cases succeed or fail on their own, and the answer is `200` or `207` with `{ object: "bulk_results", summary: { total, succeeded, failed }, results: [{ index, test_case_id, external_id, status, code?, detail? }] }`, `status` being what the single route answered. Requests the server makes to itself this way carry a per-process secret, so they don't count again against a token's rate limit. There is no all-or-nothing mode for bulk changes.
- **Validation:** input is checked before anything is written; a bad request gets a `400` naming each problem field in `invalid_params` (§4). A body field the route doesn't take is refused the same way ("isn't a known field"), at any depth, rather than ignored; objects meant to hold any keys (custom field values, environment tags, report parameters) say so in the spec (`additionalProperties`).

---

## 2. Route Map

All addresses below are under `/api/v1`. The permission each route needs is in RFC 04 §2; "can read" means `SPEC_VIEW`, or `EXECUTE_RUN` for the reads Execute mode needs.

| Area | Routes |
| :--- | :--- |
| Sign-in | `POST /auth/login` (`session: "cookie"` for the web app; `403 PASSWORD_SIGN_IN_OFF` when single sign-on keeps passwords for admins), `POST /auth/logout`, `GET /auth/me` (with `has_password`), `PATCH /auth/me` (`username`, `email`, `password`, `current_password`); single sign-on: `GET /auth/oidc/start` and `GET /auth/oidc/callback` (browser redirects; a refusal goes to `/?sso_error=CODE`) |
| Projects | `GET`/`POST /projects`, `GET`/`PATCH`/`DELETE /projects/{projectId}` |
| Specification | `GET /projects/{projectId}/spec-tree?test_plan_id=&include_deprecated=`, `POST /projects/{projectId}/move`, `POST /projects/{projectId}/suites`, `GET`/`PATCH`/`DELETE /suites/{suiteId}`, `GET /projects/{projectId}/cases` (paged; filters `external_id`, `test_suite_id` + `include_sub_suites`, `version_status`, `priority`), `POST /projects/{projectId}/cases`, `POST /projects/{projectId}/cases/bulk` (§1.1 Bulk changes), `GET`/`PATCH`/`DELETE /cases/{caseId}` (the case with its latest version), `POST /cases/{caseId}/duplicate` (a DRAFT copy, with changes) |
| Versions | `GET /cases/{caseId}/versions` (every version, newest first, with `author_name` and `reviewer_name`), `GET /cases/{caseId}/versions/latest`, `POST /cases/{caseId}/versions` (a new draft from the latest version), `GET`/`PATCH /versions/{versionId}`, `POST /versions/{versionId}/approve`, `/deprecate`, `/restore` |
| Custom field values | `GET /cases/{caseId}/custom-fields`, `PUT`/`DELETE /cases/{caseId}/custom-fields/{definitionId}`; the same under `/suites/{suiteId}` |
| Search | `POST /projects/{projectId}/case-search`, `GET /projects/{projectId}/case-search/fields` |
| Plans | `GET`/`POST /projects/{projectId}/plans`, `GET`/`PATCH`/`DELETE /plans/{planId}`, `GET /plans/{planId}/cases?test_run_id=` (the plan's cases with each one's latest result in the run: Execute mode's queue), `POST /plans/{planId}/cases` (`test_case_id`), `POST /plans/{planId}/cases/bulk` (`add`/`remove` up to 500), `DELETE /plans/{planId}/cases/{caseId}`, `POST`/`DELETE /plans/{planId}/suites/{suiteId}/cases` (every case in the suite's subtree) |
| Runs and results | `GET /plans/{planId}/runs` (paged, newest first; each run with its `summary` counts, as the run summary report counts them), `POST /plans/{planId}/runs`, `GET`/`PATCH`/`DELETE /runs/{runId}`, `GET /runs/{runId}/results` (paged, newest first; filters `verdict`, `test_case_id`, `source`, `latest_only`), `GET /results/{resultId}`, `POST /runs/{runId}/results` (one result), `POST /runs/{runId}/auto-close` (finish an auto-close a result deferred, §2.2), `POST /runs/{runId}/results/batch` (CI, §3), `POST /runs/{runId}/results/junit` (a JUnit XML file, §3.3), and the same two into a run by name: `POST /plans/{planId}/results/batch?run_name=`, `POST /plans/{planId}/results/junit?run_name=` |
| Evidence | `POST /runs/{runId}/cases/{caseId}/evidence` (to the case's latest result; multipart or a raw body), `POST /results/{resultId}/evidence`, `POST /runs/{runId}/evidence` (CI: file parts named by case), `POST /runs/{runId}/cases/{caseId}/evidence/uploads` (an upload link), `PUT /evidence-uploads/{token}` (no sign-in: the link is the credential), `POST /evidence-uploads/{uploadId}/complete`, `GET /runs/{runId}/evidence` (paged; filters `test_case_id`, `kind`), `GET /runs/{runId}/cases/{caseId}/evidence`, `GET`/`DELETE /evidence/{evidenceId}`, `GET /evidence/{evidenceId}/content` (Range; `?download=1`) (§5) |
| Issue links | `GET`/`PUT`/`DELETE /projects/{projectId}/issue-tracker` (the project's tracker; changing it needs `PROJECT_CREATE`), `GET`/`POST /runs/{runId}/cases/{caseId}/issues` (a case's issues in a run, with `earlier` and `can_add`; link one by key or link), `DELETE /issue-links/{issueLinkId}` (§5.1) |
| Reports | `GET /projects/{projectId}/reports` (the catalog), `POST /projects/{projectId}/reports/{reportId}[?format=json\|markdown\|csv]` |
| Report email | `POST /projects/{projectId}/report-emails`, `GET`/`POST /projects/{projectId}/report-schedules`, `PUT`/`DELETE /report-schedules/{scheduleId}`, `POST /report-schedules/{scheduleId}/recipients` (`email`), `DELETE /report-schedules/{scheduleId}/recipients/{email}`, `POST /report-schedules/{scheduleId}/send-now` |
| Import | `POST /projects/{projectId}/imports/dry-run`, `POST /projects/{projectId}/imports/execute`, `GET /projects/{projectId}/imports/custom-field-options` (§6); a TestLink test plan: `POST /projects/{projectId}/imports/testlink-plan/dry-run`, `POST /projects/{projectId}/imports/testlink-plan/execute` (§6.6) |
| Export | `POST /projects/{projectId}/exports/definitions`, `POST /projects/{projectId}/exports/results` |
| API tokens | `GET`/`POST /projects/{projectId}/api-tokens`, `DELETE /api-tokens/{tokenId}` (revokes) |
| Webhooks | `GET /webhook-events`, `GET`/`POST /projects/{projectId}/webhooks`, `GET`/`PATCH`/`DELETE /webhooks/{webhookId}`, `POST /webhooks/{webhookId}/rotate-secret`, `POST /webhooks/{webhookId}/ping`, `GET /webhooks/{webhookId}/deliveries` (paged), `GET /webhook-deliveries/{deliveryId}`, `POST /webhook-deliveries/{deliveryId}/redeliver` (§7.3) |
| Users and roles | `GET`/`POST /admin/users`, `PATCH /admin/users/{userId}` (status), `PATCH /admin/users/{userId}/roles`, `GET`/`PUT /admin/users/{userId}/permission-overrides[?project_id=]`, `POST /admin/users/{userId}/reset-password`, `GET`/`POST /admin/roles`, `PATCH`/`DELETE /admin/roles/{roleId}`, `GET /admin/permissions` |
| Custom field definitions | `GET`/`POST /admin/custom-fields`, `PATCH`/`DELETE /admin/custom-fields/{fieldId}`, `PUT /admin/custom-fields/{fieldId}/projects` (all projects or chosen ones; 409 `CUSTOM_FIELD_PROJECTS_IN_USE` before deleting values, `?force=true`) |
| Email settings | `GET`/`PUT /admin/email-settings`, `POST /admin/email-settings/test`, `GET /admin/last-email` |
| Single sign-on settings | `GET`/`PUT /admin/sso-settings` (the client secret is never returned), `POST /admin/sso-settings/test` (reads an issuer's discovery document) (SYSTEM_ADMIN) |
| Audit | `GET /admin/audit-logs` (the Security Audit Log; paged, filters `action`, `actor_id`, `since`) |
| Operations | `GET /health`; `GET /instance`, what the sign-in page needs (`sso`: the single sign-on button's label, when set up; in demo mode, `TESSICK_DEMO`, who to sign in as: the demo admin, or a public demo's shared account) (both no sign-in) |
| MCP | `POST /mcp` (not under `/api/v1`; reading and write tools, see [reports_api_and_mcp.md](reports_api_and_mcp.md)) |

### 2.1 Example: creating a test case

`POST /api/v1/projects/{projectId}/cases` creates a case and its first version. The external id is assigned by the server (`PREFIX-n`). The version starts as `DRAFT`, or `APPROVED` when the caller holds `SPEC_AUTO_APPROVE` and no required custom field is left unsatisfied.

`POST /api/v1/cases/{caseId}/duplicate` makes a new case from an existing one (decided with Elliot, 2026-11-15): its title ("<title> (copy)"), suite, priority and execution type, its latest version's summary, preconditions and steps as version 1, and its custom-field values; not its plan membership, results or evidence. Any of `title`, `test_suite_id`, `priority`, `execution_type`, `summary`, `preconditions` and `steps` sent in the body replace what's copied, so a copy with changes is one request. The copy is always a `DRAFT`, even with `SPEC_AUTO_APPROVE`: it's meant to be edited. Needs `SPEC_CREATE` and `SPEC_VIEW`; the answer adds `duplicated_from`, and the `CASE_CREATED` audit row names the source.

```json
{
  "test_suite_id": "0191c4d0-7a1a-7b3c-8e4d-1a2b3c4d5e6f",
  "title": "Refresh tokens rotate",
  "priority": "HIGH",
  "execution_type": "AUTOMATED",
  "summary": "Old refresh tokens stop working once a new pair is issued.",
  "preconditions": "A signed-in user with a refresh token.",
  "steps": [
    { "action": "Refresh with token R1", "expected_result": "200 with a new pair (A2, R2)" },
    { "action": "Refresh with token R1 again", "expected_result": "401" }
  ]
}
```

`priority` is one of CRITICAL, HIGH, MEDIUM, LOW (default MEDIUM) and `execution_type` MANUAL or AUTOMATED (default MANUAL); anything else is `400 INVALID_REQUEST`. Steps without `step_number` are numbered in order. The response (`201`) is `{ "test_case": { "id", "external_id", "title", ... }, "version": { "id", "version_number": 1, "status", ... } }`.

### 2.2 Example: recording one result

`POST /api/v1/runs/{runId}/results` is what Execute mode's verdict buttons and hotkeys call:

```json
{
  "test_plan_case_id": "0191c4d0-aaaa-7000-8000-000000000010",
  "verdict": "FAILED",
  "status": "COMPLETED",
  "notes": "Badge doesn't update",
  "step_results": [{ "test_step_id": "0191c4d0-bbbb-7000-8000-000000000020", "verdict": "FAILED", "actual_result": "Still 0" }]
}
```

- The case: `test_plan_case_id` (its link to the run's plan, what the web app sends), or `test_case_id`, the case's id or readable id (`SHOP-12`), which must be in the run's plan. One of them, not both.
- `verdict`: `PASSED`, `FAILED`, `BLOCKED`, `SKIPPED`, `RETEST_REQUIRED` or `KNOWN_ISSUE`. `status` defaults to `COMPLETED`.
- Step results must be steps of the version the case is pinned to in the plan.
- Manual results are never timed: a `duration_ms` is refused, like any field the route doesn't take.
- The response (`201`) is `{ "result": { "id", "test_run_id", "test_plan_case_id", "verdict", "status", "created_at" }, "run_status": "OPEN" | "CLOSED", "auto_close_deferred": false }`. The run closes automatically the first time every case in the plan has a result.
- `"defer_auto_close": true` keeps the run open even when this result completes it; `auto_close_deferred` is then true. The web app sends it for Fail and Block, because the notes follow and a closed run would refuse them. The next result recorded one at a time closes the run. Without one, `POST /runs/{runId}/auto-close` with `{ "test_result_id": "<result.id>" }` closes it (`200 { "run_status" }`). That call needs `EXECUTE_RUN` and only accepts the caller's own result recorded through this route (`403 AUTO_CLOSE_NOT_YOURS` otherwise), so CI results still never auto-close a run. A run auto-closes once, whichever way.

---

## 3. CI Results (`POST /runs/{runId}/results/batch`, `/results/junit`)

CI pipelines send many results at once: as JSON (up to 5,000 per request), or as a JUnit XML file (§3.3). Both are recorded in one transaction by `services/batchResults.ts`. Each also has a form that names the run instead of giving its id (§3.4).

### 3.1 Request and Response

`POST /api/v1/runs/{runId}/results/batch[?all_or_nothing=true]`, with `EXECUTE_RUN` (`EXECUTE_OVERWRITE` too, to change a case's existing result in the run).

- `all_or_nothing=false` (the default): valid results are saved; refused ones are reported per item, and the response is `207 Multi-Status` if any were refused, `201` otherwise.
- `all_or_nothing=true`: if any item is refused, nothing is saved and the whole request fails with that item's error (`400`, `403` or `422`).

```json
{
  "environment": "staging",
  "runner_info": {
    "name": "GitHub Actions",
    "run_id": "98124712",
    "job_name": "e2e / chrome",
    "commit_sha": "a1b2c3d4e5f67890123456789abcdef012345678",
    "url": "https://github.com/acme/shop/actions/runs/98124712"
  },
  "results": [
    {
      "case_identifier": { "external_id": "SHOP-102" },
      "verdict": "PASSED",
      "duration_ms": 3420,
      "executed_at": "2026-09-08T13:15:00Z",
      "environment_tags": { "browser": "chrome-128" },
      "step_results": [{ "step_number": 1, "verdict": "PASSED", "actual_result": "200 returned" }]
    },
    {
      "case_identifier": { "by_path_title": { "suite_path": "Payments / Checkout", "title": "3DS challenge" } },
      "verdict": "FAILED",
      "duration_ms": 12450,
      "failure_message": "3DS frame not visible after 10 s",
      "stack_trace": "TimeoutError: ...\n    at checkout.spec.ts:45:12"
    },
    { "case_identifier": { "by_uuid": "0191c4d0-8b2b-7c4d-9f5e-2b3c4d5e6f7a" }, "verdict": "SKIPPED" }
  ]
}
```

- **`case_identifier`:** `external_id`, `by_uuid` (the case id), or `by_path_title`. A case that isn't in the plan yet is linked to it if it's APPROVED (or the project allows drafts); a case removed from the plan is refused.
- **Each result:** `verdict` as in §2.2; optional `status`, `duration_ms` (at most 2,147,483,647, about 24 days), `executed_at` (defaults to now; more than 5 minutes ahead of the server is refused), `notes`, `failure_message`, `stack_trace`, `environment_tags` (up to 50 text values), `step_results` (by `test_step_id` or `step_number`).
- **`runner_info.run_id`** is the CI system's own run id, unrelated to Tessick's `test_run_id`. Reports link back through `url`.

Response:

```json
{
  "object": "batch_results",
  "summary": { "total_submitted": 3, "successful": 2, "failed": 1, "duration_ms": 42 },
  "results": [
    { "index": 0, "status": 201, "test_result_id": "0191c4d5-1111-7000-8000-000000000001", "test_case_id": "0191c4d0-8b2b-...", "verdict": "PASSED" },
    { "index": 1, "status": 201, "test_result_id": "0191c4d5-2222-7000-8000-000000000002", "test_case_id": "0191c4d0-9c3c-...", "verdict": "FAILED" },
    { "index": 2, "status": 422, "code": "CASE_NOT_FOUND", "detail": "Case identifier not found in test plan", "invalid_params": [{ "name": "results[2].case_identifier", "reason": "Case identifier not found in test plan" }] }
  ],
  "run_status": "OPEN"
}
```

A refused item carries `code`, `detail` and, for invalid input, `invalid_params` (e.g. `results[2].verdict`). Item codes: `INVALID_RESULT`, `CASE_NOT_FOUND`, `CASE_REMOVED_FROM_PLAN`, `RESULT_OVERWRITE_NOT_PERMITTED`, `UNKNOWN_STEP`.

### 3.2 How the Batch Route Stays Fast

How the batch (`apps/server/src/services/batchResults.ts`) records results quickly (2,000 results in about 1.5 s in the test suite):

1. **Validate everything first:** every item is checked (`validateBatchItem`) before anything touches the database. In all-or-nothing mode, all problems come back in one 400.
2. **Look identifiers up in bulk:** the plan's cases are loaded once and the incoming `external_id` / `by_uuid` / `by_path_title` identifiers are resolved in memory. Cases of the project that aren't in the plan yet are looked up in a few queries for the whole batch, not one per item. Step results are matched exactly against the steps of the version each case runs at.
3. **One transaction, multi-row inserts:** auto-links, results, step results and the audit row are written in one transaction, with results and step results inserted 500 rows at a time. A refused item never leaves a plan link behind, and in atomic mode a refusal rolls everything back.
4. **Version binding:** each result belongs to the case's link in the plan, which pins the version the case runs at. Editing or re-approving the case later doesn't change past results.

Failure messages and stack traces are stored in the `test_results` row itself (`failure_message`, `stack_trace`). There's no out-of-band offloading (see §5).

### 3.3 JUnit XML (`POST /runs/{runId}/results/junit`)

The body is a JUnit XML report as test runners write it, sent as is with any content type (`curl --data-binary @report.xml`): up to 20,000 tests and 50 MB. `routes/junitResults.ts` reads it (`parseJUnitResults` in `packages/core/src/ingestion/junitResults.ts`) and turns each `<testcase>` into a batch item, then records them as §3.1-3.2 do. The response is the batch response with each item's `test_name` (`classname.name`).

- **Verdicts:** `<failure>` and `<error>` are FAILED (an error also gets a note saying so), `<skipped>` is SKIPPED with its message as the note, anything else PASSED. Only the first outcome element counts; Surefire's `flakyFailure`/`rerunFailure` are ignored, so a test that passed on a rerun is PASSED.
- **Fields:** `time` (seconds) → `duration_ms`; a failure's `message` attribute (or the first line of its text) → `failure_message`; its text → `stack_trace`. A `time` that isn't a number, is negative, or is over about 24 days (2,147,483,647 ms, the column's limit; usually milliseconds written as seconds) leaves the result without a duration. NUL characters in the file are removed (§4.3).
- **Matching a test to a case:** `external_id` from a `tessick_id` property on the test, else a readable id in its name (`SHOP-101 …`, `[SHOP-101] …`); plus `by_path_title` with the suite a JUnit import would have created (`junitSuiteName`: the last part of a dotted `classname`, the file name without its test extensions for a path `classname` like `tests/checkout/payment.spec.ts` → `payment`, or the `<testsuite>` name when there's no `classname`) and the test's name as title. The batch tries the readable id first, then suite and title within the plan, then the project's case in the named suite, then a case of that title elsewhere in the plan, then one elsewhere in the project. So two files' tests with the same title each find their own case.
- **Query parameters:** `environment`; `ci_name`, `ci_run_id`, `ci_job_name`, `ci_url`, `commit_sha` (stored as `runner_info`); `all_or_nothing`.
- **Errors:** `400 INVALID_JUNIT` for an empty body, a file that isn't JUnit XML (no `<testsuite>`/`<testsuites>`), one without tests, or over 20,000 tests; `413` over 50 MB. Tests that match no case are refused per item (`CASE_NOT_FOUND`, 207).
- **With evidence:** sent as multipart/form-data, the report is the `file` part and other file parts are evidence (§5). A test attaches a file with `[[ATTACHMENT|path]]` in its `<system-out>`/`<system-err>` (the Jenkins and GitLab convention) or an `attachment` property; each file goes to its test's new result, matched by file name. The answer's `evidence` lists what was stored and what was refused (`NOT_ATTACHED`, or the file's own refusal).

### 3.4 Runs by Name (`POST /plans/{planId}/results/batch|junit?run_name=`)

One CI build is one run. Rather than looking the run up and creating it, CI names it: the plan's run with that name is used, and created if there is none (that needs `RUN_MANAGE`; using an existing run needs only `EXECUTE_RUN`). Concurrent requests creating the same run end up with one run (`INSERT … ON CONFLICT DO NOTHING` on the unique plan and name). The response adds `run: { id, name, created }`.

CI results never auto-close a run (runs executed in the web app do, RFC 01): a build may send several files, from parallel jobs or one per test class, or be re-run, and only the CI knows when it is done. `close_run=true` on any batch or JUnit upload closes the run after recording (needs `RUN_MANAGE`), and `run_status` says so. A locked or archived plan gets `422 PLAN_LOCKED` before any run is created, and a request with nothing to record (no results, or an unusable JUnit file) is refused without creating one.

### 3.5 Retries (`Idempotency-Key`)

A CI job that retries an upload after a timeout or a dropped connection would otherwise record every result twice. The result routes (`POST /runs/{runId}/results`, both `/results/batch` and both `/results/junit`) take an optional `Idempotency-Key` header, following the IETF httpapi draft (`services/idempotency.ts`):
- **A key** is up to 255 printable ASCII characters, plain or quoted (`"abc"` and `abc` are the same key). It belongs to its caller (a user or an API token), the project and the route, so another caller's request is never answered from it. Authentication and permission checks run first.
- **The first request** with a key holds it while it runs. A `2xx` answer is kept for 24 hours; any other answer frees the key, so a retry after fixing the problem runs.
- **The same request again** (same route ids, query string and body) gets the kept answer, with the same status and body plus `Idempotent-Replayed: true`. Nothing is recorded again, and no webhook or audit row repeats.
- **A different request with the key** is `422 IDEMPOTENCY_KEY_REUSED`. A script that reused one key for several files would otherwise lose their results. Use the build, its attempt and the file: `${{ github.run_id }}-${{ github.run_attempt }}-report.xml`.
- **The same request while the first is still running** is `409 IDEMPOTENCY_KEY_IN_USE` with `Retry-After: 2`.
- **A key held for over 10 minutes** means its request never finished (the server stopped); the next request with it runs. Its results may or may not have been saved.
- **Without the header**, nothing changes: a repeat records again, as before. MCP's `record_result` doesn't take a key.

---

## 4. Errors

Every error, from every route, is **RFC 7807 problem details** (`Content-Type: application/problem+json`; `sendError` in `apps/server/src/errors.ts`):

| Field | Meaning |
| :--- | :--- |
| `type` | `https://api.tessick.dev/errors/{code}` |
| `title` | The HTTP status text, e.g. `Unprocessable Entity` |
| `status` | The HTTP status |
| `code` | A machine-readable code (§4.2); defaults from the status, e.g. `NOT_FOUND` |
| `detail` | A message meant for people; the web app shows it as-is |
| `instance` | The request path |
| `timestamp` | When it happened |
| `invalid_params` | Optional: `[{ "name", "reason" }]`, one per problem field |
| others | Optional extension fields in snake_case, e.g. `required_permission`, `project_ids`, `request_id` |

Unexpected failures (database errors, bugs) answer `500 INTERNAL_ERROR` with a `request_id` that matches the server log; their details never reach the client. Unknown addresses answer `404 NOT_FOUND` in the same format. Three exceptions: `/mcp` answers in JSON-RPC, as the protocol requires; batch per-item results (§3.1) are data inside a normal response; and `GET /health` answers `503` with its own small status body when the database is down.

### 4.1 Closed Runs and Locked Plans

Results stay viewable and exportable forever, but nothing may be added to a closed run or a locked or archived plan:

```http
HTTP/1.1 422 Unprocessable Entity
Content-Type: application/problem+json

{
  "type": "https://api.tessick.dev/errors/RUN_CLOSED",
  "title": "Unprocessable Entity",
  "status": 422,
  "code": "RUN_CLOSED",
  "detail": "Test run (ID: 0191c4d0-9a9a-7000-8000-000000000099) is closed. Results can't be added to a closed run; reopen it first.",
  "instance": "/api/v1/runs/0191c4d0-9a9a-7000-8000-000000000099/results/batch",
  "invalid_params": [{ "name": "test_run_id", "reason": "the run is CLOSED" }],
  "timestamp": "2026-09-08T13:20:00Z"
}
```

A locked or archived plan answers the same way with `PLAN_LOCKED`, for results and for changing which cases are in it.

### 4.2 Error Codes

The codes a client is most likely to handle (the code is always in `code`; `detail` says what to do):

| Status | Codes |
| :--- | :--- |
| `400` | `CHECKSUM_MISMATCH`, `SIZE_MISMATCH`, `NOT_ATTACHED` (evidence, §5), `INVALID_REQUEST` (default), `INVALID_PARAMS` (reports, schedules), `INVALID_RESULT`, `INVALID_STEPS`, `INVALID_NAME`, `INVALID_FILTER`, `INVALID_FIELD_VALUE`, `INVALID_VALIDATION_PATTERN`, `PROJECTS_DIFFER`, `AMBIGUOUS_CASE_ID`, `INVALID_CURSOR`, `INVALID_JUNIT`, `INVALID_WEBHOOK_URL`, `SECRETS_KEY_REQUIRED`, `UNKNOWN_FIELD` (a bulk change naming a custom field that doesn't exist), `CAPABILITY_NOT_GRANTABLE`, `PASSWORD_POLICY_VIOLATION`, `CURRENT_PASSWORD_REQUIRED`, `PASSWORD_UNCHANGED`, `INVALID_ISSUE` (not a key for the project's tracker, nor an http(s) link; §5.1) |
| `401` | `UNAUTHORIZED` (no credential), `SESSION_ENDED` (signed out, expired, or signed by another server key), `INVALID_TOKEN` (not a Tessick token at all, or an API token that doesn't exist), `TOKEN_REVOKED`, `TOKEN_EXPIRED`, `TOKEN_ISSUER_INACTIVE`. Every 401 carries `WWW-Authenticate: Bearer realm="Tessick"`, with `error="invalid_token"` when a credential was sent and doesn't work. |
| `405` | `METHOD_NOT_ALLOWED`: an API address that exists, under another method; `Allow` lists the methods it takes |
| `403` | `FORBIDDEN` (with `required_permission`), `TOKEN_NOT_ALLOWED` (an API token on a route outside any project), `TOKEN_INTERFACE_NOT_ALLOWED` (an MCP-only token on the REST API, or a REST-only one on `/mcp`; with `token_interfaces`), `RESULT_OVERWRITE_NOT_PERMITTED`, `AUTO_CLOSE_NOT_YOURS`, `CAPABILITY_CEILING_EXCEEDED`, `PASSWORD_CHANGE_REQUIRED`, `CSRF_HEADER_MISSING`, `CURRENT_PASSWORD_INCORRECT`, and the Admin Panel guards `PERMISSION_CEILING`, `TARGET_OUTRANKS_ACTOR`, `ROLE_OUTRANKS_ACTOR` |
| `404` | `NOT_FOUND` (also what an API token gets for anything in another project), and in reports `PROJECT_NOT_FOUND`, `PLAN_NOT_FOUND`, `RUN_NOT_FOUND`, `CASE_NOT_FOUND`, `REPORT_NOT_FOUND` |
| `409` | "Still contains" on delete without `force`: `PROJECT_IN_USE`, `SUITE_IN_USE`, `CASE_IN_USE`, `PLAN_IN_USE`, `RUN_IN_USE`, `CUSTOM_FIELD_IN_USE`, `ROLE_IN_USE`, `CASE_HAS_RESULTS` (removing a case with results from a plan); also `LAST_ADMIN`, `LAST_RECIPIENT` (a report schedule's only recipient), `USER_EXISTS`, `ROLE_NAME_TAKEN`, `FIELD_NAME_TAKEN`, `WEBHOOK_LIMIT` (20 per project), `IDEMPOTENCY_KEY_IN_USE` (§3.5), a taken project prefix or run name; for evidence `NO_RESULT_TO_ATTACH`, `CASE_RETIRED`, `EVIDENCE_LIMIT`, `NOT_UPLOADED`, `UPLOAD_IN_PROGRESS` (§5); for issue links the same first two and `ISSUE_LINK_LIMIT` (§5.1) |
| `410` | `EVIDENCE_FILE_MISSING`: an evidence row whose file is gone from storage (e.g. a database restored without its files) |
| `413` | `IMPORT_TOO_LARGE`, `PAYLOAD_TOO_LARGE`, `EVIDENCE_TOO_LARGE` (with `limit_bytes`) |
| `415` | `EVIDENCE_TYPE_REFUSED`: a file that isn't an accepted image, video, log or trace (§5) |
| `416` | `RANGE_NOT_SATISFIABLE` (evidence content) |
| `422` | `RUN_CLOSED`, `PLAN_LOCKED`, `CASE_VERSION_LOCKED` (editing an approved version), `CASE_VERSION_NOT_APPROVED` (adding a draft to a plan), `CASE_REMOVED_FROM_PLAN`, `VERSION_NOT_DRAFT`, `VERSION_NOT_APPROVED`, `VERSION_NOT_DEPRECATED`, `VERSION_NOT_LATEST`, `REQUIRED_CUSTOM_FIELDS_MISSING`, `REQUIRED_FIELD_NEEDS_DEFAULT`, `WEBHOOK_DISABLED` (pinging or redelivering to a webhook that's turned off), `IDEMPOTENCY_KEY_REUSED` (§3.5) |
| `429` | `RATE_LIMITED`, `ACCOUNT_LOCKED`, `TOO_MANY_ATTEMPTS`, `IMPORT_BUSY` (with `Retry-After`) |
| `500` | `INTERNAL_ERROR` (with `request_id`) |

### 4.3 Values the Database Can't Store

Checked before anything is saved, so they're a `400 INVALID_REQUEST` naming the field rather than a database error:
- **NUL characters** (U+0000), which PostgreSQL text can't hold, in a path parameter, the query string or a JSON body: refused before the route runs (`storableInput.ts`). The result routes (`POST /runs/{runId}/results`, the JSON batches, the JUnit uploads), the import routes and `/mcp` remove them instead, since captured test output, other tools' files and what an agent read often carry one.
- **Lengths:** names and titles (projects, suites, cases, plans, runs, tokens, webhooks, report schedules, field labels and options) at most 255 characters; custom field names, usernames and role names 100; emails 255; a run's `release_date` 30; validation patterns 255. They're in the spec as `maxLength`.
- **Whole numbers:** durations, step numbers and positions at most 2,147,483,647 (the `integer` column). In a batch, an item over it is refused on its own (§3.1).
- **Suites** nest at most 27 levels deep (the materialized path is `varchar(1000)`).

Anything the database still refuses as data (too long, out of range, a bad character: SQLSTATE 22001, 22003, 22021, 22P02, 22007, 22008) answers `400 INVALID_REQUEST` with a plain message, and the server logs `unstorable_value` (without the value) so the missing check can be added.

---

## 5. Evidence (Attachments), Logs & Retention

**Evidence** is files for a case's execution in a run (decided with Elliot, 2026-11-09): screenshots, videos, logs and Playwright traces, one or more per executed case. It belongs to the case's execution (run + plan link) and records the result it was added with, so re-sent notes or a retry (new result rows) keep the case's evidence together. Results read through the API list theirs (`evidence` on RunResult).

**What's accepted,** recognised by contents alone (`packages/core/src/evidence/sniff.ts`), never by name or declared type:
- images: PNG, JPEG, GIF, WebP;
- videos: MP4 (by `ftyp` brand; not QuickTime) and WebM;
- logs: UTF-8 text without NUL characters, checked to the end of the file;
- Playwright trace `.zip` files.

Everything else is refused (`415 EVIDENCE_TYPE_REFUSED`): SVG, HTML, PDF, executables, other archives. A file is at most `EVIDENCE_MAX_FILE_MB` (200 MB by default; `413 EVIDENCE_TOO_LARGE` with `limit_bytes`), and an execution holds at most 50.

**Uploading** (`routes/evidence.ts`, `services/evidence.ts`):
- To a case's latest result in a run (`POST /runs/{runId}/cases/{caseId}/evidence`, or `?test_result_id=`), or to a given result (`POST /results/{resultId}/evidence`).
  - Send multipart/form-data file parts (a `description` field applies to the files after it; a `sha256` field to the next file), or the file as a raw body (`?filename=`, `X-Checksum-SHA256`).
- **CI, a whole run in one request:** `POST /runs/{runId}/evidence` with file parts named by case (`curl -F "SHOP-12=@login.png"`), or a JUnit report with the files its tests attach (§3.3).
- **Upload links,** for large files and AI agents: `POST /runs/{runId}/cases/{caseId}/evidence/uploads` with `filename`, `size_bytes` and `sha256` gives a single-use URL, valid 15 minutes, for that file only.
  - **With local storage,** it's `PUT /evidence-uploads/{token}` on Tessick (no sign-in: the link is the credential; its token never appears in logs), which stores the file and answers the evidence.
  - **With S3,** it's a presigned PUT to the bucket (S3 enforces the length and SHA-256), then `POST /evidence-uploads/{uploadId}/complete`, which checks the size and type and records it.
- **One answer for every upload:** `{ evidence: [...], refused: [...] }`.
  - 201 when all were stored; 200 when all were already there (the same SHA-256 on the same execution, so retries add nothing);
  - 207 when some were refused;
  - the refusal itself when all were.
- **Every upload is streamed through a spool** (`storage/spool.ts`): counted, hashed and sniffed before anything is stored, so a refused or cut-off upload leaves nothing.

**When and who** (decided with Elliot):
- **Adding** needs `EXECUTE_RUN` (API tokens with it qualify).
  - Allowed while the run is open, and for 24 hours after it closes (`test_runs.closed_at`) only by whoever recorded the result (`422 RUN_CLOSED` otherwise). A late addition is marked `after_close`.
  - Refused for a case with no result in the run (`409 NO_RESULT_TO_ATTACH`), or one that left the plan (`CASE_RETIRED`).
- **Reading** needs `SPEC_VIEW` or `EXECUTE_RUN`.
- **Deleting** (`DELETE /evidence/{evidenceId}`, for good) is for its uploader while the run is open, or anyone with `EXECUTE_OVERWRITE`.
- **Audit:** every addition writes an `EVIDENCE_ADDED` audit row and every deletion an `EVIDENCE_DELETED` one, with the file's name, size and SHA-256. The Security Audit Log (`GET /admin/audit-logs`) shows additions grouped by uploader, run and clock hour, so a CI build's hundreds of files are one entry (`grouped_count`, `first_created_at`, a summary as its `diff`); `?action=EVIDENCE_ADDED` lists each one. Deletions show one by one.

**Serving:** always through Tessick (`GET /evidence/{evidenceId}/content`), permissions checked on every read, so the web app shows images and videos with its sign-in cookie. The headers:
- `Content-Type` is the sniffed type, with `nosniff`;
- `Content-Security-Policy: default-src 'none'; sandbox`, so nothing in a file can run;
- `Cross-Origin-Resource-Policy: same-origin`;
- `Content-Disposition`: inline, or attachment for traces and `?download=1`, with an RFC 5987 name;
- `ETag` (the SHA-256) and `Cache-Control: private, immutable`;
- one byte range (206/416), so videos seek.

**Storage** (`apps/server/src/storage/`):
- **Providers:** a directory (`EVIDENCE_DIR`: files 0600 in 0700 directories) or S3-compatible storage (`EVIDENCE_STORAGE=s3`, `EVIDENCE_S3_*`: AWS S3, MinIO, R2), behind one `StorageProvider` interface.
- **S3** (`storage/s3.ts`, the AWS SDK):
  - every object is written with its SHA-256 (`x-amz-checksum-sha256`), so the bucket refuses a file changed on the way, and with server-side encryption when `EVIDENCE_S3_SSE` asks;
  - upload links are presigned PUTs for one object of an exact length and SHA-256, the checksum a signed header the client must send. The SDK's default CRC32 is turned off, since it would be signed into the URL for an empty body;
  - completing such an upload checks the object's size and type (a ranged read; a log to its end) and deletes it if refused;
  - reads still go through Tessick.
  - Credentials come from AWS's usual chain (environment, an IAM role).
  - Startup checks the bucket (HeadBucket).
- **The database keeps** each file's key (generated, never from input), sniffed type, size and SHA-256. A real database needs storage configured (deployment.md); startup checks it.
- **Deleting a file:** deleting an evidence row, by itself or with its result, run, plan case or project, queues its file (`storage_deletions`, filled by a trigger). The storage sweeper deletes queued files after the delete has committed, retries failures, and removes expired upload links with their files. A delete's warning (409 without `force`) names the evidence it would take.

**The web app** shows a case's evidence in the Execute pane (thumbnails, a viewer for images, videos, logs and traces), adds files picked, dropped or pasted, and opens a failure's files from the Reports run summary (`evidence_count`). A case's evidence list (`GET /runs/{runId}/cases/{caseId}/evidence`) answers `can_add` (allowed, or the code and reason an upload would be refused with) and each file's `can_delete`, from the upload's and delete's own checks.

**MCP:** `add_evidence`, `create_evidence_upload`, `complete_evidence_upload`, `list_evidence` and `get_evidence` (an image comes back as image content), through these routes as the caller ([reports_api_and_mcp.md](reports_api_and_mcp.md)).

**Not built:** a retention purge of old results and their evidence, and malware scanning of uploads (a file is only ever served as an inert image, video, text or download).

**Logs** (`notes`, `failure_message`, `stack_trace`) are stored in the database with each result, as before. **Audit logs** are append-only forever: database triggers reject UPDATE and DELETE (see RFC 04 §5).

### 5.1 Issue links (bug trackers)

Decided with Elliot, 2026-11-30: **links now, the trackers' APIs later.** A project names its issue tracker; testers link the bugs they file to a case's execution in a run, like evidence. Tessick stores keys and links only: no tracker credentials, and it never calls the tracker.

**The tracker** (`issue_trackers`, one per project; `routes/issueLinks.ts`; checked by `checkTracker` in `packages/core/src/issues`):
- `JIRA` (`url`, the site; optional `project_key`, and `project_id` + `issue_type_id` to fill in the create page), `GITHUB` (`url`, the repository), `GITLAB` (`url`, the project), `AZURE_DEVOPS` (`url`, the project; `work_item_type`, default Bug), or `CUSTOM` (`link_template` with `{id}`, optional `new_issue_template` with `{title}` and `{body}`, optional `name`).
- Addresses must be http(s) without a user name or password. `GET` needs `SPEC_VIEW` or `EXECUTE_RUN`; `PUT` and `DELETE` need `PROJECT_CREATE` (as editing a project) and write `ISSUE_TRACKER_CHANGED` to the Security Audit Log.

**Linking** (`issue_links`, migration 020):
- `POST /runs/{runId}/cases/{caseId}/issues` with `{ issue }`: a key in the tracker's form (`SHOP-12`, or `12` with a project key; `#12` or `acme/api#5` for GitHub and GitLab; `12` for Azure DevOps; any id without spaces for a custom tracker), or a link. The tracker's own links become its key; any other http(s) link is kept as itself, so links work with no tracker set. Other schemes are refused (`400 INVALID_ISSUE`).
- It attaches to the case's latest result in the run (or `test_result_id`), so it needs a result (`409 NO_RESULT_TO_ATTACH`) and a case still in the plan (`CASE_RETIRED`). A closed run still takes links: bugs are often filed later. The same issue again answers the one there (200, `duplicate: true`). At most 20 per execution (`ISSUE_LINK_LIMIT`).
- Needs `EXECUTE_RUN`. Removing a link (`DELETE /issue-links/{issueLinkId}`; the issue is untouched) is for whoever linked it, or anyone with `EXECUTE_OVERWRITE`. Links aren't audited; each row records who, how (`created_via`: UI, API, MCP or MIGRATION) and when.
- `GET /runs/{runId}/cases/{caseId}/issues` answers the links (each with `can_delete`), `earlier` (the case's issues in its other runs, latest 5, each once) and `can_add`.

**Where issues show:** each result's `issues` in the results API; `issues` on run_summary failures and case_history rows (and an `issues` CSV column); MCP's report tools, and `link_issue`.

**File a bug** (the web app): opens the tracker's new-issue page in a new tab, filled in where the tracker takes it (GitHub, GitLab, Jira with its ids, a custom template; Azure DevOps the title only), with the case, its steps, the run, the verdict and the tester's notes (`bugReport`, Markdown for GitHub and GitLab), cut to keep the address under 7,000 characters. The whole report is also copied to the clipboard, for trackers that ignore the address (Jira Cloud may). The tester then pastes the new key back.

**TestLink:** the database migration brings each project's tracker (from its config's `uriview`/`uribase` addresses only, never its credentials) and the executions' bug ids as links.

**Not built:** creating issues through the trackers' APIs and showing their titles or status (planned: a column for encrypted credentials on `issue_trackers`); issue keys from CI; a webhook event for links.

---

## 6. Extensible Multi-Format Ingestion & Migration Engine

Importing existing test repositories into Tessick supports five formats through one pipeline: preview (dry run), then execute. The import wizard in the web app (`ImportWizardModal.tsx`) walks through Upload → Field Mapping → Duplicates → Confirm → Results. A TestLink test plan export isn't test cases: it has routes of its own and goes Upload → Test Plan → Results (§6.6).

```
+-----------------------------------------------------------------------------------+
|  TestLink XML | JUnit XML | Tessick JSON | CSV | TestRail CSV (explicit only)     |
+----------------------------------------+------------------------------------------+
                                         v
+-----------------------------------------------------------------------------------+
|        Parsers (packages/core/src/ingestion), one IFileParser per format          |
+----------------------------------------+------------------------------------------+
                                         v
+-----------------------------------------------------------------------------------+
|  POST /projects/{id}/imports/dry-run: counts, warnings, unmapped custom fields     |
|  (with inferred types and distinct values), hierarchy preview. Writes nothing.    |
+----------------------------------------+------------------------------------------+
                                         v  (user chooses field mappings + duplicate action)
+-----------------------------------------------------------------------------------+
|  POST /projects/{id}/imports/execute: the same file again, in one transaction     |
+-----------------------------------------------------------------------------------+
```

### 6.1 Parser Interface
Each format implements `IFileParser` (`packages/core/src/ingestion/types.ts`); a new format is a new parser, without changing the import routes.

```typescript
export interface IFileParser {
  formatId: 'TESTLINK_XML' | 'NATIVE_JSON' | 'STANDARD_CSV' | 'JUNIT_XML' | 'TESTRAIL_CSV';
  canHandle(fileHeader: Buffer, filename: string): boolean;
  parseStream(
    inputStream: Readable | ReadableStream | AsyncIterable<Buffer | string>,
    options?: ParseOptions
  ): AsyncIterable<ParsedSuite>;
}
```

`ParsedSuite` holds `name`, `details`, `node_order`, `sub_suites` and `test_cases`. Each `ParsedCase` has `external_id`, `title`, `summary`, `preconditions`, `importance`, `execution_type`, `steps`, a flat `custom_fields` string map, and any parser warnings.

**Auto-detection** sniffs the first bytes, checking JUnit XML before TestLink XML: both use `<testsuite>`, but JUnit has `tests=`/`classname=` attributes. TestRail CSV is never auto-detected; it has to be chosen explicitly. A file whose first element is `<testplan>` (TestLink's test plan export) is refused by the TestLink XML parser with `400 TESTLINK_PLAN_FILE`, rather than read as cases to update; the wizard then switches to the plan import (§6.6).

### 6.2 Format Mappings

#### TestLink XML

| TestLink XML Element | Tessick Field | Rules |
| :--- | :--- | :--- |
| `<testsuite name="...">` | Suite name | Nesting preserved, at most 27 levels deep (deeper refuses the import). Over 255 characters is cut. |
| A nameless top-level `<testsuite>` | (the project) | TestLink's export of a whole project wraps its suites in one. Its suites become top-level suites. |
| `<testcases>`, or a case outside any suite | Suite `Imported cases` | TestLink's export of single cases. The cases go into one top-level suite named `Imported cases`, each with a `CASE_OUTSIDE_SUITE` warning. |
| `<details>` | Suite details | |
| `<testcase name="...">` | Case title | Over 255 characters is trimmed, with a `TITLE_TRUNCATED` warning. |
| `<externalid>` | Case external id | TestLink exports the number alone (`331`); it becomes `<project prefix>-331`. Kept if free in the project; otherwise the next free `PREFIX-n` (§6.4). An id over 100 characters is dropped, with a `CASE_ID_TOO_LONG` warning. |
| `<summary>`, `<preconditions>` | Version summary / preconditions | HTML cleaned to plain text (`cleanHtmlText`): the source's own line breaks and indents collapse to spaces, as in HTML; `<br>` and `</p>` become line breaks; list items become `- item` or `1. item` lines; a table row becomes one line of cells joined by ` \| `; other tags are removed; and every HTML entity decoded once (`&mdash;`, `&#8212;`, `&rsquo;`, ...; `&nbsp;` becomes a space; an unknown one stays as written). Step actions, expected results and suite details are cleaned the same way. |
| `<importance>` | Case priority | `1` → LOW, `2` → MEDIUM, `3` → HIGH (a priority name also works). |
| `<execution_type>` | Execution type | `1` → MANUAL, `2` → AUTOMATED. |
| `<status>`, `<active>` | The version's status | As the migration maps them (`versionStatusFromTestLink`): final (`7`) → APPROVED, obsolete (`5`) or `active` `0` → DEPRECATED, any other status → DRAFT. A case with neither is APPROVED, as are every other format's cases. Decided with Elliot, 2026-11-18. |
| `<steps><step>` | Steps | `<step_number>`, `<actions>`, `<expectedresults>`, cleaned like the summary. |
| `<custom_fields><custom_field>` | Custom fields | `<name>` → column, `<value>` → value; mapped in the wizard (§6.4). |

#### Other formats

Priorities, in every format: `CRITICAL`, `HIGH`, `MEDIUM` or `LOW` in any letter case, or `1`-`4` (LOW to CRITICAL); anything else gets the import's default (MEDIUM).

- **Tessick JSON:** suites with `test_cases` (`title`, `external_id`, `summary`, `preconditions`, `importance`, `execution_type`, `steps`, `custom_fields`). It also reads Tessick's own JSON export (suites with `cases`, `priority`, the content in `version`, `custom_field_values`), so an export re-imports with every case, priority, step and custom-field value (multi-select values joined with commas).
- **CSV:** a header row with columns matched by name, case-insensitively: `Suite Path`, `External ID`, `Title`, `Summary`, `Preconditions`, `Importance` (or `Priority`), `Execution Type`, `Step Number`, `Action`, `Expected Result`. Other columns become custom fields; the CSV export writes them as `cf_<name>`. One row per step, with the case's fields repeated. A CSV definitions export re-imports through this parser. Known limits:
  - A custom field whose name contains a built-in column's word (`title`, `suite`, `action`, `result`...) is read as that column.
- **JUnit XML:** suites nest by the test's `classname` (`packages/core/src/ingestion/junitClassname.ts`), under a suite per `<testsuite>`:
  - A dotted classname nests by its parts: `com.acme.LoginTest` → com › acme › LoginTest.
  - A classname with `/` or `\` is a file path (Playwright, Vitest, some Jest and pytest setups): its folders are nested suites and the file, without its source extension and test markers (`.ts`, `.py`, ... then `.spec`, `.test`, `.e2e`, `.cy`, ...), is the innermost suite holding the tests. `condor\end-user\01_Dashboard.spec.ts` → condor › end-user › 01_Dashboard. `.`/`..` parts and a drive letter are left out.
  - A `<testsuite>` named after the same file as its tests' classname (Playwright and Vitest write one per file) adds no level of its own. Path trees are merged across the whole file, so files sharing folders give one tree.
  - Status, duration and failure message arrive as the custom fields `junit_status`, `junit_duration_seconds` and `junit_failure_message`. They're case fields, not results; send results through the batch API instead.
- **TestRail CSV:** TestRail's case export, in any of its step layouts:
  - one row per case, with a `Steps` (or `Step`) column and an `Expected Result` column, each holding several steps as a numbered list or one per line (in a numbered list, unnumbered lines join the step above);
  - one row per case with indexed columns, `Steps (Step 1)`, `Steps (Expected Result 1)`, ...;
  - one row per step: rows with no `ID` or `Title` add a step to the case above.

  `Section` ("Parent > Child") becomes the suite tree; `Priority` maps onto Tessick's four (`Critical` → CRITICAL); a `Type` of "Automated" makes the case AUTOMATED. Other columns (`Type`, `Estimate`, ...) become custom fields, named readably by default ("Type"). When a case has more or fewer expected-result lines than steps, the expected results go on its last step, with a `STEP_EXPECTED_MISALIGNED` warning.

### 6.3 File Size & Memory

Not built as designed: the original plan was to stream 100 MB+ TestLink exports in bounded memory, with progress events. Today the route holds the uploaded file and its parsed tree in memory (it parses once for the preview and again for the import), so it enforces limits instead:
- At most **50 MB** per file, sent as `multipart/form-data`. A JSON body carrying the file as base64 is limited to 5 MB.
- At most **2 imports at a time** per server (`429 IMPORT_BUSY`).
- No progress events; the request returns when the import finishes.

### 6.4 Field Mapping & Duplicates

#### Custom fields
The dry run lists every column that isn't an existing custom field, with:
- an inferred type: CHECKBOX, NUMBER, DATE, or TEXT (the fallback); select types are never guessed;
- sample values;
- the column's distinct values (up to 200).

The user picks an action for each:
- `DROP`: ignore the column.
- `AUTO_CREATE`: create a new custom field for this project (TEXT, NUMBER, CHECKBOX, DATE, SINGLE_SELECT or MULTI_SELECT). A select field's options are every distinct value in the file; multi-select splits values on commas. In the Admin Panel's Custom Fields tab it can then be edited, deleted, or given more projects.
- `ROUTE_TO_EXISTING`: put the values into an existing global or project custom field.

Values are validated like any other custom-field value. A value that doesn't fit is skipped and reported (`skipped_custom_field_value_warnings`) without failing the import. A NUMBER field keeps the first number in a value and drops the text around it ("Sprint 34" → 34; a minus counts only at the start or after a space); a value with no number is skipped (`No number in "…"`). A CHECKBOX field reads "yes", "true" and "1" as ticked and "no", "false" and "0" as not (any case; TestLink exports its checkboxes as "Yes"/"No"); anything else is skipped (`Not yes or no: "…"`).

**Case ids**, in every format: an id that is a number, or a prefix, a dash and a number (`331`, `CON-331`, `OLD-331`), becomes the project's prefix and that number (`CON-331`). Other ids (TestRail's `C501`) are kept as written. Duplicates are matched on the rewritten id, and cases created later continue from the highest number.

```json
{
  "field_mappings": [
    { "incoming_key": "cf_jira_key", "action": "ROUTE_TO_EXISTING", "target_field_id": "..." },
    { "incoming_key": "automationStatus", "action": "AUTO_CREATE", "field_name": "Automation Status", "field_type": "SINGLE_SELECT" }
  ],
  "duplicate_resolution": { "default_action": "VERSION_UP" }
}
```

#### Duplicates
A case counts as a duplicate when its external id matches a case in the project. A case with no id in the file (a CSV row without one, say) is a duplicate when its title matches a case in the same suite. A case with an id is never matched by title: TestLink allows two cases with one title in a suite, and an import must keep both. Actions:
- `VERSION_UP` (default): add a new version to the existing case, keeping its results.
- `OVERWRITE`: replace the latest version's content.
- `CREATE_NEW`: create a separate case titled `<title> (Copy)`, with a fresh external id.
- `SKIP`: leave the existing case alone.

The API also accepts per-case `overrides` by external id or title; the wizard only sets the default. `apply_to_all_future_duplicates` is accepted but has no effect.

#### External ids
New cases keep the file's id unless it's taken; otherwise they get the next free `PREFIX-n`, assigned under a per-project lock so concurrent imports and case creation never collide.

### 6.5 Dry Run & Execute

`POST /api/v1/projects/{projectId}/imports/dry-run` and `.../imports/execute` take the same `multipart/form-data` request (the project is the one in the address):
- `file`;
- `format` (leave it out to detect the format automatically);
- `configuration`: JSON with the field mappings and duplicate resolution.

Both need `IMPORT_DATA` in the project. An API token may only import into its own project.

The dry run writes nothing and returns:
- `dry_run_summary`: suites and cases detected, to create, to version up, to overwrite, skipped, unmapped fields, warnings;
- `warnings`: e.g. `TITLE_TRUNCATED`, `EMPTY_STEPS`, `CASE_ID_TOO_LONG` and parser warnings;
- `unmapped_custom_fields`;
- `hierarchy_preview`.

Execute runs the whole import in one transaction, writes an `IMPORT_EXECUTED` audit row, and returns the counts. There's no server-side session or ticket: the client sends the file again.

### 6.6 TestLink Test Plans

TestLink exports a test plan's linked test cases as its own file (Test Plan Management → the plan's export icon, `linkedItems_<plan>.xml`). `packages/core/src/ingestion/testlinkPlanXml.ts` reads it:

| Element | Tessick | Rules |
| :--- | :--- | :--- |
| `<testplan><name>` | The plan's name | The default name of a new plan. |
| `<platforms><platform><name>`, `<link><platform><name>` | (the TestLink-compatible API's platforms) | Tessick has no platforms: a case on several platforms is added once, and the platforms are linked to the plan (`compat_plan_platforms`) so TestLink clients can record results per platform. |
| `<link><testcase><externalid>` | The case | The number alone, found in the project as `PREFIX-n`, as the test case import numbers it. |
| `<testcase><name>` | (checked) | `title_differs` when the case's title in Tessick isn't this name. |
| `<testcase><version>` | (shown only) | Tessick pins the case's current approved version; TestLink's version numbers aren't kept by the XML import. |
| `<execution_order>` | The order cases are added | Then the file's order; the plan's positions follow it. |

`POST /api/v1/projects/{projectId}/imports/testlink-plan/dry-run` and `.../execute` take the file as the other imports do (multipart `file`, or JSON `file_content`), with `configuration` `{ plan_name?, test_plan_id?, approve_drafts? }`. They need `IMPORT_DATA` and `PLAN_MANAGE`, and `SPEC_APPROVE` to approve drafts (`services/testlinkPlanImport.ts`):
- **Dry run:** each case's `state`, READY (approved), DRAFT, DEPRECATED, NOT_FOUND or, with `test_plan_id`, ALREADY_IN_PLAN, plus counts, warnings (`OTHER_PROJECT_LIKELY` when most cases are missing or titled differently) and `matching_plans`, the project's plans with the file's plan name.
- **Execute:** creates the plan (`plan_name`, or the file's) or uses `test_plan_id` (an ACTIVE plan; otherwise `422 PLAN_LOCKED`); with `approve_drafts`, approves each DRAFT case; then adds the cases in order. Each step goes through the ordinary route as the caller (`innerRequest`, as bulk changes do), so the plan rules hold: only approved cases, pinned at their latest version; each change writes its own audit row. Like a bulk change, it isn't one transaction: `items` gives each case's `outcome` (ADDED, ALREADY_IN_PLAN, SKIPPED, FAILED). It then writes an `IMPORT_EXECUTED` audit row for the plan and sends `import.completed` with format `TESTLINK_PLAN_XML`.

---

## 7. Authentication, Rate Limiting & Webhooks

### 7.1 Authentication
Every API request needs a credential (RFC 04 §4 has the details):
- **Machine API tokens** (`Authorization: Bearer tk_ci_...`), for CI and agents. Each is created per project in Admin Panel → API Tokens, with chosen capabilities, and is bound to that project and capped by its issuer's current permissions. Tokens can't use the admin routes or hold system-wide permissions (RFC 04 §4.2).
- **Sign-in tokens:** `POST /api/v1/auth/login` returns a JWT for scripts, with `expires_at` (7 days at most) and `idle_timeout_seconds` (it ends sooner after 8 hours unused). The web app uses an HttpOnly session cookie instead, plus a `X-Tessick-Client: web` header on changes.

- **Single sign-on** (OpenID Connect) ends in the same session cookie as a password sign-in (RFC 04 §4.1); settings at `GET/PUT /admin/sso-settings` and `POST /admin/sso-settings/test` (SYSTEM_ADMIN).
- **TestLink API keys**, one per user, only for the TestLink-compatible API under `/lib/api/rest/{v1,v2,custom}` (§7.4, RFC 04 §4.4).

There are no personal access tokens or separate runner-token types; a token's capabilities decide what it can do. The built-in Automation Service role's set (`SPEC_VIEW`, `RUN_MANAGE`, `EXECUTE_RUN`) suits CI.

---

### 7.2 Rate Limiting Policies & Response Headers
Limits are generous on purpose -- CI runners, scripts and MCP agents make many more calls than people -- and exist to stop runaway loops and abuse. Each is a **token bucket** per caller: the whole allowance can be used at once, and it refills evenly over the window. The counts are kept in memory per server process (`apps/server/src/services/rateLimits.ts`).

- **Rate Limits:**
  - Every request made with a machine API token (REST, `/runs/{id}/results/batch`, `/mcp`): **1,200 requests per minute per token**; every request made with a sign-in (the web app, a script's login token): **1,200 per minute per user**. Requests a bulk change or MCP tool makes for its caller don't count again. A batch request can carry up to 5,000 results and a JUnit file up to 20,000 tests, each up to 50 MB (`/mcp` 8 MB, other requests 1 MB; a `413 PAYLOAD_TOO_LARGE` gives `limit_bytes`).
  - Exports (`.../exports/definitions`, `.../exports/results`): **120 per hour per user or token**.
  - Sending report emails (`.../report-emails` without `preview`, `/report-schedules/{id}/send-now`, `/admin/email-settings/test`): **60 per hour per user or token**.
- **HTTP 429 Too Many Requests Payload:**
```http
HTTP/1.1 429 Too Many Requests
Retry-After: 30
Content-Type: application/problem+json

{
  "type": "https://api.tessick.dev/errors/RATE_LIMITED",
  "title": "Too Many Requests",
  "status": 429,
  "code": "RATE_LIMITED",
  "detail": "Too many requests with this API token: the limit is 1200 per minute. Try again in 1 second.",
  "instance": "/api/v1/runs/0191c4d0-9a9a-7000-8000-000000000099/results/batch",
  "timestamp": "2026-09-08T13:20:00Z"
}
```

---

### 7.3 Webhooks

A project's webhooks send its events to other systems as they happen (`apps/server/src/routes/webhooks.ts`, delivery in `services/webhooks.ts`). Managing them needs `WEBHOOK_MANAGE` in the project, which API tokens can never hold: a webhook sends project data to any address. Admin and Test Lead have it by default.

**Events** (`WEBHOOK_EVENTS` in `packages/core/src/webhooks/`; `GET /api/v1/webhook-events` lists them). Each webhook subscribes to some:

| Event | When | `data` |
| :--- | :--- | :--- |
| `run.created` | A run was created: in the web app, through the API, or by CI naming a new run (§3.4) | `run`, `plan` |
| `run.closed` | A run was closed by a person, by CI (`close_run=true`), or automatically (`closed_by`: `person`, `ci`, `auto`) | `run`, `plan`, `closed_by`, `summary`: counts, `pass_rate`, `compared_to` and `new_failures`/`fixed`/`still_failing` against the plan's previous run, up to 20 `failures` with their messages |
| `results.recorded` | A request recorded results: one result from the web app, or a whole CI batch or JUnit file | `run`, `plan`, `source` (UI/API), `recorded`, `counts` by verdict, `failed_count`, up to 20 `failures` |
| `results.failed` | The same, when at least one result is FAILED or BLOCKED | the same |
| `test_case.created` | A case was created (not by an import) | `test_case`, `version`, `via` (`mcp` for an AI agent) |
| `test_case.approved` / `deprecated` / `restored` | A version was approved, or the case deprecated or restored | `test_case`, `version` |
| `import.completed` | An import finished | `format`, its counts |
| `ping` | "Send test" (`POST /webhooks/{id}/ping`), whatever the subscriptions | `webhook` |

**Envelope.** A `json` webhook receives the envelope itself. A `slack` webhook receives a Slack-style message rendered from it (`{ text, blocks }`, which Slack, Mattermost, Rocket.Chat and Discord's `/slack` URLs show; test content is escaped, so it can't mention `@channel`). A `teams` webhook receives a Microsoft Teams message (`{ type: "message", attachments: [an Adaptive Card 1.4] }`) for a Teams *Workflows* webhook (the old Office 365 connectors are retired); test content goes only into `TextRun`s, which Teams shows as plain text, so it can't add links or formatting:

```json
{
  "id": "e7c1…",
  "event": "run.closed",
  "created_at": "2026-10-12T10:00:00.000Z",
  "project": { "id": "…", "name": "Shop", "prefix": "SHOP" },
  "actor": { "type": "SERVICE_ACCOUNT", "name": "ci (API token)" },
  "url": "https://tessick.example.com/#/reports/run?project=…&plan=…&run=…",
  "data": { "run": { "id": "…", "name": "CI build 42", "status": "CLOSED" }, "plan": { "id": "…", "name": "Release" }, "closed_by": "ci", "summary": { "total": 120, "passed": 117, "failed": 3, "pass_rate": 0.975, "new_failures": 1, "failures": [ … ] } }
}
```

`id` is the event's: the same for every webhook, retry and redelivery, so receivers can drop duplicates. `url` links into the web app when the server's public URL is set (Admin Panel → Email); `actor.type` is `SYSTEM` for automatic closes.

**Signing.** Every delivery is a `POST` with `Content-Type: application/json`, `User-Agent: Tessick-Webhooks/1`, `X-Tessick-Event`, `X-Tessick-Event-Id`, `X-Tessick-Delivery` and:
- `X-Signature-Timestamp`: Unix seconds;
- `X-Signature-SHA256`: the hex HMAC-SHA256 of `{timestamp}.{body}` with the webhook's secret (`whsec_…`, shown once when created or rotated, stored encrypted with `SECRETS_KEY`).

A receiver recomputes the signature over the raw body, compares in constant time, and rejects timestamps more than a few minutes old. For checking an implementation: secret `whsec_example`, timestamp `1760000000` and body `{"event":"ping"}` give `1d37f6891520fb7adc41c64e4abdedd5493ba5989b8bdb31a64f4da1462fdceb`.

**Delivery and retries.** Events are queued in `webhook_deliveries` (an outbox) right after the change commits, and sent at once.
- **Success:** a 2xx answer within 10 s. Redirects aren't followed (a 3xx is a failure).
- **Retries:** after 1 min, 5 min, 30 min, 2 h and 8 h, then the delivery is `FAILED`. An address the rules refuse when connecting (it resolves to a local address) fails at once instead, with "Not retried: change the webhook's address".
- **Pausing:** a webhook whose every attempt has failed for 3 days (at least 10 attempts) is turned off automatically: `paused_at` and `pause_reason` (with the last error) are set, a `WEBHOOK_AUTO_PAUSED` row goes to the Security Audit Log, and its waiting deliveries end as `FAILED`. Each webhook also shows `failing_since` and `consecutive_failures`; a success resets them. Turning it back on (`PATCH` with `enabled: true`) clears the pause.
- **Workers:** deliveries are claimed with a compare-and-set lease, so several server instances never send one twice. Each webhook has one sender at a time per process, sending in order; a receiver that can't be reached holds up only its own webhook.
- **Order:** not guaranteed across retries. Delivery is at least once.
- **The delivery log:** `GET /webhooks/{id}/deliveries` (paged) and `GET /webhook-deliveries/{id}` (payload and the start of the answer), kept 30 days. `POST /webhook-deliveries/{id}/redeliver` sends one again.

**Addresses.** `http(s)` only, no user name or password in the URL. Public and private-network addresses are allowed (a self-hosted Jenkins or Jira), but loopback, unspecified, link-local (cloud metadata at 169.254.169.254) and multicast addresses are refused: when saving, for literal addresses and `localhost`, and on every connection after DNS, so a name can't later resolve to one. `WEBHOOK_ALLOW_LOCAL=true` lifts this, for a receiver on the same machine (`npm run dev` sets it).

### 7.4 TestLink-compatible API

Tessick also serves Dave's TestLink REST API (v1, v2 and custom), so clients written for TestLink work with only the host changed. It's a translation layer in `apps/server/src/testlinkCompat/`, outside this RFC's conventions on purpose:
- **Paths:** TestLink's own, under `/lib/api/rest/v1`, `/v2` and `/custom`, each version with the routes TestLink's has.
- **Authentication:** a user's TestLink API key, as the `APIKEY` header or the HTTP Basic user name (v1: Basic only). It isn't accepted on `/api` or `/mcp`.
- **Answers:** TestLink's envelope (`{status: "ok"|"ko", message, ...}`), never problem details, with the HTTP codes Dave's spec documents for each route (other refusals are 200, as TestLink's PHP answers them); an authentication failure is `400 "authentication error"`, as in TestLink.
- **Ids:** TestLink's numeric ids, kept beside Tessick's UUIDs (`compat_ids`).
- **Writes** go through the routes in §2 as the key's user (an inner request, `via: 'testlink'`), so permissions, validation, audit rows and webhooks are the same.
- These routes aren't in Tessick's OpenAPI spec; Dave's `openapi.yaml` documents them.

The details, the model mapping, the phases and what can't be exact are in [testlink_compat_api.md](testlink_compat_api.md).

---

## 8. System Workflows

### 8.1 CI Results

```mermaid
sequenceDiagram
    autonumber
    participant CI as CI Runner
    participant API as Tessick API
    participant DB as PostgreSQL

    CI->>API: POST /api/v1/runs/{runId}/results/batch or /results/junit (Bearer tk_ci_...)
    API->>API: Authenticate token, check project binding, rate limit, EXECUTE_RUN
    alt Run closed or plan locked
        API-->>CI: 422 (RUN_CLOSED / PLAN_LOCKED)
    else
        API->>API: Validate every item
        API->>DB: Load the plan's cases and steps (bulk)
        API->>API: Resolve identifiers, overwrite rule, steps
        API->>DB: One transaction: auto-links, results, step results, audit row
        API->>DB: Close the run if close_run=true (CI results never auto-close it)
        API-->>CI: 201, or 207 with per-item results when some were refused
    end
```

### 8.2 Import

```mermaid
sequenceDiagram
    autonumber
    participant UI as Import wizard
    participant API as Tessick API
    participant DB as PostgreSQL

    UI->>API: POST /api/v1/projects/{id}/imports/dry-run (multipart: file, format, configuration)
    API->>API: Parse, detect unmapped fields and duplicates
    API-->>UI: Summary, warnings, unmapped fields (types, values), preview
    UI->>UI: User maps fields and picks the duplicate action
    UI->>API: POST /api/v1/projects/{id}/imports/execute (same file + configuration)
    API->>DB: One transaction: suites, cases, versions, steps, custom fields and values, audit row
    API-->>UI: Counts and any skipped custom-field values
```

---

## 9. Summary

| Area | Design | Status |
| :--- | :--- | :--- |
| **REST conventions** | Resource naming, verbs, status codes, one id name each (§1-2) | Built (2026-10-12). OpenAPI spec at `/docs/json` for every route; no paging yet ([api_roadmap.md](api_roadmap.md) steps 3-4). |
| **CI results** | Batch endpoint with all-or-nothing mode (§3) | Built: up to 5,000 results and 50 MB per request, one transaction. |
| **Errors** | Problem details for every error, with a code registry (§4) | Built. |
| **TestLink-compatible API** | Dave's TestLink REST API, answered as TestLink does (§7.4) | Phases 1 to 5 of 6 built: every route of Dave's API, with the query layer, metrics and the SWAG file, and the migration from TestLink's database ([testlink_compat_api.md](testlink_compat_api.md)). Still to come: the parity check. |
| **Closed runs, locked plans** | Writes rejected with HTTP 422 `RUN_CLOSED` / `PLAN_LOCKED` (§4.1) | Built. |
| **Evidence (attachments)** | Images, videos, logs and traces per case execution; local or S3 storage; upload links (§5) | Built. Retention purge: not built. Audit logs append-only forever: built. |
| **Import formats** | Parser interface; TestLink XML, JSON, CSV (§6.1-6.2) | Built, plus JUnit XML and TestRail CSV. |
| **Large files** | Streaming 100 MB+ in bounded memory (§6.3) | Not built: 50 MB cap, held in memory. |
| **Field mapping and duplicates** | Drop / auto-create / map; create / overwrite / version up / skip (§6.4) | Built; per-case duplicate choices are API-only. |
| **Dry run** | `POST /projects/{id}/imports/dry-run` preview before import (§6.5) | Built. |
| **Auth and rate limits** | Bearer tokens, 429 with `Retry-After` (§7.1-7.2) | Built (RFC 04). |
| **Webhooks** | HMAC-SHA256 signed events (§7.3) | Built (2026-10-12): 9 events, JSON or Slack format, retries, delivery log. |
