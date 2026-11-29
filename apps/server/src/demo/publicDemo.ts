import type { Kysely } from 'kysely';
import type { Database } from '@tessick/db';
import { RoleRepository, UserRepository, hashPassword } from '@tessick/db';
import { DEFAULT_ROLE_PERMISSIONS } from '@tessick/core';

/**
 * Public demo mode (TESSICK_DEMO=public, deploy/public-demo/): everyone on the internet signs in
 * as one shared account, which the sign-in page shows. It's a Test Lead without what sends
 * things off the server (webhooks, report emails), plus creating projects so an import can be
 * tried in a project of its own. Nothing in Administration besides API tokens, and no deleting
 * projects. The routes refuse changing its password, username or email, and wrong passwords
 * never lock it (routes/auth.ts), so no visitor can take it from the others. The demo is reset
 * from scratch every night (deploy/public-demo/).
 */
export const PUBLIC_DEMO_USERNAME = 'demo';
export const PUBLIC_DEMO_PASSWORD = 'tessick-public-demo';
export const PUBLIC_DEMO_ROLE = 'Demo Visitor';

const OUTBOUND = ['WEBHOOK_MANAGE', 'REPORT_EMAIL'];
export const PUBLIC_DEMO_PERMISSIONS = [
  ...DEFAULT_ROLE_PERMISSIONS['Test Lead'].filter((key) => !OUTBOUND.includes(key)),
  'PROJECT_CREATE',
];

/**
 * Makes sure the demo account is there as it should be: its role with exactly these
 * permissions, and the account active, unlocked, with the demo password and that role.
 * Run at every start, so an account changed by hand (or an older version) comes back right.
 * Returns the account's id.
 */
export async function ensurePublicDemoAccount(db: Kysely<Database>): Promise<string> {
  const roles = new RoleRepository(db);
  const role = (await roles.listRoles()).find((r) => r.name === PUBLIC_DEMO_ROLE);
  const description = "The public demo's shared account: a Test Lead that can't send anything off the server.";
  if (!role) {
    await roles.createRole({ name: PUBLIC_DEMO_ROLE, description, permission_keys: PUBLIC_DEMO_PERMISSIONS });
  } else {
    await roles.updateRole(role.id, { description, permission_keys: PUBLIC_DEMO_PERMISSIONS });
  }

  const users = new UserRepository(db);
  const existing = await users.findByUsernameOrEmail(PUBLIC_DEMO_USERNAME);
  if (!existing) {
    const created = await users.create({
      username: PUBLIC_DEMO_USERNAME,
      email: 'demo@demo.tessick.invalid',
      password: PUBLIC_DEMO_PASSWORD,
      global_role: PUBLIC_DEMO_ROLE,
    });
    return created.id;
  }

  await db
    .updateTable('users')
    .set({
      password_hash: await hashPassword(PUBLIC_DEMO_PASSWORD),
      status: 'ACTIVE',
      must_change_password: false,
      failed_login_count: 0,
      locked_until: null,
      updated_at: new Date().toISOString(),
    })
    .where('id', '=', existing.id)
    .execute();
  await roles.assignGlobalRole(existing.id, PUBLIC_DEMO_ROLE);
  await db.deleteFrom('user_permission_overrides').where('user_id', '=', existing.id).execute();
  await db.deleteFrom('user_project_roles').where('user_id', '=', existing.id).execute();
  return existing.id;
}
