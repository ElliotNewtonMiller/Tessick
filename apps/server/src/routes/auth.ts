import type { FastifyInstance } from 'fastify';
import { SESSION_IDLE_SECONDS, SESSION_MAX_SECONDS } from '../sessionLifetime.js';
import type { Kysely } from 'kysely';
import type { Database } from '@tessick/db';
import { UserRepository, RoleRepository, SessionRepository, UserApiKeyRepository } from '@tessick/db';
import { signJwt, verifyJwt } from '@tessick/core';
import { authenticateRequest } from '../middleware/auth.js';
import { clearSessionCookie, passesCsrfCheck, requestCredential, setSessionCookie } from '../sessionCookie.js';
import {
  ACCOUNT_LOCK_SECONDS,
  ACCOUNT_LOCK_THRESHOLD,
  IpFailureLimiter,
  accountLockSecondsLeft,
  describeWait,
} from '../services/loginThrottle.js';
import { requestOrigin, type RequestOrigin } from '../audit.js';

import { sendError } from '../errors.js';
import { loadSsoSettings, ssoReady } from '../services/sso.js';
import { loginSchema, logoutSchema, getMeSchema, patchMeSchema, getTestLinkKeySchema, createTestLinkKeySchema, deleteTestLinkKeySchema } from '../openapi/areas/auth.js';
/** How long a sign-in lasts (the login token and its session expire together). */

export interface AuthRouteOptions {
  /** Public demo mode's shared account (demo/publicDemo.ts): never locked, and its details can't be changed. */
  publicDemoUserId?: string | null;
}

