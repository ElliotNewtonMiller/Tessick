import type { Kysely } from 'kysely';

/**
 * Single sign-on (OpenID Connect): which provider identity is which user. One row per
 * (issuer, subject), the provider's own id for the person, made the first time they sign in
 * with SSO. The settings themselves are in system_settings (services/sso.ts).
 */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('user_identities')
    .addColumn('id', 'varchar(36)', (col) => col.primaryKey())
    .addColumn('user_id', 'varchar(36)', (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('issuer', 'varchar(500)', (col) => col.notNull())
    .addColumn('subject', 'varchar(255)', (col) => col.notNull())
    .addColumn('email', 'varchar(255)')
    .addColumn('created_at', 'varchar(30)', (col) => col.notNull())
    .addColumn('last_sign_in_at', 'varchar(30)', (col) => col.notNull())
    .addUniqueConstraint('user_identities_issuer_subject', ['issuer', 'subject'])
    .execute();
  await db.schema.createIndex('idx_user_identities_user').on('user_identities').column('user_id').execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('user_identities').execute();
}
