import { ISSUE_TRACKER_KINDS, MAX_ISSUE_LINKS_PER_EXECUTION, MAX_ISSUE_REFERENCE } from '@tessick/core';
import { authedErrors, handlerValidated, idParams, oneOf, NO_CONTENT } from '../schemas.js';

/** Route schemas for routes/issueLinks.ts: a project's issue tracker, and issues linked to executions. */

const TAGS = ['Issue links'];

const trackerSettings = {
  type: 'object',
  description:
    'JIRA: `url` (the site), optional `project_key` (so a bare number means KEY-12) and `project_id` + `issue_type_id` (numeric, to fill in the create page). ' +
    'GITHUB: `url` (the repository). GITLAB: `url` (the project). AZURE_DEVOPS: `url` (the project, https://dev.azure.com/org/project) and `work_item_type` (default Bug). ' +
    'CUSTOM: `link_template` with `{id}`, optional `new_issue_template` with `{title}` and `{body}`, optional `name`.',
  properties: {
    url: { type: 'string' },
    project_key: { type: 'string' },
    project_id: { type: 'string' },
    issue_type_id: { type: 'string' },
    work_item_type: { type: 'string' },
    name: { type: 'string' },
    link_template: { type: 'string' },
    new_issue_template: { type: 'string' },
  },
};

const tracker = {
  type: ['object', 'null'],
  description: "The project's tracker; null when none is set",
  required: ['kind', 'label', 'settings', 'updated_at'],
  properties: {
    kind: oneOf(ISSUE_TRACKER_KINDS),
    label: { type: 'string', description: 'Its name as shown: "Jira", or a custom tracker\'s name' },
    settings: trackerSettings,
    updated_at: { type: 'string' },
  },
};

const trackerAnswer = (description: string) => ({ description, type: 'object', required: ['issue_tracker'], properties: { issue_tracker: tracker } });

export const getTrackerSchema = {
  tags: TAGS,
  summary: "A project's issue tracker",
  description: 'Which tracker the project files bugs in, for linking keys and opening its new-issue page. Needs `SPEC_VIEW` or `EXECUTE_RUN`.',
  params: idParams('projectId'),
  response: { 200: trackerAnswer('The tracker, or null'), ...authedErrors(404) },
};

export const putTrackerSchema = {
  tags: TAGS,
  summary: "Set a project's issue tracker",
  operationId: 'setProjectIssueTracker',
  description:
    'Sets or replaces the tracker. Tessick never calls it and keeps no credentials: it builds issue links and the tracker\'s new-issue page from these settings. ' +
    'Addresses must be http(s), without a user name or password. Recorded in the Security Audit Log (`ISSUE_TRACKER_CHANGED`). Needs `PROJECT_CREATE` (as editing a project).',
  params: idParams('projectId'),
  body: handlerValidated({
    type: 'object',
    required: ['kind', 'settings'],
    properties: { kind: oneOf(ISSUE_TRACKER_KINDS), settings: trackerSettings },
  }),
  response: { 200: trackerAnswer('The tracker as kept (addresses tidied, keys uppercased)'), ...authedErrors(404) },
};

export const deleteTrackerSchema = {
  tags: TAGS,
  summary: "Remove a project's issue tracker",
  description: 'Issues already linked keep their links. Needs `PROJECT_CREATE`.',
  params: idParams('projectId'),
  response: { 204: NO_CONTENT, ...authedErrors(404) },
};