export async function registerAuthRoutes(app: FastifyInstance, db: Kysely<Database>, jwtSecret: string, options: AuthRouteOptions = {}) {
  const isPublicDemoAccount = (userId: string) => Boolean(options.publicDemoUserId) && userId === options.publicDemoUserId;
  const userRepo = new UserRepository(db);
  const roleRepo = new RoleRepository(db);
  const sessionRepo = new SessionRepository(db);
  const ipLimiter = new IpFailureLimiter();

  const tooManyAttempts = (reply: any, seconds: number, code: string, error: string) =>
    sendError(reply.header('Retry-After', String(seconds)), 429, error, { code: code, retry_after_seconds: seconds });

  const accountLocked = (reply: any, seconds: number) =>
    tooManyAttempts(
      reply,
      seconds,
      'ACCOUNT_LOCKED',
      `This account is locked after too many failed sign-in attempts. Try again in ${describeWait(seconds)}, or ask an administrator to unlock it.`
    );

  /** Counts a wrong password against the account; logs it in the audit log when that locks it. */
  async function recordAccountFailure(userId: string, origin: RequestOrigin): Promise<void> {
    // Anyone could lock the public demo's shared account for everyone; the per-address limit still applies.
    if (isPublicDemoAccount(userId)) return;
    const lockedUntil = await userRepo.recordFailedLogin(userId, ACCOUNT_LOCK_THRESHOLD, ACCOUNT_LOCK_SECONDS);
    if (!lockedUntil) return;
    await db
      .insertInto('audit_logs')
      .values({
        id: crypto.randomUUID(),
        actor_id: userId,
        actor_type: 'SYSTEM',
        action: 'ACCOUNT_LOCKED',
        resource_type: 'user',
        resource_id: userId,
        diff: JSON.stringify({ locked_until: lockedUntil, reason: 'TOO_MANY_FAILED_SIGN_INS' }),
        ...origin,
        created_at: new Date().toISOString(),
      })
      .execute();
  }

  // POST /api/v1/auth/login
  app.post('/api/v1/auth/login', { schema: loginSchema }, async (request, reply) => {
    const { username, email, password, session: sessionMode } = (request.body as any) || {};
    const identifier = username || email;

    if (!identifier || !password) {
      return sendError(reply, 400, 'Username/email and password are required');
    }
    // `session: "cookie"` (the web app): the token goes into an HttpOnly cookie and is left out
    // of the response, so page scripts never see it. Needs the same header as other
    // cookie-authenticated changes, so another site can't sign a browser into an account.
    const useCookie = sessionMode === 'cookie';
    if (useCookie && !passesCsrfCheck(request)) {
      return sendError(reply, 403, 'Cookie sign-in requires the X-Tessick-Client header.', { code: 'CSRF_HEADER_MISSING' });
    }

    // Guessing limits (services/loginThrottle.ts): this address, then this account.
    const ip = request.ip;
    const ipWait = ipLimiter.retryAfterSeconds(ip);
    if (ipWait > 0) {
      return tooManyAttempts(
        reply,
        ipWait,
        'TOO_MANY_ATTEMPTS',
        `Too many failed sign-in attempts from your network. Try again in ${describeWait(ipWait)}.`
      );
    }
    const account = await userRepo.findByUsernameOrEmail(identifier);
    const lockWait = accountLockSecondsLeft(account?.locked_until);
    if (account && lockWait > 0) {
      ipLimiter.recordFailure(ip); // not checked against the password, but still an attempt
      return accountLocked(reply, lockWait);
    }

    const user = await userRepo.verifyCredentials(identifier, password);
    if (!user) {
      ipLimiter.recordFailure(ip);
      if (account && account.status !== 'DISABLED') await recordAccountFailure(account.id, requestOrigin(request));
      return sendError(reply, 401, 'Invalid credentials or user account disabled');
    }
    if (user.failed_login_count > 0 || user.locked_until) await userRepo.resetLoginFailures(user.id);

    const globalRole = await roleRepo.getUserGlobalRole(user.id);
    const permissions = await roleRepo.evaluatePermissions(user.id);

    // With single sign-on set to admins only (services/sso.ts), everyone else signs in through
    // the provider. Checked after the password, so the answer says nothing about accounts.
    const sso = await loadSsoSettings(db);
    if (ssoReady(sso) && sso.password_sign_in === 'admins' && !permissions.includes('SYSTEM_ADMIN')) {
      return sendError(reply, 403, `Sign in with ${sso.label} instead: password sign-in is only for admins here.`, {
        code: 'PASSWORD_SIGN_IN_OFF',
        sso_label: sso.label,
      });
    }

    // Each sign-in gets a server-side session the token names (`sid`), so it can be ended
    // before the token expires -- see SessionRepository and authenticateRequest.
    // The token and cookie last the maximum; the session ends sooner if it goes unused for
    // SESSION_IDLE_SECONDS (each request extends it -- see sessionLifetime.ts).
    const session = await sessionRepo.create(user.id, SESSION_IDLE_SECONDS);
    const token = signJwt({ sub: user.id, username: user.username, sid: session.id }, jwtSecret, SESSION_MAX_SECONDS);

    if (useCookie) setSessionCookie(request, reply, token, SESSION_MAX_SECONDS);
    return reply.status(200).send({
      ...(useCookie ? {} : { token }),
      // When to sign in again: at the latest by expires_at, sooner if unused for the idle timeout.
      expires_at: new Date(Date.now() + SESSION_MAX_SECONDS * 1000).toISOString(),
      idle_timeout_seconds: SESSION_IDLE_SECONDS,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        global_role: globalRole,
        permissions,
        must_change_password: user.must_change_password,
      },
    });
  });

  // POST /api/v1/auth/logout -- ends the caller's session, so its token stops working, and
  // clears the web app's session cookie. Always answers 200 (signing out with a missing or
  // already-dead token is still "signed out").
  app.post('/api/v1/auth/logout', { schema: logoutSchema }, async (request, reply) => {
    const credential = requestCredential(request);
    const result = credential ? verifyJwt(credential.token, jwtSecret) : null;
    clearSessionCookie(request, reply);
    const sessionId = result?.valid ? result.payload?.sid : undefined;
    if (typeof sessionId === 'string' && (await sessionRepo.findActive(sessionId, result!.payload!.sub))) {
      await sessionRepo.revoke(sessionId);
    }
    return reply.status(200).send({ message: 'Successfully logged out' });
  });

  // GET /api/v1/auth/me
  app.get('/api/v1/auth/me', { schema: getMeSchema }, async (request, reply) => {
    const user = await authenticateRequest(request, reply, db, jwtSecret);
    if (!user) return;
    if ((user as any).api_token) return reply.status(200).send({ user });

    // False for an account with no password: one made by single sign-on (`!sso`), or migrated
    // from TestLink before an admin set one (`!testlink-migrated`).
    const hash = (await userRepo.findById(user.id))?.password_hash ?? '';
    return reply.status(200).send({ user: { ...user, has_password: hash !== '' && !hash.startsWith('!') } });
  });

  // Your TestLink API key: what Dave's TestLink REST API clients send as APIKEY to Tessick's
  // TestLink-compatible API (testlinkCompat/). One per user, shown once when made; making a new
  // one replaces it. API tokens can't reach these routes (they're outside any project).
  const testLinkKeys = new UserApiKeyRepository(db);
  const auditKey = async (request: any, actorId: string, action: 'TESTLINK_KEY_CREATED' | 'TESTLINK_KEY_REVOKED', userId: string) => {
    await db
      .insertInto('audit_logs')
      .values({
        id: crypto.randomUUID(),
        actor_id: actorId,
        actor_type: 'USER',
        action,
        resource_type: 'user',
        resource_id: userId,
        diff: JSON.stringify({}),
        ...requestOrigin(request),
        created_at: new Date().toISOString(),
      })
      .execute();
  };

  app.get('/api/v1/auth/me/testlink-key', { schema: getTestLinkKeySchema }, async (request, reply) => {
    const user = await authenticateRequest(request, reply, db, jwtSecret);
    if (!user) return;
    return { testlink_key: (await testLinkKeys.getForUser(user.id)) ?? null };
  });

  app.post('/api/v1/auth/me/testlink-key', { schema: createTestLinkKeySchema }, async (request, reply) => {
    const user = await authenticateRequest(request, reply, db, jwtSecret);
    if (!user) return;
    const { plaintext, key } = await testLinkKeys.create(user.id);
    await auditKey(request, user.id, 'TESTLINK_KEY_CREATED', user.id);
    return reply.status(201).send({ testlink_key: key, plaintext });
  });

  app.delete('/api/v1/auth/me/testlink-key', { schema: deleteTestLinkKeySchema }, async (request, reply) => {
    const user = await authenticateRequest(request, reply, db, jwtSecret);
    if (!user) return;
    if (await testLinkKeys.revoke(user.id)) await auditKey(request, user.id, 'TESTLINK_KEY_REVOKED', user.id);
    return reply.status(204).send();
  });

  // PATCH /api/v1/auth/me - Self-service username, email & password update (only what the body names)
  app.patch('/api/v1/auth/me', { schema: patchMeSchema }, async (request, reply) => {
    const activeUser = await authenticateRequest(request, reply, db, jwtSecret);
    if (!activeUser) return;
    if (isPublicDemoAccount(activeUser.id)) {
      return sendError(reply, 403, "This is the public demo's shared account, so its password, username and email can't be changed.", {
        code: 'DEMO_ACCOUNT',
      });
    }

    const { username: newUsername, password: newPassword, email: newEmail, current_password: currentPassword } = (request.body as any) || {};

    // A new password needs the current one, so a stolen session token alone can't take over
    // the account.
    // Wrong guesses here count toward the same account lock as sign-in.
    if (newPassword) {
      if (!currentPassword) {
        return sendError(reply, 400, 'Enter your current password to set a new one.', { code: 'CURRENT_PASSWORD_REQUIRED' });
      }
      const self = await userRepo.findById(activeUser.id);
      const lockWait = accountLockSecondsLeft(self?.locked_until);
      if (lockWait > 0) return accountLocked(reply, lockWait);
      if (!(await userRepo.isCurrentPassword(activeUser.id, currentPassword))) {
        await recordAccountFailure(activeUser.id, requestOrigin(request));
        return sendError(reply, 403, 'Your current password is incorrect.', { code: 'CURRENT_PASSWORD_INCORRECT' });
      }
      if (self && self.failed_login_count > 0) await userRepo.resetLoginFailures(activeUser.id);
    }

    // A user who must change their password (e.g. the first admin's generated one) has to pick
    // a new, different one; that's the only change they can make until they do.
    if (activeUser.must_change_password) {
      if (!newPassword) {
        return sendError(reply, 400, 'Choose a new password before continuing.', { code: 'PASSWORD_CHANGE_REQUIRED' });
      }
      if (await userRepo.isCurrentPassword(activeUser.id, newPassword)) {
        return sendError(reply, 400, 'The new password must be different from the current one.', { code: 'PASSWORD_UNCHANGED' });
      }
    }

    if (newUsername && newUsername !== activeUser.username) {
      const globalRole = await roleRepo.getUserGlobalRole(activeUser.id);
      const permissions = await roleRepo.evaluatePermissions(activeUser.id);
      const isAdmin =
        globalRole === 'Admin' ||
        permissions.includes('SYSTEM_ADMIN') ||
        permissions.includes('USER_MANAGE');

      if (!isAdmin) {
        return sendError(reply, 403, 'Only administrators can change usernames.');
      }
    }

    try {
      const updatedUser = await userRepo.updateCredentials({
        userId: activeUser.id,
        newUsername,
        newEmail,
        newPassword,
      });

      // A new password ends every other sign-in of this account (this one stays).
      const endedSessions = newPassword ? await sessionRepo.revokeAllForUser(activeUser.id, activeUser.session_id) : 0;

      // Audit credential change
      const now = new Date().toISOString();
      await db
        .insertInto('audit_logs')
        .values({
          id: crypto.randomUUID(),
          actor_id: activeUser.id,
          actor_type: 'USER',
          action: 'CREDENTIALS_CHANGED',
          resource_type: 'user',
          resource_id: activeUser.id,
          diff: JSON.stringify({ username: updatedUser.username, email: updatedUser.email, password_changed: !!newPassword, other_sessions_ended: endedSessions }),
          ...requestOrigin(request),
          created_at: now,
        })
        .execute();

      const globalRole = await roleRepo.getUserGlobalRole(updatedUser.id);
      const permissions = await roleRepo.evaluatePermissions(updatedUser.id);

      return reply.status(200).send({
        user: {
          id: updatedUser.id,
          username: updatedUser.username,
          email: updatedUser.email,
          global_role: globalRole,
          permissions,
          must_change_password: updatedUser.must_change_password,
        },
      });
    } catch (err: any) {
      if (err.message?.startsWith('PASSWORD_POLICY_VIOLATION')) {
        return sendError(reply, 400, err.message);
      }
      throw err; // unexpected: the global error handler logs it and answers 500
    }
  });
}
