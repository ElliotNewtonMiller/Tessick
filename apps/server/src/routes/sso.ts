import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { v4 as uuidv4 } from 'uuid';
import * as oidc from 'openid-client';
import type { Database } from '@tessick/db';
import { RoleRepository, SessionRepository, SystemSettingsRepository } from '@tessick/db';
import { signJwt } from '@tessick/core';
import { requirePermission } from '../middleware/auth.js';
import { setSessionCookie } from '../sessionCookie.js';
import { SESSION_IDLE_SECONDS, SESSION_MAX_SECONDS } from '../sessionLifetime.js';
import { getSecretBox } from '../services/secrets.js';
import {
  SSO_SETTING_KEYS,
  SSO_SCOPES,
  SsoRefused,
  callbackUrl,
  clearFlowCookie,
  clearSsoDiscoveryCache,
  discoverProvider,
  findOrCreateSsoUser,
  issuerProblem,
  loadSsoSettings,
  readFlowCookie,
  setFlowCookie,
  ssoReady,
  type SsoSettings,
} from '../services/sso.js';
import { requestOrigin } from '../audit.js';
import { sendError } from '../errors.js';
import * as S from '../openapi/areas/sso.js';

/**
 * Single sign-on with OpenID Connect (services/sso.ts):
 *
 * GET  /api/v1/auth/oidc/start           -- to the provider (the sign-in page's button links here)
 * GET  /api/v1/auth/oidc/callback        -- back from it: a sign-in, or the sign-in page with ?sso_error=
 * GET/PUT /api/v1/admin/sso-settings     -- SYSTEM_ADMIN; the client secret is never returned
 * POST /api/v1/admin/sso-settings/test   -- reads a provider's discovery document
 */
