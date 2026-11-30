import type { Kysely, Selectable } from 'kysely';
import type { Database, IssueLinksTable } from '../types.js';

/**
 * Issue trackers and issue links (migration 020). Checking what's stored is the caller's job
 * (checkTracker and parseIssueReference in packages/core/src/issues).
 */

export type IssueLink = Selectable<IssueLinksTable>;

export interface StoredIssueTracker {
  project_id: string;
  kind: string;
  settings: Record<string, string>;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export class IssueTrackerRepository {
  constructor(private db: Kysely<Database>) {}

  async get(projectId: string): Promise<StoredIssueTracker | undefined> {
    const row = await this.db.selectFrom('issue_trackers').selectAll().where('project_id', '=', projectId).executeTakeFirst();
    return row ? { ...row, settings: JSON.parse(row.settings) } : undefined;
  }

  /** Sets the project's tracker, replacing any it had. */
  async set(projectId: string, kind: string, settings: object, userId: string | null): Promise<StoredIssueTracker> {
    const now = new Date().toISOString();
    const existing = await this.get(projectId);
    const row = { project_id: projectId, kind, settings: JSON.stringify(settings), updated_by: userId, created_at: existing?.created_at ?? now, updated_at: now };
    await this.db
      .insertInto('issue_trackers')
      .values(row)
      .onConflict((oc) => oc.column('project_id').doUpdateSet({ kind: row.kind, settings: row.settings, updated_by: row.updated_by, updated_at: row.updated_at }))
      .execute();
    return { ...row, settings: settings as Record<string, string> };
  }

  async delete(projectId: string): Promise<boolean> {
    const result = await this.db.deleteFrom('issue_trackers').where('project_id', '=', projectId).executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }
}

export class IssueLinkRepository {
  constructor(private db: Kysely<Database>) {}

  async create(row: IssueLink): Promise<IssueLink> {
    await this.db.insertInto('issue_links').values(row).execute();
    return row;
  }

  async findById(id: string): Promise<IssueLink | undefined> {
    return this.db.selectFrom('issue_links').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** The issue already linked to this case's execution under `key`. */
  async findByKey(testRunId: string, testPlanCaseId: string, key: string): Promise<IssueLink | undefined> {
    return this.db
      .selectFrom('issue_links')
      .selectAll()
      .where('test_run_id', '=', testRunId)
      .where('test_plan_case_id', '=', testPlanCaseId)
      .where('issue_key', '=', key)
      .executeTakeFirst();
  }

  /** A case's issues in a run, oldest first. */
  async listForExecution(testRunId: string, testPlanCaseId: string): Promise<IssueLink[]> {
    return this.db
      .selectFrom('issue_links')
      .selectAll()
      .where('test_run_id', '=', testRunId)
      .where('test_plan_case_id', '=', testPlanCaseId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
  }

  /** A run's issues by plan case, oldest first. */
  async listForRun(testRunId: string): Promise<Map<string, IssueLink[]>> {
    const out = new Map<string, IssueLink[]>();
    const rows = await this.db.selectFrom('issue_links').selectAll().where('test_run_id', '=', testRunId).orderBy('created_at').orderBy('id').execute();
    for (const row of rows) out.set(row.test_plan_case_id, [...(out.get(row.test_plan_case_id) ?? []), row]);
    return out;
  }

  /** The issues each of these results was linked with, oldest first. */
  async listForResults(resultIds: string[]): Promise<Map<string, IssueLink[]>> {
    const out = new Map<string, IssueLink[]>();
    if (resultIds.length === 0) return out;
    const rows = await this.db.selectFrom('issue_links').selectAll().where('test_result_id', 'in', resultIds).orderBy('created_at').orderBy('id').execute();
    for (const row of rows) out.set(row.test_result_id, [...(out.get(row.test_result_id) ?? []), row]);
    return out;
  }

  /**
   * Issues linked to the case in its other runs, newest first, each issue once (its latest link),
   * with the run's name: "Linked before".
   */
  async earlierForCase(testCaseId: string, excludingRunId: string, limit: number): Promise<Array<IssueLink & { run_name: string }>> {
    const rows = await this.db
      .selectFrom('issue_links')
      .innerJoin('test_plan_cases', 'test_plan_cases.id', 'issue_links.test_plan_case_id')
      .innerJoin('test_runs', 'test_runs.id', 'issue_links.test_run_id')
      .selectAll('issue_links')
      .select('test_runs.name as run_name')
      .where('test_plan_cases.test_case_id', '=', testCaseId)
      .where('issue_links.test_run_id', '<>', excludingRunId)
      .orderBy('issue_links.created_at', 'desc')
      .orderBy('issue_links.id', 'desc')
      .limit(limit * 10)
      .execute();
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.issue_key) && seen.add(r.issue_key)).slice(0, limit);
  }

  async countForExecution(testRunId: string, testPlanCaseId: string): Promise<number> {
    const row = await this.db
      .selectFrom('issue_links')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('test_run_id', '=', testRunId)
      .where('test_plan_case_id', '=', testPlanCaseId)
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('issue_links').where('id', '=', id).execute();
  }
}
