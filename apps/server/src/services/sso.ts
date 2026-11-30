import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { v4 as uuidv4 } from 'uuid';
import * as oidc from 'openid-client';
import type { Database, User } from '@tessick/db';
import { SystemSettingsRepository } from '@tessick/db';
import { NO_ACCESS_ROLE, signJwt, verifyJwt } from '@tessick/core';
import { getSecretBox, isEncryptedSecret, SecretDecryptError } from './secrets.js';
import { requestOrigin } from '../audit.js';

/**
 * Single sign-on with OpenID Connect (routes/sso.ts). One provider per server, set up by an admin
 * in the Admin Panel's SSO tab and kept in system_settings, its client secret encrypted with
 * SECRETS_KEY. A person who signs in through it is matched to a user by the provider's id for
 * them (user_identities), else linked to the account with their email (only when the provider
 * vouches for the address, or the admin trusts it to), else given a new account with the
 * default role. Roles stay managed in Tessick. Decided with Elliot, 2026-11-30.
 */

export const SSO_SETTING_KEYS = {
  enabled: 'sso_enabled',
  label: 'sso_label',
  issuer: 'sso_issuer',
  client_id: 'sso_client_id',
  client_secret: 'sso_client_secret',
  create_users: 'sso_create_users',
  default_role: 'sso_default_role',
  allowed_domains: 'sso_allowed_domains',
  trust_email: 'sso_trust_email',
  password_sign_in: 'sso_password_sign_in',
  redirect_base: 'sso_redirect_base',
} as const;

export const CALLBACK_PATH = '/api/v1/auth/oidc/callback';
/** What a new account's password hash is: no password matches it (verifyCredentials needs PBKDF2). */
export const SSO_ONLY_PASSWORD_HASH = '!sso';
const SCOPES = 'openid email profile';

export interface SsoSettings {
  enabled: boolean;
  label: string;
  issuer: string;
  client_id: string;
  client_secret: string | null;
  /** Stored, but SECRETS_KEY is missing or has changed. */
  client_secret_unreadable: boolean;
  create_users: boolean;
  default_role: string;
  allowed_domains: string[];
  trust_email: boolean;
  password_sign_in: 'all' | 'admins';
  /** Tessick's public address, without a trailing slash; the callback URL is made from it. */
  redirect_base: string;
}

export async function loadSsoSettings(db: Kysely<Database>): Promise<SsoSettings> {
  const raw = await new SystemSettingsRepository(db).getMany(Object.values(SSO_SETTING_KEYS));
  const stored = raw[SSO_SETTING_KEYS.client_secret] || null;
  let secret: string | null = null;
  let unreadable = false;
  if (stored && isEncryptedSecret(stored)) {
    const box = getSecretBox();
    try {
      secret = box ? box.decrypt(stored) : null;
      unreadable = !box;
    } catch (err) {
      if (!(err instanceof SecretDecryptError)) throw err;
      unreadable = true;
    }
  }
  return {
    enabled: raw[SSO_SETTING_KEYS.enabled] === 'true',
    label: raw[SSO_SETTING_KEYS.label] || 'SSO',
    issuer: raw[SSO_SETTING_KEYS.issuer] || '',
    client_id: raw[SSO_SETTING_KEYS.client_id] || '',
    client_secret: secret,
    client_secret_unreadable: unreadable,
    // Unset means on: creating accounts is the default Elliot chose.
    create_users: raw[SSO_SETTING_KEYS.create_users] !== 'false',
    default_role: raw[SSO_SETTING_KEYS.default_role] || 'Tester',
    allowed_domains: (raw[SSO_SETTING_KEYS.allowed_domains] || '').split(',').map((d) => d.trim()).filter(Boolean),
    trust_email: raw[SSO_SETTING_KEYS.trust_email] === 'true',
    password_sign_in: raw[SSO_SETTING_KEYS.password_sign_in] === 'admins' ? 'admins' : 'all',
    redirect_base: raw[SSO_SETTING_KEYS.redirect_base] || '',
  };
}

/** SSO is on and has everything it needs to sign someone in. */
export function ssoReady(s: SsoSettings): boolean {
  return s.enabled && Boolean(s.issuer && s.client_id && s.client_secret && s.redirect_base);
}

export function callbackUrl(s: SsoSettings): string {
  return `${s.redirect_base}${CALLBACK_PATH}`;
}

/**
 * Whether an issuer address may be used: https, or plain http only on this machine (a provider
 * run locally for development and tests). Anything else would send the client secret in the clear.
 */
export function issuerProblem(issuer: string): string | null {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return 'must be a URL, like https://login.example.com/realms/acme';
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return 'must start with https://';
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost');
}