export async function registerSsoRoutes(app: FastifyInstance, db: Kysely<Database>, jwtSecret: string) {
  const settingsRepo = new SystemSettingsRepository(db);
  const sessionRepo = new SessionRepository(db);
  const gate = { preHandler: requirePermission('SYSTEM_ADMIN', db, jwtSecret) };

  // Back to the sign-in page, which shows a message for the code.
  const toSignIn = (reply: FastifyReply, code: string) => reply.redirect(`/?sso_error=${encodeURIComponent(code)}`);

  app.get('/api/v1/auth/oidc/start', { schema: S.oidcStartSchema }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const settings = await loadSsoSettings(db);
    if (!ssoReady(settings)) return toSignIn(reply, 'NOT_CONFIGURED');
    let config: oidc.Configuration;
    try {
      config = await discoverProvider(settings.issuer, settings.client_id, settings.client_secret!);
    } catch (err) {
      request.log.warn({ sso: 'discovery_failed', error: (err as Error).message }, 'SSO provider could not be reached');
      return toSignIn(reply, 'PROVIDER_UNREACHABLE');
    }
    const verifier = oidc.randomPKCECodeVerifier();
    const flow = { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier, issuer: config.serverMetadata().issuer };
    setFlowCookie(request, reply, flow, jwtSecret);
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: callbackUrl(settings),
      scope: SSO_SCOPES,
      response_type: 'code',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: flow.state,
      nonce: flow.nonce,
    });
    return reply.redirect(url.href);
  });

  app.get('/api/v1/auth/oidc/callback', { schema: S.oidcCallbackSchema }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const flow = readFlowCookie(request, jwtSecret);
    clearFlowCookie(request, reply);
    const settings = await loadSsoSettings(db);
    if (!ssoReady(settings)) return toSignIn(reply, 'NOT_CONFIGURED');
    if (!flow) return toSignIn(reply, 'FLOW_EXPIRED');

    const query = request.query as Record<string, unknown>;
    // The provider said no (the person cancelled, or isn't allowed to use this app there).
    if (typeof query.error === 'string') {
      request.log.warn({ sso: 'provider_refused', error: query.error }, 'SSO provider refused the sign-in');
      return toSignIn(reply, 'PROVIDER_REFUSED');
    }

    let claims: oidc.IDToken | undefined;
    let issuer: string;
    try {
      const config = await discoverProvider(settings.issuer, settings.client_id, settings.client_secret!);
      issuer = config.serverMetadata().issuer;
      // A flow started with another provider (the settings changed meanwhile) isn't finished here.
      if (issuer !== flow.issuer) return toSignIn(reply, 'FLOW_EXPIRED');
      // The URL the provider sent the browser to: the registered callback, with its query string.
      const current = new URL(callbackUrl(settings));
      const q = request.url.indexOf('?');
      current.search = q === -1 ? '' : request.url.slice(q);
      const tokens = await oidc.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (err) {
      // A wrong state, nonce, signature, issuer or audience; or the code was refused.
      request.log.warn({ sso: 'check_failed', error: (err as Error).message }, 'SSO sign-in failed its checks');
      return toSignIn(reply, 'CHECK_FAILED');
    }
    if (!claims?.sub) return toSignIn(reply, 'CHECK_FAILED');

    let user;
    try {
      ({ user } = await findOrCreateSsoUser(db, request, issuer, claims, settings));
    } catch (err) {
      if (err instanceof SsoRefused) return toSignIn(reply, err.code);
      throw err;
    }

    // The same sign-in as a password's (routes/auth.ts): a server-side session in the cookie.
    const session = await sessionRepo.create(user.id, SESSION_IDLE_SECONDS);
    const token = signJwt({ sub: user.id, username: user.username, sid: session.id }, jwtSecret, SESSION_MAX_SECONDS);
    setSessionCookie(request, reply, token, SESSION_MAX_SECONDS);
    return reply.redirect('/');
  });

  // ---- Settings ----

  async function publicSettings(s?: SsoSettings) {
    const settings = s ?? (await loadSsoSettings(db));
    return {
      enabled: settings.enabled,
      label: settings.label,
      issuer: settings.issuer,
      client_id: settings.client_id,
      has_client_secret: Boolean(settings.client_secret) || settings.client_secret_unreadable,
      client_secret_unreadable: settings.client_secret_unreadable,
      can_store_secret: Boolean(getSecretBox()),
      create_users: settings.create_users,
      default_role: settings.default_role,
      allowed_domains: settings.allowed_domains,
      trust_email: settings.trust_email,
      password_sign_in: settings.password_sign_in,
      redirect_base: settings.redirect_base,
      redirect_uri: settings.redirect_base ? callbackUrl(settings) : '',
      ready: ssoReady(settings),
    };
  }

  app.get('/api/v1/admin/sso-settings', { schema: S.getSsoSettingsSchema, ...gate }, async () => ({ settings: await publicSettings() }));

  app.put('/api/v1/admin/sso-settings', { schema: S.putSsoSettingsSchema, ...gate }, async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const problems: Array<{ name: string; reason: string }> = [];
    const bad = (name: string, reason: string) => problems.push({ name, reason });
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const current = await loadSsoSettings(db);

    const enabled = body.enabled === true;
    const label = str(body.label);
    if (label.length > 60) bad('label', 'must be at most 60 characters');
    const issuer = str(body.issuer).replace(/\/+$/, '');
    if (issuer) {
      const problem = issuerProblem(issuer);
      if (problem) bad('issuer', problem);
    }
    const clientId = str(body.client_id);
    if (clientId.length > 255) bad('client_id', 'must be at most 255 characters');
    const redirectBase = str(body.redirect_base).replace(/\/+$/, '');
    if (redirectBase && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(redirectBase)) bad('redirect_base', 'must start with http:// or https://');
    const defaultRole = str(body.default_role) || 'Tester';
    const roles = new RoleRepository(db);
    if (!(await roles.roleExists(defaultRole))) bad('default_role', 'is not a role');
    else if ((await roles.getRolePermissions(defaultRole)).includes('SYSTEM_ADMIN')) {
      bad('default_role', "can't be an admin role: choose another, and make people admins in the User Roster");
    }
    const domains = Array.isArray(body.allowed_domains) ? body.allowed_domains.map((d) => str(d).toLowerCase().replace(/^@/, '')).filter(Boolean) : [];
    for (const d of domains) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) bad('allowed_domains', `"${d}" is not a domain, like example.com`);
    const passwordSignIn = body.password_sign_in === 'admins' ? 'admins' : 'all';

    // Secret: left out = keep the current one; "" = remove it; anything else = replace it.
    const secretChanged = typeof body.client_secret === 'string';
    let storedSecret: string | null | undefined;
    if (secretChanged) {
      const secret = (body.client_secret as string).trim();
      if (secret) {
        const box = getSecretBox();
        if (!box) {
          return sendError(reply, 400, "The server can't store a client secret securely: set SECRETS_KEY (32+ characters) in its environment and restart it.", {
            code: 'SECRETS_KEY_REQUIRED',
          });
        }
        storedSecret = box.encrypt(secret);
      } else storedSecret = null;
    }
    const willHaveSecret = secretChanged ? storedSecret !== null : Boolean(current.client_secret);
    if (enabled) {
      if (!issuer) bad('issuer', 'is needed to turn SSO on');
      if (!clientId) bad('client_id', 'is needed to turn SSO on');
      if (!willHaveSecret) bad('client_secret', 'is needed to turn SSO on');
      if (!redirectBase) bad('redirect_base', 'is needed to turn SSO on');
    }
    if (problems.length > 0) {
      return sendError(reply, 400, problems.map((p) => `${p.name} ${p.reason}`).join('; '), { code: 'INVALID_PARAMS', invalid_params: problems });
    }

    const entries: Record<string, string | null> = {
      [SSO_SETTING_KEYS.enabled]: enabled ? 'true' : null,
      [SSO_SETTING_KEYS.label]: label || null,
      [SSO_SETTING_KEYS.issuer]: issuer || null,
      [SSO_SETTING_KEYS.client_id]: clientId || null,
      [SSO_SETTING_KEYS.create_users]: body.create_users === false ? 'false' : null,
      [SSO_SETTING_KEYS.default_role]: defaultRole,
      [SSO_SETTING_KEYS.allowed_domains]: domains.length > 0 ? domains.join(',') : null,
      [SSO_SETTING_KEYS.trust_email]: body.trust_email === true ? 'true' : null,
      [SSO_SETTING_KEYS.password_sign_in]: passwordSignIn === 'admins' ? 'admins' : null,
      [SSO_SETTING_KEYS.redirect_base]: redirectBase || null,
    };
    if (secretChanged) entries[SSO_SETTING_KEYS.client_secret] = storedSecret ?? null;
    await settingsRepo.setMany(entries);
    clearSsoDiscoveryCache();

    const saved = await loadSsoSettings(db);
    await db
      .insertInto('audit_logs')
      .values({
        id: uuidv4(),
        actor_id: request.user!.id,
        actor_type: 'USER',
        action: 'SSO_SETTINGS_CHANGED',
        resource_type: 'system_settings',
        resource_id: 'sso',
        project_id: null,
        diff: JSON.stringify({
          enabled,
          issuer: issuer || null,
          client_id: clientId || null,
          client_secret_changed: secretChanged,
          create_users: saved.create_users,
          default_role: saved.default_role,
          allowed_domains: saved.allowed_domains,
          trust_email: saved.trust_email,
          password_sign_in: saved.password_sign_in,
          redirect_base: redirectBase || null,
        }),
        ...requestOrigin(request),
        created_at: new Date().toISOString(),
      })
      .execute();
    return { settings: await publicSettings(saved) };
  });

  app.post('/api/v1/admin/sso-settings/test', { schema: S.testSsoProviderSchema, ...gate }, async (request: FastifyRequest, reply) => {
    const issuer = String((request.body as Record<string, unknown>)?.issuer ?? '').trim().replace(/\/+$/, '');
    const problem = issuerProblem(issuer);
    if (problem) return sendError(reply, 400, `issuer ${problem}`, { code: 'INVALID_PARAMS', invalid_params: [{ name: 'issuer', reason: problem }] });
    try {
      // Only the discovery document: no client is needed to read it.
      const metadata = (await discoverProvider(issuer, 'tessick-check')).serverMetadata();
      return { provider: { ok: true, issuer: metadata.issuer, authorization_endpoint: metadata.authorization_endpoint ?? null, error: null } };
    } catch (err) {
      return { provider: { ok: false, issuer: null, authorization_endpoint: null, error: (err as Error).message } };
    }
  });
}
