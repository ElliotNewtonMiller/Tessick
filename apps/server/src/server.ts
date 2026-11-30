import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import {
  createDbClient,
  migrateToLatest,
  seedCoreLoopData,
  seedRbacRegistry,
  seedDevFixtures,
  type Database,
} from '@tessick/db';
import type { Kysely } from 'kysely';
import { registerIngestionRoutes, IMPORT_FIELD_LIMIT_BYTES, IMPORT_MAX_FILE_BYTES } from './routes/ingestion.js';
import { registerBatchExecutionRoutes } from './routes/batchExecution.js';
import { registerJUnitResultRoutes } from './routes/junitResults.js';
import { registerBulkChangeRoutes } from './routes/bulkChanges.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerResultRoutes } from './routes/results.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerSsoRoutes } from './routes/sso.js';
import { loadSsoSettings, ssoReady } from './services/sso.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerTestPlanCaseRoutes } from './routes/testPlanCases.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerCustomFieldRoutes } from './routes/customFields.js';
import { registerSpecEditingRoutes } from './routes/specEditing.js';
import { registerApiTokenRoutes } from './routes/apiTokens.js';
import { registerExportRoutes } from './routes/exports.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerCaseSearchRoutes } from './routes/caseSearch.js';
import { registerMcpRoutes } from './mcp/mcpServer.js';
import { INTERNAL_ERROR_MESSAGE, logServerError, sendError } from './errors.js';
import { registerReportEmailRoutes } from './routes/reportEmail.js';
import { registerEmailAdminRoutes } from './routes/emailAdmin.js';
import { createRateLimits } from './services/rateLimits.js';
import { runDueSchedules } from './services/reportEmailService.js';
import { resolveDatabaseConfig, resolveInitialAdminPassword, resolveCorsOrigins, resolveSecretsKey, resolveWebDistDir, resolveJwtSecret, resolveLogLevel, resolveWebhookAllowLocal, resolveEvidenceConfig, resolveDemoMode, DEMO_ADMIN_PASSWORD, DEFAULT_EVIDENCE_MAX_FILE_MB, ConfigError } from './config.js';
import { loggerOptions, registerRequestLogging, registerHttpsOnHttpHint, registerHealthRoute } from './observability.js';
import { registerWebApp } from './webApp.js';
import { registerSecurityHeaders } from './securityHeaders.js';
import { registerNulGuard, unstorableValueMessage } from './storableInput.js';
import { sendUnknownAddress } from './unknownAddress.js';
import { registerTestLinkCompat } from './testlinkCompat/index.js';
import { registerOpenApi, validationProblem } from './openapi/index.js';
import { setSecretBox } from './services/secrets.js';
import { configureWebhooks, runDueWebhookDeliveries } from './services/webhooks.js';
import { purgeExpiredIdempotencyKeys } from './services/idempotency.js';
import { encryptStoredSmtpPassword } from './services/mailer.js';
import { UserRepository } from '@tessick/db';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage, type StorageProvider } from './storage/index.js';
import { registerEvidenceRoutes } from './routes/evidence.js';
import { registerIssueLinkRoutes } from './routes/issueLinks.js';
import { runStorageSweep } from './services/storageSweeper.js';
import { registerInstanceRoute } from './routes/instance.js';
import { loadDemoProject, demoBanner } from './demo/demoMode.js';
import { ensurePublicDemoAccount, PUBLIC_DEMO_USERNAME, PUBLIC_DEMO_PASSWORD } from './demo/publicDemo.js';
import type { ReportDemo } from './demo/reportDemo.js';

