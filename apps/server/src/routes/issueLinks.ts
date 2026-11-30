import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Kysely } from 'kysely';
import { IssueLinkRepository, IssueTrackerRepository, type Database } from '@tessick/db';
import { checkTracker } from '@tessick/core';
import { requireAnyPermission, requirePermission, EXECUTION_READ_PERMISSIONS } from '../middleware/auth.js';
import { writeAudit } from '../audit.js';
import { sendError } from '../errors.js';
import { EvidenceRefused } from '../storage/spool.js';
import { canLinkIssue, earlierIssues, linkIssue, mayUnlinkIssue, presentIssueLinks, presentTracker } from '../services/issueLinks.js';
import * as S from '../openapi/areas/issues.js';

/**
 * Issue trackers and issue links (docs/rfc_03_api_and_xml_contracts.md §5.1). A project names
 * its tracker (Jira, GitHub, GitLab, Azure DevOps or a custom link template); testers link the
 * issues they file to a case's execution in a run. Tessick never calls the tracker: it keeps
 * keys and links, and the web app opens the tracker's own new-issue page, filled in.
 */
export async function registerIssueLinkRoutes(app: FastifyInstance, db: Kysely<Database>, jwtSecret: string) {
  const trackers = new IssueTrackerRepository(db);
  const links = new IssueLinkRepository(db);
  const executionRead = requireAnyPermission(EXECUTION_READ_PERMISSIONS, db, jwtSecret);
  // Editing a project uses PROJECT_CREATE (routes/projects.ts); a tracker is part of a project's setup.
  const manageProject = requirePermission('PROJECT_CREATE', db, jwtSecret);

  const refused = (reply: FastifyReply, err: unknown) => {
    if (err instanceof EvidenceRefused) return sendError(reply, err.status, err.message, { code: err.code, ...err.extra });
    throw err;
  };

  // ---- A project's tracker ----

  app.get('/api/v1/projects/:projectId/issue-tracker', { schema: S.getTrackerSchema, preHandler: executionRead }, async (request) => {
    const row = await trackers.get((request.params as { projectId: string }).projectId);
    return { issue_tracker: row ? presentTracker(row) : null };
  });

  app.put('/api/v1/projects/:projectId/issue-tracker', { schema: S.putTrackerSchema, preHandler: manageProject }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const checked = checkTracker(request.body);
    if (!checked.ok) {
      return sendError(reply, 400, `The tracker's settings aren't right: ${checked.problems.map((p) => `${p.name} ${p.reason}`).join('; ')}.`, {
        code: 'INVALID_REQUEST',
        invalid_params: checked.problems,
      });
    }
    const before = await trackers.get(projectId);
    const row = await db.transaction().execute(async (trx) => {
      const saved = await new IssueTrackerRepository(trx).set(projectId, checked.tracker.kind, checked.tracker.settings, request.user!.id);
      await writeAudit(trx, request, {
        action: 'ISSUE_TRACKER_CHANGED',
        resourceType: 'project',
        resourceId: projectId,
        projectId,
        diff: { from: before ? { kind: before.kind, settings: before.settings } : null, to: checked.tracker },
      });
      return saved;
    });
    return { issue_tracker: presentTracker(row) };
  });

  app.delete('/api/v1/projects/:projectId/issue-tracker', { schema: S.deleteTrackerSchema, preHandler: manageProject }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const before = await trackers.get(projectId);
    if (!before) return sendError(reply, 404, 'This project has no issue tracker set.');
    await db.transaction().execute(async (trx) => {
      await new IssueTrackerRepository(trx).delete(projectId);
      await writeAudit(trx, request, {
        action: 'ISSUE_TRACKER_CHANGED',
        resourceType: 'project',
        resourceId: projectId,
        projectId,
        diff: { from: { kind: before.kind, settings: before.settings }, to: null },
      });
    });
    return reply.code(204).send();
  });

  // ---- A case's issues in a run ----

  app.get('/api/v1/runs/:runId/cases/:caseId/issues', { schema: S.listExecutionIssuesSchema, preHandler: executionRead }, async (request, reply) => {
    const { runId, caseId } = request.params as { runId: string; caseId: string };
    const run = await db.selectFrom('test_runs').select(['id', 'test_plan_id']).where('id', '=', runId).executeTakeFirst();
    if (!run) return sendError(reply, 404, 'Run not found');
    const planCases = await db.selectFrom('test_plan_cases').select('id').where('test_plan_id', '=', run.test_plan_id).where('test_case_id', '=', caseId).execute();
    if (!planCases.length) return sendError(reply, 404, "The case isn't in this run's plan.");
    const rows = (await Promise.all(planCases.map((pc) => links.listForExecution(runId, pc.id)))).flat();
    const user = request.user!;
    return {
      issue_links: await presentIssueLinks(db, rows, (l) => ({ can_delete: mayUnlinkIssue(user, l) && user.permissions.some((p) => ['EXECUTE_RUN', 'EXECUTE_OVERWRITE', 'SYSTEM_ADMIN'].includes(p)) })),
      earlier: await earlierIssues(db, caseId, runId),
      can_add: await canLinkIssue(db, user, { runId, caseId }),
    };
  });

  app.post(
    '/api/v1/runs/:runId/cases/:caseId/issues',
    { schema: S.linkIssueSchema, preHandler: requirePermission('EXECUTE_RUN', db, jwtSecret) },
    async (request, reply) => {
      const { runId, caseId } = request.params as { runId: string; caseId: string };
      const body = request.body as { issue: string; test_result_id?: string };
      try {
        const { link, duplicate } = await linkIssue(db, request, { runId, caseId, resultId: body.test_result_id, issue: body.issue });
        const [presented] = await presentIssueLinks(db, [link], () => ({ duplicate }));
        return reply.code(duplicate ? 200 : 201).send({ issue_link: presented });
      } catch (err) {
        return refused(reply, err);
      }
    }
  );

  app.delete(
    '/api/v1/issue-links/:issueLinkId',
    { schema: S.unlinkIssueSchema, preHandler: requireAnyPermission(['EXECUTE_RUN', 'EXECUTE_OVERWRITE'], db, jwtSecret) },
    async (request, reply) => {
      const found = await links.findById((request.params as { issueLinkId: string }).issueLinkId);
      if (!found) return sendError(reply, 404, 'Issue link not found');
      if (!mayUnlinkIssue(request.user!, found)) {
        return sendError(reply, 403, 'Only whoever linked the issue, or someone with EXECUTE_OVERWRITE, can remove it.', {
          code: 'FORBIDDEN',
          required_permission: 'EXECUTE_OVERWRITE',
        });
      }
      await links.delete(found.id);
      return reply.code(204).send();
    }
  );
}
