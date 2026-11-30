import type { FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import { IssueLinkRepository, IssueTrackerRepository, type Database, type IssueLink } from '@tessick/db';
import { MAX_ISSUE_LINKS_PER_EXECUTION, parseIssueReference, trackerLabel, type IssueTracker, type IssueTrackerKind } from '@tessick/core';
import type { AuthenticatedUser } from '../middleware/auth.js';
import { actorType } from '../audit.js';
import { actorNames } from './actorNames.js';
import { findExecution, viaOf } from './evidence.js';
import { EvidenceRefused } from '../storage/spool.js';

/**
 * Issue links (docs/rfc_03_api_and_xml_contracts.md §5.1): an issue in the project's tracker
 * linked to a case's execution in a run, as evidence is, naming the result it was added with.
 * Shared by the routes (routes/issueLinks.ts), results and reports.
 */

const LINK_WHAT = 'an issue link';
/** How many earlier issues "Linked before" shows. */
const EARLIER_LIMIT = 5;

/** The project's tracker, or null. */
export async function loadTracker(db: Kysely<Database>, projectId: string): Promise<IssueTracker | null> {
  const row = await new IssueTrackerRepository(db).get(projectId);
  return row ? { kind: row.kind as IssueTrackerKind, settings: row.settings } : null;
}

/** The tracker as the API shows it. */
export function presentTracker(row: { kind: string; settings: Record<string, string>; updated_at: string }) {
  const tracker = { kind: row.kind as IssueTrackerKind, settings: row.settings };
  return { kind: tracker.kind, label: trackerLabel(tracker), settings: tracker.settings, updated_at: row.updated_at };
}

/** Whether `user` may remove a link (decided with Elliot): whoever linked it, or anyone with EXECUTE_OVERWRITE. */
export function mayUnlinkIssue(user: Pick<AuthenticatedUser, 'id' | 'permissions'>, link: Pick<IssueLink, 'created_by'>): boolean {
  return link.created_by === user.id || user.permissions.includes('EXECUTE_OVERWRITE') || user.permissions.includes('SYSTEM_ADMIN');
}

/**
 * Whether `user` may link an issue to the case's execution now, and if not why: the checks a link
 * makes. A run that has closed still takes links (bugs are often filed later); a retired case doesn't.
 */
export async function canLinkIssue(
  db: Kysely<Database>,
  user: Pick<AuthenticatedUser, 'permissions'>,
  input: { runId: string; caseId: string }
): Promise<{ allowed: boolean; code: string | null; reason: string | null }> {
  if (!user.permissions.includes('EXECUTE_RUN') && !user.permissions.includes('SYSTEM_ADMIN')) {
    return { allowed: false, code: 'FORBIDDEN', reason: "Your role can't link issues: it needs EXECUTE_RUN." };
  }
  try {
    await findExecution(db, input, LINK_WHAT);
    return { allowed: true, code: null, reason: null };
  } catch (err) {
    if (!(err instanceof EvidenceRefused)) throw err;
    return { allowed: false, code: err.code, reason: err.message };
  }
}

/**
 * Links `issue` (a key or a link) to the case's execution: its latest result, or `resultId`. The
 * same issue already there is answered, not added.
 */
export async function linkIssue(
  db: Kysely<Database>,
  request: FastifyRequest,
  input: { runId: string; caseId: string; resultId?: string; issue: unknown }
): Promise<{ link: IssueLink; duplicate: boolean }> {
  const target = await findExecution(db, input, LINK_WHAT);
  const tracker = await loadTracker(db, target.projectId);
  const reference = parseIssueReference(tracker, input.issue);
  if (!reference.ok) throw new EvidenceRefused(400, 'INVALID_ISSUE', reference.reason, { invalid_params: [{ name: 'issue', reason: reference.reason }] });
  const repo = new IssueLinkRepository(db);
  const existing = await repo.findByKey(target.run.id, target.planCaseId, reference.key);
  if (existing) return { link: existing, duplicate: true };
  if ((await repo.countForExecution(target.run.id, target.planCaseId)) >= MAX_ISSUE_LINKS_PER_EXECUTION) {
    throw new EvidenceRefused(409, 'ISSUE_LINK_LIMIT', `A case's execution can have at most ${MAX_ISSUE_LINKS_PER_EXECUTION} linked issues.`);
  }
  const user = request.user!;
  const link = await repo.create({
    id: uuidv7(),
    project_id: target.projectId,
    test_run_id: target.run.id,
    test_plan_case_id: target.planCaseId,
    test_result_id: target.result.id,
    issue_key: reference.key,
    url: reference.url,
    tracker_kind: reference.url && tracker && reference.key !== reference.url ? tracker.kind : null,
    created_by: user.id,
    actor_type: actorType(user),
    created_via: viaOf(request),
    created_at: new Date().toISOString(),
  });
  return { link, duplicate: false };
}

/** Issue links as the API shows them (the IssueLink schema). */
export async function presentIssueLinks(db: Kysely<Database>, rows: IssueLink[], extra: (l: IssueLink) => Record<string, unknown> = () => ({})) {
  const caseIds = new Map<string, string>();
  const planCaseIds = [...new Set(rows.map((r) => r.test_plan_case_id))];
  if (planCaseIds.length) {
    for (const link of await db.selectFrom('test_plan_cases').select(['id', 'test_case_id']).where('id', 'in', planCaseIds).execute()) caseIds.set(link.id, link.test_case_id);
  }
  const names = await actorNames(db, rows.map((r) => r.created_by));
  return rows.map((l) => ({
    id: l.id,
    test_run_id: l.test_run_id,
    test_case_id: caseIds.get(l.test_plan_case_id) ?? null,
    test_result_id: l.test_result_id,
    issue_key: l.issue_key,
    url: l.url,
    tracker_kind: l.tracker_kind,
    created_by: names.get(l.created_by) ?? l.created_by,
    created_by_id: l.created_by,
    created_via: l.created_via,
    created_at: l.created_at,
    ...extra(l),
  }));
}

/** An issue as reports and results list it. */
export const issueBrief = (l: Pick<IssueLink, 'issue_key' | 'url'>) => ({ key: l.issue_key, url: l.url });

/** Issues linked to the case in its other runs: "Linked before". */
export async function earlierIssues(db: Kysely<Database>, testCaseId: string, excludingRunId: string) {
  const rows = await new IssueLinkRepository(db).earlierForCase(testCaseId, excludingRunId, EARLIER_LIMIT);
  return rows.map((r) => ({ issue_key: r.issue_key, url: r.url, test_run_id: r.test_run_id, run_name: r.run_name, created_at: r.created_at }));
}