// Tessick only targets Postgres-compatible SQL. With no connectionString this routes to an
// ephemeral, zero-config PGlite (WASM Postgres) instance -- no server, no native bindings,
// works identically on every machine; tests rely on that. Pass a real connectionString to
// connect to a real Postgres server. The startup code at the bottom of this file decides which
// from DATABASE_URL, and never falls back to the in-memory database silently (config.ts).
export async function createServer(
  connectionString?: string,
  options: {
    db?: Kysely<Database>;
    webDistDir?: string | null;
    logStream?: NodeJS.WritableStream;
    checkResponses?: boolean;
    /** Tests: let webhooks reach local receivers, and send deliveries only when told to (runDueWebhookDeliveries). */
    webhooks?: { allowLocal?: boolean; deliverImmediately?: boolean; timeoutMs?: number };
    /** Tests: the evidence storage (instead of EVIDENCE_* configuration), its size limit, and a clock. */
    evidence?: { storage?: StorageProvider; maxFileBytes?: number; now?: () => Date };
  } = {}
) {
  // TRUST_PROXY=true behind a reverse proxy, so request.ip (used by the sign-in limits) is the
  // real client address rather than the proxy's.
  // Logging: one JSON line per request on stdout at LOG_LEVEL (observability.ts). Tests pass
  // `logStream` to read the log.
  const app = Fastify({ ...loggerOptions(resolveLogLevel(), options.logStream), trustProxy: process.env.TRUST_PROXY === 'true' });
  registerRequestLogging(app);
  // A client sent to https:// on this plain-HTTP port gets a clear hint in the log.
  registerHttpsOnHttpHint(app);
  // Browser security headers (Content-Security-Policy, no framing, HSTS over HTTPS) on every reply.
  registerSecurityHeaders(app);
  // NUL characters, which PostgreSQL text can't hold: refused, or removed from CI results and imports.
  registerNulGuard(app);
  // Per-process rate limits for API tokens, exports and report emails (services/rateLimits.ts).
  app.decorate('rateLimits', createRateLimits());
  // Evidence storage (storage/; EVIDENCE_* in config.ts), checked now so a directory Tessick
  // can't write to, or a bucket it can't reach, stops startup rather than the first upload.
  const evidenceConfig = options.evidence?.storage ? undefined : resolveEvidenceConfig({ inMemory: !connectionString });
  const evidenceStorage = options.evidence?.storage
    ? { storage: options.evidence.storage, spoolDir: join(tmpdir(), 'tessick-evidence') }
    : await createStorage(evidenceConfig!.storage);
  await evidenceStorage.storage.check().catch((err) => {
    throw new ConfigError(String(err?.message ?? err));
  });
  app.decorate('evidence', {
    ...evidenceStorage,
    maxFileBytes: options.evidence?.maxFileBytes ?? evidenceConfig?.maxFileBytes ?? DEFAULT_EVIDENCE_MAX_FILE_MB * 1024 * 1024,
    now: options.evidence?.now ?? (() => new Date()),
  });
  // Unexpected errors (database errors, bugs) are logged here and answered with a generic
  // message: their details -- SQL, table and constraint names, stack traces -- never reach the
  // client. Fastify's own request errors (bad JSON, body too large, ...) are about the request,
  // so they keep their status and message.
  app.setErrorHandler((error: any, request, reply) => {
    // A request that doesn't match its route's schema (openapi/index.ts): name each field.
    if (Array.isArray(error?.validation)) {
      const invalid = validationProblem(error.validation, error.validationContext);
      return sendError(reply, 400, invalid.map((p) => `${p.name} ${p.reason}`).join('; ') || 'Invalid request', {
        code: 'INVALID_REQUEST',
        invalid_params: invalid,
      });
    }
    // A value the database can't store (too long, out of range) that the route didn't check.
    const unstorable = unstorableValueMessage(error, request);
    if (unstorable) return sendError(reply, 400, unstorable, { code: 'INVALID_REQUEST' });
    const status = typeof error?.statusCode === 'number' ? error.statusCode : 500;
    // A body over the route's limit: say what the limit is (it said only "Request body is too large").
    if (status === 413) {
      const limit = request.routeOptions.bodyLimit ?? app.initialConfig.bodyLimit ?? 1024 * 1024;
      return sendError(reply, 413, `The request body is larger than this address accepts (${Math.round(limit / (1024 * 1024))} MB). Send less at once, e.g. split the results into several requests.`, {
        code: 'PAYLOAD_TOO_LARGE',
        limit_bytes: limit,
      });
    }
    if (status >= 400 && status < 500) {
      // Fastify's own codes (FST_...) are internal names; callers get the standard code for the status.
      const code = typeof error.code === 'string' && !error.code.startsWith('FST_') ? error.code : undefined;
      return sendError(reply, status, error.message, { code });
    }
    logServerError(error, request);
    return sendError(reply, 500, INTERNAL_ERROR_MESSAGE, { code: 'INTERNAL_ERROR', request_id: request.id });
  });

  // Browser access from other origins only for those listed in CORS_ORIGINS (none by default);
  // see resolveCorsOrigins in config.ts. `credentials` lets a listed origin use the web app's
  // session cookie (only when it's the same site too -- the cookie is SameSite=Strict).
  const corsOrigins = resolveCorsOrigins();
  if (corsOrigins.length > 0) {
    await app.register(cors, { origin: corsOrigins, credentials: true });
  }
  // The OpenAPI spec (/docs/json), the docs page (/docs), request validation from route
  // schemas, and -- in tests -- checking every response against the spec. Before any route.
  await registerOpenApi(app, { checkResponses: options.checkResponses ?? process.env.NODE_ENV === 'test' });

  // Multipart is only used for import uploads; see the limits in routes/ingestion.ts.
  await app.register(multipart, {
    limits: { fileSize: IMPORT_MAX_FILE_BYTES, files: 1, fields: 20, fieldSize: IMPORT_FIELD_LIMIT_BYTES },
  });

  // `options.db` lets tests start a second server against the same database -- a restart.
  const db: Kysely<Database> = options.db ?? createDbClient({ connectionString });

  // Signing secret for session JWTs (see packages/core/src/security/jwt.ts): JWT_SECRET, which
  // a real database requires (resolveJwtSecret in config.ts). Only the in-memory database falls
  // back to a random secret for this process, and so does demo mode (TESSICK_DEMO, config.ts).
  const demo = resolveDemoMode();
  const jwtSecret = resolveJwtSecret({ inMemory: !connectionString, demo: demo !== false });

  // Bring the schema up to date (only migrations that haven't run yet -- safe on every start,
  // including against a database that's already current), then seed the RBAC registry
  // (roles/permissions/bundles) before any user or role row gets written, then the initial
  // omnipotent admin user. Every seed below is idempotent too, so restarting against the same
  // database is a no-op. The core-loop sample project (SHOP suite/cases/plan/run) is seeded
  // ONLY for the test suite, which builds on its fixed ids (`seed`); a dev or real server starts
  // with no projects at all, and SEED_SAMPLE_DATA=true brings the sample back locally if wanted.
  await migrateToLatest(db);
  // Key for secrets stored in the database (SECRETS_KEY), then encrypt an SMTP password saved
  // in plaintext by an older version.
  setSecretBox(resolveSecretsKey({ inMemory: !connectionString, demo: demo !== false }));
  configureWebhooks({
    allowLocal: options.webhooks?.allowLocal ?? resolveWebhookAllowLocal(),
    deliverImmediately: options.webhooks?.deliverImmediately ?? true,
    timeoutMs: options.webhooks?.timeoutMs,
  });
  await encryptStoredSmtpPassword(db);
  await seedRbacRegistry(db);
  const seedSampleData = process.env.NODE_ENV === 'test' || process.env.SEED_SAMPLE_DATA === 'true';
  const seed = seedSampleData ? await seedCoreLoopData(db) : null;
  // The first admin, only when there are no users yet. Its password comes from ADMIN_PASSWORD,
  // or is generated and printed once (see config.ts) -- never a well-known default on a real database.
  const userRepo = new UserRepository(db);
  // Set only when the database was fresh: demo mode loads its project then (below).
  let newAdminPassword: string | null = null;
  if (!(await userRepo.hasAnyUser())) {
    const initialAdmin = resolveInitialAdminPassword({ inMemory: !connectionString, demo });
    await userRepo.seedInitialAdmin(initialAdmin);
    newAdminPassword = initialAdmin.password;
    if (initialAdmin.source === 'generated') {
      console.warn(
        [
          '',
          '[tessick] ============================================================',
          '[tessick] Created the first admin user. Sign in with:',
          '[tessick]   username: admin',
          `[tessick]   password: ${initialAdmin.password}`,
          '[tessick] This is shown only once. You will be asked to choose a new',
          '[tessick] password at first sign-in. (Set ADMIN_PASSWORD to choose it yourself.)',
          '[tessick] ============================================================',
          '',
        ].join('\n')
      );
    }
  }

  // Public demo mode: the shared account visitors sign in as, put right at every start.
  const publicDemoUserId = demo === 'public' ? await ensurePublicDemoAccount(db) : null;

  // Extra local-dev-only fixtures (users covering every role plus a permission override; no
  // sample projects) -- gives you real users to test roles with instead of only the admin. Never runs in tests
  // (vitest sets NODE_ENV=test) or against a real DATABASE_URL (a real/shared database
  // shouldn't get fake test users seeded into it); set SEED_DEV_FIXTURES=false to opt out
  // locally too.
  if (!connectionString && process.env.NODE_ENV !== 'test' && process.env.SEED_DEV_FIXTURES !== 'false') {
    await seedDevFixtures(db);
  }

  // Register Ingestion, Batch Execution, Auth, Admin, Spec/Plan-Curation, Project, Custom Field, Spec-Editing, & API Token Routes
  await registerIngestionRoutes(app, db, jwtSecret);
  await registerBatchExecutionRoutes(app, db, jwtSecret);
  await registerJUnitResultRoutes(app, db, jwtSecret);
  await registerBulkChangeRoutes(app, db, jwtSecret);
  await registerWebhookRoutes(app, db, jwtSecret);
  await registerAuthRoutes(app, db, jwtSecret, { publicDemoUserId });
  await registerSsoRoutes(app, db, jwtSecret);
  await registerAdminRoutes(app, db, jwtSecret);
  await registerTestPlanCaseRoutes(app, db, jwtSecret);
  await registerProjectRoutes(app, db, jwtSecret);
  await registerCustomFieldRoutes(app, db, jwtSecret);
  await registerSpecEditingRoutes(app, db, jwtSecret);
  await registerApiTokenRoutes(app, db, jwtSecret);
  await registerExportRoutes(app, db, jwtSecret);
  await registerReportRoutes(app, db, jwtSecret);
  await registerCaseSearchRoutes(app, db, jwtSecret);
  await registerMcpRoutes(app, db, jwtSecret);
  await registerReportEmailRoutes(app, db, jwtSecret);
  await registerEmailAdminRoutes(app, db, jwtSecret);
  await registerResultRoutes(app, db, jwtSecret);
  await registerEvidenceRoutes(app, db, jwtSecret);
  await registerIssueLinkRoutes(app, db, jwtSecret);


  // GET /api/v1/health, for load balancers and uptime monitors (observability.ts).
  registerHealthRoute(app, db);
  // GET /api/v1/instance, for the sign-in page: who to sign in as in demo mode. Locally the
  // demo admin, its password only when it's the well-known demo one (never one chosen with
  // ADMIN_PASSWORD); in a public demo the shared demo account (demo/publicDemo.ts).
  const demoSignIn =
    demo === 'public'
      ? { username: PUBLIC_DEMO_USERNAME, password: PUBLIC_DEMO_PASSWORD, public: true }
      : demo
        ? { username: 'admin', password: process.env.ADMIN_PASSWORD ? null : DEMO_ADMIN_PASSWORD, public: false }
        : null;
  registerInstanceRoute(app, demoSignIn, async () => {
    const sso = await loadSsoSettings(db);
    return ssoReady(sso) ? { label: sso.label } : null;
  });

  // Dave's TestLink REST API, answered as TestLink does, under /lib/api/rest/{v1,v2,custom} (testlinkCompat/).
  await registerTestLinkCompat(app, db);

  // The built web app, served for every address the API doesn't handle (webApp.ts).
  if (options.webDistDir) registerWebApp(app, options.webDistDir);
  // Without a web build, any unknown address gets a problem-details 404 too (registerWebApp
  // answers unknown /api and /mcp addresses the same way).
  else app.setNotFoundHandler(sendUnknownAddress);

  // Demo mode: on a fresh database, the Report Demo project, through the routes above as the
  // first admin (demo/demoMode.ts). A failure is logged and leaves the demo without its project.
  let demoProject: ReportDemo | null = null;
  if (demo) {
    if (newAdminPassword) {
      demoProject = await loadDemoProject(app, { username: 'admin', password: newAdminPassword }).catch((err) => {
        console.error('[tessick] Loading the demo project failed:', err);
        return null;
      });
    }
    if (process.env.NODE_ENV !== 'test') console.warn(demoBanner(demoSignIn!, demoProject, demo === 'public' ? { adminPassword: newAdminPassword } : null));
  }

  return { app, db, seed, demoProject };
}

