import { sql, type Kysely } from 'kysely';

/**
 * Issue trackers and issue links (docs/rfc_03_api_and_xml_contracts.md §5.1).
 *
 * - `issue_trackers`: a project's tracker (Jira, GitHub, GitLab, Azure DevOps or a custom link
 *   template), at most one. `settings` is JSON checked by checkTracker (packages/core/src/issues).
 *   No credentials yet: Tessick only links to the tracker and opens its new-issue page.
 * - `issue_links`: an issue linked to a case's execution in a run, as evidence is (run + plan
 *   case), naming the result it was added with; it goes when any of them does. `url` is null only
 *   for a key migrated from TestLink whose tracker couldn't be read.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('issue_trackers')
    .addColumn('project_id', 'varchar(36)', (col) => col.primaryKey().references('projects.id').onDelete('cascade'))
    .addColumn('kind', 'varchar(20)', (col) => col.notNull())
    .addColumn('settings', 'text', (col) => col.notNull())
    .addColumn('updated_by', 'varchar(36)')
    .addColumn('created_at', 'varchar(30)', (col) => col.notNull())
    .addColumn('updated_at', 'varchar(30)', (col) => col.notNull())
    .execute();

  await db.schema
    .createTable('issue_links')
    .addColumn('id', 'varchar(36)', (col) => col.primaryKey())
    .addColumn('project_id', 'varchar(36)', (col) => col.notNull().references('projects.id').onDelete('cascade'))
    .addColumn('test_run_id', 'varchar(36)', (col) => col.notNull().references('test_runs.id').onDelete('cascade'))
    .addColumn('test_plan_case_id', 'varchar(36)', (col) => col.notNull().references('test_plan_cases.id').onDelete('cascade'))
    .addColumn('test_result_id', 'varchar(36)', (col) => col.notNull().references('test_results.id').onDelete('cascade'))
    .addColumn('issue_key', 'varchar(2000)', (col) => col.notNull())
    .addColumn('url', 'varchar(2000)')
    .addColumn('tracker_kind', 'varchar(20)')
    // A user's id, or an API token's (as evidence.uploaded_by).
    .addColumn('created_by', 'varchar(36)', (col) => col.notNull())
    .addColumn('actor_type', 'varchar(20)', (col) => col.notNull())
    .addColumn('created_via', 'varchar(10)', (col) => col.notNull())
    .addColumn('created_at', 'varchar(30)', (col) => col.notNull())
    .addUniqueConstraint('issue_links_execution_key', ['test_run_id', 'test_plan_case_id', 'issue_key'])
    .execute();
  await sql`CREATE INDEX idx_issue_links_plan_case ON issue_links (test_plan_case_id, created_at)`.execute(db);
  await sql`CREATE INDEX idx_issue_links_result ON issue_links (test_result_id)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('issue_links').execute();
  await db.schema.dropTable('issue_trackers').execute();
}