// --- Discovery, cached briefly (a provider's metadata rarely changes) --------------------

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
let cached: { key: string; at: number; config: oidc.Configuration } | null = null;

/** Forgets the provider's metadata, after the settings change. */
export function clearSsoDiscoveryCache(): void {
  cached = null;
}

/**
 * The provider's metadata from its discovery document, as a client configuration. The client
 * authenticates with client_secret_basic, the OpenID Connect default, unless the provider only
 * lists client_secret_post.
 */
export async function discoverProvider(issuer: string, clientId: string, clientSecret?: string): Promise<oidc.Configuration> {
  const key = `${issuer}\n${clientId}\n${clientSecret ?? ''}`;
  if (cached && cached.key === key && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.config;
  const url = new URL(issuer);
  const insecure = url.protocol === 'http:' && isLoopback(url.hostname);
  const options: oidc.DiscoveryRequestOptions = { timeout: 10, ...(insecure ? { execute: [oidc.allowInsecureRequests] } : {}) };
  let config = await oidc.discovery(url, clientId, clientSecret, clientSecret ? oidc.ClientSecretBasic(clientSecret) : oidc.None(), options);
  const methods = config.serverMetadata().token_endpoint_auth_methods_supported;
  if (clientSecret && methods && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
    config = new oidc.Configuration(config.serverMetadata(), clientId, clientSecret, oidc.ClientSecretPost(clientSecret));
    if (insecure) oidc.allowInsecureRequests(config);
  }
  if (clientSecret) cached = { key, at: Date.now(), config };
  return config;
}

// --- The flow cookie: state, nonce and PKCE verifier between start and callback ------------

const FLOW_COOKIE = 'tessick_oidc';
const FLOW_SECONDS = 10 * 60;

function flowCookieAttributes(request: FastifyRequest, maxAgeSeconds: number): string {
  const secure = request.protocol === 'https' ? '; Secure' : '';
  // Lax, not Strict: the provider's redirect back to the callback is a navigation from another
  // site, and this cookie has to come with it. Only the callback's path gets it.
  return `Path=/api/v1/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export interface SsoFlow {
  state: string;
  nonce: string;
  verifier: string;
  issuer: string;
}

export function setFlowCookie(request: FastifyRequest, reply: FastifyReply, flow: SsoFlow, jwtSecret: string): void {
  const token = signJwt({ sub: 'oidc-flow', ...flow }, jwtSecret, FLOW_SECONDS);
  reply.header('Set-Cookie', `${FLOW_COOKIE}=${encodeURIComponent(token)}; ${flowCookieAttributes(request, FLOW_SECONDS)}`);
}

export function clearFlowCookie(request: FastifyRequest, reply: FastifyReply): void {
  reply.header('Set-Cookie', `${FLOW_COOKIE}=; ${flowCookieAttributes(request, 0)}`);
}

/** The flow this browser started, if its cookie is there, signed by this server and not expired. */
export function readFlowCookie(request: FastifyRequest, jwtSecret: string): SsoFlow | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== FLOW_COOKIE) continue;
    const result = verifyJwt(decodeURIComponent(part.slice(eq + 1).trim()), jwtSecret);
    const p = result.valid ? (result.payload as Record<string, unknown>) : null;
    if (!p || p.sub !== 'oidc-flow') return null;
    const { state, nonce, verifier, issuer } = p;
    if ([state, nonce, verifier, issuer].every((v) => typeof v === 'string' && v)) {
      return { state, nonce, verifier, issuer } as SsoFlow;
    }
    return null;
  }
  return null;
}

// --- Who signed in -------------------------------------------------------------------------

/** Why an SSO sign-in was refused; the sign-in page shows a message for each (`?sso_error=`). */
export type SsoRefusal = 'NO_EMAIL' | 'DOMAIN_NOT_ALLOWED' | 'EMAIL_NOT_VERIFIED' | 'NO_ACCOUNT' | 'ACCOUNT_DISABLED';

export class SsoRefused extends Error {
  constructor(readonly code: SsoRefusal) {
    super(code);
  }
}

export interface SsoClaims {
  sub: string;
  email?: unknown;
  email_verified?: unknown;
  preferred_username?: unknown;
}

function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/** A username from the provider's name for the person: letters, digits, dot, dash and underscore. */
function usernameBase(claims: SsoClaims, email: string): string {
  const preferred = typeof claims.preferred_username === 'string' ? claims.preferred_username : '';
  const raw = (preferred.includes('@') ? preferred.slice(0, preferred.indexOf('@')) : preferred) || email.slice(0, email.indexOf('@'));
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '.').replace(/^[.]+|[.]+$/g, '').slice(0, 90);
  return cleaned || 'user';
}

/**
 * The user this provider identity is, found, linked or created (in one transaction). Throws
 * SsoRefused when they may not sign in. Writes SSO_ACCOUNT_LINKED or USER_CREATED audit rows.
 */
export async function findOrCreateSsoUser(
  db: Kysely<Database>,
  request: FastifyRequest,
  issuer: string,
  claims: SsoClaims,
  settings: SsoSettings
): Promise<{ user: User; outcome: 'existing' | 'linked' | 'created' }> {
  const email = typeof claims.email === 'string' && claims.email.includes('@') ? claims.email.trim() : null;
  const now = new Date().toISOString();

  return db.transaction().execute(async (trx) => {
    // Allowed domains apply to every SSO sign-in, so narrowing the list takes effect at once.
    if (settings.allowed_domains.length > 0) {
      if (!email) throw new SsoRefused('NO_EMAIL');
      if (!settings.allowed_domains.map((d) => d.toLowerCase()).includes(emailDomain(email))) throw new SsoRefused('DOMAIN_NOT_ALLOWED');
    }

    const identity = await trx
      .selectFrom('user_identities')
      .selectAll()
      .where('issuer', '=', issuer)
      .where('subject', '=', claims.sub)
      .executeTakeFirst();
    if (identity) {
      const user = await trx.selectFrom('users').selectAll().where('id', '=', identity.user_id).executeTakeFirstOrThrow();
      if (user.status === 'DISABLED') throw new SsoRefused('ACCOUNT_DISABLED');
      await trx.updateTable('user_identities').set({ last_sign_in_at: now, email }).where('id', '=', identity.id).execute();
      return { user, outcome: 'existing' as const };
    }

    if (!email) throw new SsoRefused('NO_EMAIL');
    const audit = (actorId: string, action: string, diff: Record<string, unknown>) =>
      trx
        .insertInto('audit_logs')
        .values({
          id: uuidv4(),
          actor_id: actorId,
          actor_type: 'USER',
          action,
          resource_type: 'user',
          resource_id: actorId,
          project_id: null,
          diff: JSON.stringify(diff),
          ...requestOrigin(request),
          created_at: now,
        })
        .execute();
    const addIdentity = (userId: string) =>
      trx
        .insertInto('user_identities')
        .values({ id: uuidv4(), user_id: userId, issuer, subject: claims.sub, email, created_at: now, last_sign_in_at: now })
        .execute();

    // An account with this email: linked only when the provider vouches for the address (or the
    // admin trusts it to), or anyone able to choose their email at the provider could take it over.
    const existing = await trx
      .selectFrom('users')
      .selectAll()
      .where((eb) => eb(eb.fn('lower', ['email']), '=', email.toLowerCase()))
      .executeTakeFirst();
    if (existing) {
      if (!(claims.email_verified === true || settings.trust_email)) throw new SsoRefused('EMAIL_NOT_VERIFIED');
      if (existing.status === 'DISABLED') throw new SsoRefused('ACCOUNT_DISABLED');
      await addIdentity(existing.id);
      await audit(existing.id, 'SSO_ACCOUNT_LINKED', { issuer, email });
      return { user: existing, outcome: 'linked' as const };
    }

    if (!settings.create_users) throw new SsoRefused('NO_ACCOUNT');
    const base = usernameBase(claims, email);
    const taken = new Set(
      (await trx.selectFrom('users').select('username').where('username', 'like', `${base}%`).execute()).map((r) => r.username.toLowerCase())
    );
    let username = base;
    for (let n = 2; taken.has(username.toLowerCase()); n++) username = `${base}${n}`;
    // The default role, unless it has been deleted since it was chosen: then no access, safely.
    const role = (await trx.selectFrom('roles').select('name').where('name', '=', settings.default_role).executeTakeFirst())?.name ?? NO_ACCESS_ROLE;

    const id = uuidv4();
    await trx
      .insertInto('users')
      .values({ id, username, email, password_hash: SSO_ONLY_PASSWORD_HASH, status: 'ACTIVE', created_at: now, updated_at: now })
      .execute();
    await trx.insertInto('user_roles').values({ id: uuidv4(), user_id: id, role, created_at: now }).execute();
    await addIdentity(id);
    await audit(id, 'USER_CREATED', { via: 'sso', issuer, username, email, global_role: role });
    const user = await trx.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    return { user, outcome: 'created' as const };
  });
}

export { SCOPES as SSO_SCOPES };