if (process.env.NODE_ENV !== 'test') {
  // Refuse to start without an explicit database (see config.ts) rather than quietly using a
  // throwaway one.
  const exitOnConfigError = (err: unknown): never => {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[tessick] ${err.message}`);
    process.exit(1);
  };
  let dbConfig: ReturnType<typeof resolveDatabaseConfig>;
  try {
    dbConfig = resolveDatabaseConfig();
  } catch (err) {
    dbConfig = exitOnConfigError(err);
  }
  if (dbConfig.inMemory) {
    console.warn(
      '[tessick] Using a throwaway in-memory database (DATABASE_URL=memory). All data is lost when the server stops. ' +
        'Set DATABASE_URL to a PostgreSQL connection string to keep your data.'
    );
  }
  let webDistDir: string | null;
  try {
    webDistDir = resolveWebDistDir();
  } catch (err) {
    webDistDir = exitOnConfigError(err);
  }
  const { app, db } = await createServer(dbConfig.connectionString, { webDistDir }).catch(exitOnConfigError);
  const port = Number(process.env.PORT) || 3001;
  console.log(
    webDistDir
      ? `[tessick] Serving the web app from ${webDistDir}`
      : '[tessick] No built web app found (run `npm run build`), so only the API is served.'
  );
  app.listen({ port, host: '0.0.0.0' }, (err, address) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    console.log(`[tessick] Listening on ${address}`);
  });

  // Scheduled report emails: check for due schedules once a minute. (Tests call
  // runDueSchedules directly instead.) Claims are compare-and-set, so several instances
  // polling the same database never send a schedule twice.
  setInterval(() => {
    runDueSchedules(db).catch((err) => console.error('Report email scheduler failed:', err));
  }, 60_000);

  // Webhook deliveries are sent as soon as their event happens; this picks up retries, and
  // deliveries another instance queued or didn't finish. Claims are compare-and-set here too.
  setInterval(() => {
    runDueWebhookDeliveries(db).catch((err) => console.error('[webhooks] Delivery failed:', err));
  }, 15_000);

  // Evidence files whose rows are gone, and expired upload links, are removed every minute
  // (services/storageSweeper.ts), and once now for anything left from before a restart.
  const sweep = () => runStorageSweep(db, app.evidence.storage).catch((err) => console.error('[evidence] Storage sweep failed:', err));
  void sweep();
  setInterval(sweep, 60_000);

  // Idempotency keys are kept 24 hours (services/idempotency.ts); expired ones are deleted hourly.
  setInterval(() => {
    purgeExpiredIdempotencyKeys(db).catch((err) => console.error('[idempotency] Purge failed:', err));
  }, 3_600_000);
}
