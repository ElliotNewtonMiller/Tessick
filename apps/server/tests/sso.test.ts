import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from '../src/server.js';
import { startFakeOidcProvider, type FakeOidcProvider } from './fakeOidcProvider.js';
import { issuerProblem } from '../src/services/sso.js';

describe('Single sign-on issuer addresses', () => {
  it('takes https, and plain http only on this machine', () => {
    expect(issuerProblem('https://login.example.com/realms/acme')).toBeNull();
    expect(issuerProblem('http://127.0.0.1:8080')).toBeNull();
    expect(issuerProblem('http://localhost:8080/realms/dev')).toBeNull();
    expect(issuerProblem('http://login.example.com')).toMatch(/https/);
    expect(issuerProblem('login.example.com')).toMatch(/URL/);
  });
});

describe('Single sign-on with OpenID Connect', () => {
  let app: any;
  let db: any;
  let provider: FakeOidcProvider;
  let adminToken: string;

  const body = (res: any) => JSON.parse(res.payload || '{}');
  const call = (method: string, url: string, payload?: unknown, token = adminToken) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
  const cookieFrom = (res: any, name: string): string | null => {
    const raw = res.headers['set-cookie'];
    for (const c of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const [pair] = String(c).split(';');
      const eq = pair.indexOf('=');
      if (pair.slice(0, eq) === name) return pair.slice(eq + 1) || null;
    }
    return null;
  };
  const errorIn = (location: string) => new URL(location, 'http://tessick.test').searchParams.get('sso_error');

  async function saveSettings(overrides: Record<string, unknown> = {}) {
    const res = await call('PUT', '/api/v1/admin/sso-settings', {
      enabled: true,
      label: 'Acme SSO',
      issuer: provider.issuer,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      redirect_base: 'http://tessick.test',
      default_role: 'Viewer',
      ...overrides,
    });
    expect(res.statusCode, res.payload).toBe(200);
    return body(res).settings;
  }

  /** The browser's trip: start, the provider (which signs the person in at once), the callback. */
  async function ssoSignIn(claims: Record<string, unknown>, opts: { flowCookie?: string | null } = {}) {
    provider.nextClaims = claims;
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    expect(start.statusCode).toBe(302);
    if (start.headers.location.startsWith('/')) return { error: errorIn(start.headers.location), session: null };
    const flowCookie = opts.flowCookie === undefined ? cookieFrom(start, 'tessick_oidc') : opts.flowCookie;
    const atProvider = await fetch(start.headers.location, { redirect: 'manual' });
    expect(atProvider.status).toBe(302);
    const back = new URL(atProvider.headers.get('location')!);
    expect(back.origin + back.pathname).toBe('http://tessick.test/api/v1/auth/oidc/callback');
    const callback = await app.inject({
      method: 'GET',
      url: back.pathname + back.search,
      headers: flowCookie ? { cookie: `tessick_oidc=${flowCookie}` } : {},
    });
    expect(callback.statusCode).toBe(302);
    return { error: errorIn(callback.headers.location), session: cookieFrom(callback, 'tessick_session'), location: callback.headers.location as string };
  }

  const me = async (session: string) => body(await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: `tessick_session=${session}` } })).user;

  beforeEach(async () => {
    ({ app, db } = await createServer());
    provider = await startFakeOidcProvider();
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'password' } });
    adminToken = body(res).token;
  });
  afterEach(async () => {
    await app.close();
    await provider.close();
  });

  it('is off until set up: the sign-in page gets no button, and start sends people back', async () => {
    expect(body(await app.inject({ method: 'GET', url: '/api/v1/instance' })).sso).toBeNull();
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    expect(start.statusCode).toBe(302);
    expect(errorIn(start.headers.location)).toBe('NOT_CONFIGURED');
  });

  it('signs a new person in, making their account with the default role, and the same account next time', async () => {
    const settings = await saveSettings();
    expect(settings).toMatchObject({ ready: true, has_client_secret: true, redirect_uri: 'http://tessick.test/api/v1/auth/oidc/callback' });
    expect(body(await app.inject({ method: 'GET', url: '/api/v1/instance' })).sso).toEqual({ label: 'Acme SSO' });

    const first = await ssoSignIn({ sub: 'u-1', email: 'jane@acme.test', email_verified: true, preferred_username: 'jane@acme.test' });
    expect(first.error).toBeNull();
    expect(first.location).toBe('/');
    const jane = await me(first.session!);
    expect(jane).toMatchObject({ username: 'jane', email: 'jane@acme.test', global_role: 'Viewer', has_password: false });

    // A second Jane elsewhere gets a username of her own; the first comes back to her account.
    const other = await ssoSignIn({ sub: 'u-2', email: 'jane@other.test', email_verified: true, preferred_username: 'jane' });
    expect((await me(other.session!)).username).toBe('jane2');
    const again = await ssoSignIn({ sub: 'u-1', email: 'jane@acme.test', email_verified: true });
    expect((await me(again.session!)).id).toBe(jane.id);

    // Her account has no password: none signs in with it.
    const pw = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'jane', password: '!sso' } });
    expect(pw.statusCode).toBe(401);

    const created = await db.selectFrom('audit_logs').select(['action', 'diff']).where('action', '=', 'USER_CREATED').execute();
    expect(created.map((r: any) => JSON.parse(r.diff).via)).toEqual(['sso', 'sso']);
    const users = body(await call('GET', '/api/v1/admin/users')).users;
    expect(users.find((u: any) => u.username === 'jane').sso_linked).toBe(true);
    expect(users.find((u: any) => u.username === 'admin').sso_linked).toBe(false);
  });

  it('links an existing account by email only when the address is vouched for', async () => {
    await saveSettings();
    const made = await call('POST', '/api/v1/admin/users', { username: 'bob', email: 'Bob@acme.test', password: 'Right-Pass-123', global_role: 'Test Lead' });
    expect(made.statusCode).toBe(201);

    // The provider doesn't say the email is verified, and the admin doesn't trust it: refused.
    expect((await ssoSignIn({ sub: 'b-1', email: 'bob@acme.test' })).error).toBe('EMAIL_NOT_VERIFIED');

    const linked = await ssoSignIn({ sub: 'b-1', email: 'bob@acme.test', email_verified: true });
    const bob = await me(linked.session!);
    expect(bob).toMatchObject({ username: 'bob', global_role: 'Test Lead', has_password: true });
    expect(await db.selectFrom('audit_logs').select('action').where('action', '=', 'SSO_ACCOUNT_LINKED').execute()).toHaveLength(1);

    // Trusting the provider's addresses links without email_verified (as Entra ID needs).
    await call('POST', '/api/v1/admin/users', { username: 'carol', email: 'carol@acme.test', password: 'Right-Pass-123' });
    await saveSettings({ trust_email: true });
    const carol = await ssoSignIn({ sub: 'c-1', email: 'carol@acme.test' });
    expect((await me(carol.session!)).username).toBe('carol');
  });

  it('refuses disabled accounts, other domains, and people without an account when creating is off', async () => {
    await saveSettings({ allowed_domains: ['acme.test'] });
    expect((await ssoSignIn({ sub: 'x-1', email: 'eve@evil.test', email_verified: true })).error).toBe('DOMAIN_NOT_ALLOWED');
    expect((await ssoSignIn({ sub: 'x-2' })).error).toBe('NO_EMAIL');

    const dan = await ssoSignIn({ sub: 'd-1', email: 'dan@acme.test', email_verified: true });
    const danId = (await me(dan.session!)).id;
    expect((await call('PATCH', `/api/v1/admin/users/${danId}`, { status: 'DISABLED' })).statusCode).toBe(200);
    expect((await ssoSignIn({ sub: 'd-1', email: 'dan@acme.test', email_verified: true })).error).toBe('ACCOUNT_DISABLED');

    await saveSettings({ allowed_domains: ['acme.test'], create_users: false });
    expect((await ssoSignIn({ sub: 'n-1', email: 'new@acme.test', email_verified: true })).error).toBe('NO_ACCOUNT');
  });

  it('refuses a callback without its flow cookie, with a forged one, or with a broken ID token', async () => {
    await saveSettings();
    const claims = { sub: 't-1', email: 'tess@acme.test', email_verified: true };
    expect((await ssoSignIn(claims, { flowCookie: null })).error).toBe('FLOW_EXPIRED');
    expect((await ssoSignIn(claims, { flowCookie: 'not.a.token' })).error).toBe('FLOW_EXPIRED');

    provider.tamper = 'nonce';
    expect((await ssoSignIn(claims)).error).toBe('CHECK_FAILED');
    provider.tamper = 'issuer';
    expect((await ssoSignIn(claims)).error).toBe('CHECK_FAILED');
    provider.tamper = null;

    // A provider that says no (the person cancelled) sends them back with a message.
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/oidc/callback?error=access_denied',
      headers: { cookie: `tessick_oidc=${cookieFrom(start, 'tessick_oidc')}` },
    });
    expect(errorIn(res.headers.location)).toBe('PROVIDER_REFUSED');

    // None of that made an account.
    expect(await db.selectFrom('users').select('id').where('email', '=', 'tess@acme.test').execute()).toHaveLength(0);
  });

  it('with password sign-in for admins only, refuses others only once their password is right', async () => {
    await call('POST', '/api/v1/admin/users', { username: 'pat', email: 'pat@acme.test', password: 'Right-Pass-123', global_role: 'Tester' });
    await saveSettings({ password_sign_in: 'admins' });
    const login = (username: string, password: string) => app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username, password } });

    expect((await login('pat', 'Wrong-Pass-123')).statusCode).toBe(401);
    const refused = await login('pat', 'Right-Pass-123');
    expect(refused.statusCode).toBe(403);
    expect(body(refused)).toMatchObject({ code: 'PASSWORD_SIGN_IN_OFF', sso_label: 'Acme SSO' });
    expect((await login('admin', 'password')).statusCode).toBe(200);

    // Turned off, passwords work for everyone again.
    await saveSettings({ enabled: false, password_sign_in: 'admins' });
    expect((await login('pat', 'Right-Pass-123')).statusCode).toBe(200);
  });

  it("keeps the settings for admins, with the secret encrypted and never returned", async () => {
    const tester = await call('POST', '/api/v1/admin/users', { username: 'tim', email: 'tim@acme.test', password: 'Right-Pass-123', global_role: 'Test Lead' });
    expect(tester.statusCode).toBe(201);
    const timToken = body(await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'tim', password: 'Right-Pass-123' } })).token;
    expect((await call('GET', '/api/v1/admin/sso-settings', undefined, timToken)).statusCode).toBe(403);

    const settings = await saveSettings();
    expect(JSON.stringify(settings)).not.toContain(provider.clientSecret);
    const stored = await db.selectFrom('system_settings').select('value').where('key', '=', 'sso_client_secret').executeTakeFirst();
    expect(stored.value).not.toContain(provider.clientSecret);

    // Left out, the secret is kept; turning SSO on without the essentials, or making everyone an admin, is refused.
    expect((await call('PUT', '/api/v1/admin/sso-settings', { enabled: true, issuer: provider.issuer, client_id: 'x', redirect_base: 'http://tessick.test' })).statusCode).toBe(200);
    const missing = await call('PUT', '/api/v1/admin/sso-settings', { enabled: true, client_secret: '' });
    expect(missing.statusCode).toBe(400);
    expect(body(missing).invalid_params.map((p: any) => p.name).sort()).toEqual(['client_id', 'client_secret', 'issuer', 'redirect_base']);
    const admin = await call('PUT', '/api/v1/admin/sso-settings', { default_role: 'Admin' });
    expect(body(admin).invalid_params).toEqual([{ name: 'default_role', reason: expect.stringContaining('admin role') }]);
    expect((await call('PUT', '/api/v1/admin/sso-settings', { issuer: 'http://login.example.com' })).statusCode).toBe(400);

    const changes = await db.selectFrom('audit_logs').select('diff').where('action', '=', 'SSO_SETTINGS_CHANGED').execute();
    expect(changes.length).toBe(2);
    expect(changes.map((c: any) => c.diff).join()).not.toContain(provider.clientSecret);
  });

  it('checks a provider: what it found, or why it could not', async () => {
    const ok = body(await call('POST', '/api/v1/admin/sso-settings/test', { issuer: provider.issuer }));
    expect(ok.provider).toEqual({ ok: true, issuer: provider.issuer, authorization_endpoint: `${provider.issuer}/authorize`, error: null });
    const nothing = body(await call('POST', '/api/v1/admin/sso-settings/test', { issuer: 'http://127.0.0.1:9/nothing' }));
    expect(nothing.provider).toMatchObject({ ok: false, issuer: null });
    expect(nothing.provider.error).toBeTruthy();
    expect((await call('POST', '/api/v1/admin/sso-settings/test', { issuer: 'ftp://x' })).statusCode).toBe(400);
  });
});