const issueLink = {
  type: 'object',
  description: "An issue linked to a case's execution in a run",
  required: ['id', 'test_run_id', 'test_case_id', 'test_result_id', 'issue_key', 'url', 'tracker_kind', 'created_by', 'created_by_id', 'created_via', 'created_at'],
  properties: {
    id: { type: 'string' },
    test_run_id: { type: 'string' },
    test_case_id: { type: ['string', 'null'] },
    test_result_id: { type: 'string', description: 'The result it was linked with' },
    issue_key: { type: 'string', description: 'SHOP-12, #12, acme/api#5, 12, or the link itself for an issue outside the tracker' },
    url: { type: ['string', 'null'], description: 'The issue; null only for a key migrated from TestLink whose tracker was unknown' },
    tracker_kind: oneOf(ISSUE_TRACKER_KINDS, "The tracker the key is in; null for a plain link", true),
    created_by: { type: 'string', description: 'The username, or "<name> (API token)"' },
    created_by_id: { type: 'string' },
    created_via: oneOf(['UI', 'API', 'MCP', 'MIGRATION']),
    created_at: { type: 'string' },
    duplicate: { type: 'boolean', description: 'In a link answer: the issue was already linked, so nothing was added' },
    can_delete: { type: 'boolean', description: "In a case's list: whether the caller may remove it" },
  },
};

export const listExecutionIssuesSchema = {
  tags: TAGS,
  summary: "A case's issues in a run",
  description:
    "The issues linked to a case's execution in a run, oldest first; `earlier`: issues linked to the case in its other runs (the latest 5, each once); and `can_add`: whether the caller may link one now, or why not. Needs `SPEC_VIEW` or `EXECUTE_RUN`.",
  params: idParams('runId', 'caseId'),
  response: {
    200: {
      description: 'The issues',
      type: 'object',
      required: ['issue_links', 'earlier', 'can_add'],
      properties: {
        issue_links: { type: 'array', items: issueLink },
        earlier: {
          type: 'array',
          items: {
            type: 'object',
            required: ['issue_key', 'url', 'test_run_id', 'run_name', 'created_at'],
            properties: { issue_key: { type: 'string' }, url: { type: ['string', 'null'] }, test_run_id: { type: 'string' }, run_name: { type: 'string' }, created_at: { type: 'string' } },
          },
        },
        can_add: {
          type: 'object',
          required: ['allowed', 'code', 'reason'],
          properties: { allowed: { type: 'boolean' }, code: { type: ['string', 'null'] }, reason: { type: ['string', 'null'] } },
        },
      },
    },
    ...authedErrors(404),
  },
};

export const linkIssueSchema = {
  tags: TAGS,
  summary: "Link an issue to a case's execution",
  description:
    "Links an issue to the case's latest result in the run (or `test_result_id`'s). `issue` is a key in the project's tracker (SHOP-12; #12 or acme/api#5 for GitHub and GitLab; 12 for Azure DevOps), or a link: the tracker's own links become its key, any other http(s) link is kept as itself. " +
    `The same issue again answers the one there (200, \`duplicate: true\`). An execution holds at most ${MAX_ISSUE_LINKS_PER_EXECUTION}. Closed runs still take links. Needs \`EXECUTE_RUN\`.`,
  params: idParams('runId', 'caseId'),
  body: {
    type: 'object',
    required: ['issue'],
    properties: {
      issue: { type: 'string', maxLength: MAX_ISSUE_REFERENCE, description: 'An issue key or a link' },
      test_result_id: { type: 'string', description: "One of this case's results in the run; default its latest" },
    },
  },
  response: {
    201: { description: 'Linked', type: 'object', required: ['issue_link'], properties: { issue_link: issueLink } },
    200: { description: 'Already linked (`duplicate: true`)', type: 'object', required: ['issue_link'], properties: { issue_link: issueLink } },
    ...authedErrors(404, [400, '`INVALID_ISSUE`: not a key for the tracker, nor an http(s) link'], [409, '`NO_RESULT_TO_ATTACH` (record a result first), `CASE_RETIRED`, or `ISSUE_LINK_LIMIT`']),
  },
};

export const unlinkIssueSchema = {
  tags: TAGS,
  summary: 'Remove an issue link',
  description: 'Removes the link (the issue itself is untouched): whoever linked it, or anyone with `EXECUTE_OVERWRITE`.',
  params: idParams('issueLinkId'),
  response: { 204: NO_CONTENT, ...authedErrors(404) },
};

/** An issue in a result, a report's failure or a case's history. */
export const ISSUE_BRIEF = {
  type: 'object',
  required: ['key', 'url'],
  properties: { key: { type: 'string' }, url: { type: ['string', 'null'] } },
};
