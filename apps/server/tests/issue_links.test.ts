import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from '../src/server.js';

/**
 * Issue trackers and issue links: a project names its tracker; testers link the issues they file
 * to a case's execution in a run; results, run summaries and case history list them. On the
 * sample project: SHOP-101..SHOP-1010 in run `seed.buildId`.
 */
describe('Issue links', () => {
  let app: any;
  let db: any;
  let seed: any;
  let admin: string;
  const body = (res: any) => JSON.parse(res.payload || '{}');
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const send = (token: string, method: string, url: string, payload?: unknown) =>
    app.inject({ method, url, headers: auth(token), ...(payload !== undefined ? { payload } : {}) });
  const call = async (token: string, method: string, url: string, payload?: unknown) => {
    const res = await send(token, method, url, payload);
    expect(res.statusCode, `${method} ${url}: ${res.payload}`).toBeLessThan(300);
    return body(res);
  };
  const login = async (username: string, password: string) => body(await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username, password } })).token;
  const user = async (username: string, role: string) => {
    await call(admin, 'POST', '/api/v1/admin/users', { username, email: `${username}@example.com`, password: 'Issue-Links-9!', global_role: role });
    return login(username, 'Issue-Links-9!');
  };
  const record = async (token: string, ext: string, verdict = 'FAILED', runId = seed.buildId) => {
    const out = await call(token, 'POST', `/api/v1/runs/${runId}/results/batch`, { results: [{ case_identifier: { external_id: ext }, verdict }] });
    return out.results[0].test_result_id as string;
  };
  const trackerUrl = () => `/api/v1/projects/${seed.projectId}/issue-tracker`;
  const issuesUrl = (ext: string, runId = seed.buildId) => `/api/v1/runs/${runId}/cases/${ext}/issues`;
  const setJira = () => call(admin, 'PUT', trackerUrl(), { kind: 'JIRA', settings: { url: 'https://acme.atlassian.net/', project_key: 'shop' } });

  beforeEach(async () => {
    ({ app, db, seed } = await createServer());
    admin = await login('admin', 'password');
  });
  afterEach(async () => {
    await app.close();
  });

  it("sets, reads and removes a project's tracker; testers read it, only project editors change it", async () => {
    expect(await call(admin, 'GET', trackerUrl())).toEqual({ issue_tracker: null });
    const set = await setJira();
    expect(set.issue_tracker).toMatchObject({ kind: 'JIRA', label: 'Jira', settings: { url: 'https://acme.atlassian.net', project_key: 'SHOP' } });

    const tester = await user('tess', 'Tester');
    expect((await call(tester, 'GET', trackerUrl())).issue_tracker.kind).toBe('JIRA');
    const refused = await send(tester, 'PUT', trackerUrl(), { kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop' } });
    expect([refused.statusCode, body(refused).required_permission]).toEqual([403, 'PROJECT_CREATE']);
    expect((await send(tester, 'DELETE', trackerUrl())).statusCode).toBe(403);

    const bad = await send(admin, 'PUT', trackerUrl(), { kind: 'GITHUB', settings: { url: 'javascript:alert(1)', project_key: 'X' } });
    expect([bad.statusCode, body(bad).code, body(bad).invalid_params.map((p: any) => p.name).sort()]).toEqual([400, 'INVALID_REQUEST', ['settings.project_key', 'settings.url']]);
    const unknown = await send(admin, 'PUT', trackerUrl(), { kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop', token: 'secret' } });
    expect(unknown.statusCode).toBe(400);

    const github = await call(admin, 'PUT', trackerUrl(), { kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop/issues' } });
    expect(github.issue_tracker).toMatchObject({ kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop' } });

    const audit = (await call(admin, 'GET', '/api/v1/admin/audit-logs?action=ISSUE_TRACKER_CHANGED')).audit_logs;
    expect(audit).toHaveLength(2);
    expect((await send(admin, 'DELETE', trackerUrl())).statusCode).toBe(204);
    expect((await send(admin, 'DELETE', trackerUrl())).statusCode).toBe(404);
    expect(await call(admin, 'GET', trackerUrl())).toEqual({ issue_tracker: null });
    expect((await call(admin, 'GET', '/api/v1/admin/audit-logs')).audit_logs.filter((l: any) => l.action === 'ISSUE_TRACKER_CHANGED')).toHaveLength(3);
  });

  it("links issues to a case's execution by key or link, once each, and lists them", async () => {
    await setJira();
    const resultId = await record(admin, 'SHOP-101');
    const linked = await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'shop-12' });
    expect(linked.statusCode, linked.payload).toBe(201);
    expect(body(linked).issue_link).toMatchObject({
      test_run_id: seed.buildId,
      test_case_id: seed.caseIds[0],
      test_result_id: resultId,
      issue_key: 'SHOP-12',
      url: 'https://acme.atlassian.net/browse/SHOP-12',
      tracker_kind: 'JIRA',
      created_by: 'admin',
      created_via: 'API',
      duplicate: false,
    });
    // The same issue again, as a number or its link, adds nothing.
    for (const again of ['12', 'https://acme.atlassian.net/browse/SHOP-12']) {
      const res = await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: again });
      expect([res.statusCode, body(res).issue_link.id, body(res).issue_link.duplicate]).toEqual([200, body(linked).issue_link.id, true]);
    }
    const plain = await call(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'https://github.com/acme/shop/issues/3' });
    expect(plain.issue_link).toMatchObject({ issue_key: 'https://github.com/acme/shop/issues/3', url: 'https://github.com/acme/shop/issues/3', tracker_kind: null });

    const refusals = [
      [await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'javascript:alert(1)' }), 400, 'INVALID_ISSUE'],
      [await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'not a key' }), 400, 'INVALID_ISSUE'],
      [await send(admin, 'POST', issuesUrl('SHOP-102'), { issue: 'SHOP-13' }), 409, 'NO_RESULT_TO_ATTACH'],
      [await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-14', extra: 1 }), 400, 'INVALID_REQUEST'],
    ] as const;
    for (const [res, status, code] of refusals) expect([res.statusCode, body(res).code], res.payload).toEqual([status, code]);
    expect(body(refusals[0][0]).invalid_params[0].name).toBe('issue');
    expect(body(refusals[2][0]).detail).toMatch(/an issue link documents a result/);

    const list = await call(admin, 'GET', issuesUrl('SHOP-101'));
    expect(list.issue_links.map((l: any) => [l.issue_key, l.can_delete])).toEqual([
      ['SHOP-12', true],
      ['https://github.com/acme/shop/issues/3', true],
    ]);
    expect(list.can_add).toEqual({ allowed: true, code: null, reason: null });
    expect(list.earlier).toEqual([]);
    expect((await call(admin, 'GET', issuesUrl('SHOP-102'))).can_add).toMatchObject({ allowed: false, code: 'NO_RESULT_TO_ATTACH' });

    // With its result, in the results API.
    const result = (await call(admin, 'GET', `/api/v1/results/${resultId}`)).result;
    expect(result.issues).toEqual([
      { key: 'SHOP-12', url: 'https://acme.atlassian.net/browse/SHOP-12' },
      { key: 'https://github.com/acme/shop/issues/3', url: 'https://github.com/acme/shop/issues/3' },
    ]);
  });

  it('takes links after the run closes, but not on a case that left the plan; at most 20 each', async () => {
    await setJira();
    await record(admin, 'SHOP-101');
    await record(admin, 'SHOP-102');
    await call(admin, 'PATCH', `/api/v1/runs/${seed.buildId}`, { status: 'CLOSED' });
    expect((await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-1' })).statusCode).toBe(201);

    await call(admin, 'PATCH', `/api/v1/runs/${seed.buildId}`, { status: 'OPEN' });
    await call(admin, 'POST', `/api/v1/plans/${seed.planId}/cases/bulk`, { action: 'remove', case_ids: ['SHOP-102'], retire_if_has_results: true });
    const retired = await send(admin, 'POST', issuesUrl('SHOP-102'), { issue: 'SHOP-2' });
    expect([retired.statusCode, body(retired).code]).toEqual([409, 'CASE_RETIRED']);

    for (let i = 2; i <= 20; i++) await call(admin, 'POST', issuesUrl('SHOP-101'), { issue: `SHOP-${i}` });
    const over = await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-21' });
    expect([over.statusCode, body(over).code]).toEqual([409, 'ISSUE_LINK_LIMIT']);
  });

  it('lets whoever linked an issue remove it, and others only with EXECUTE_OVERWRITE', async () => {
    await setJira();
    const tester = await user('tess', 'Tester');
    const other = await user('otto', 'Tester');
    const lead = await user('lea', 'Test Lead');
    await record(tester, 'SHOP-101');
    const mine = (await call(tester, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-1' })).issue_link;
    const second = (await call(tester, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-2' })).issue_link;
    expect((await call(other, 'GET', issuesUrl('SHOP-101'))).issue_links.map((l: any) => l.can_delete)).toEqual([false, false]);
    const refused = await send(other, 'DELETE', `/api/v1/issue-links/${mine.id}`);
    expect([refused.statusCode, body(refused).required_permission]).toEqual([403, 'EXECUTE_OVERWRITE']);
    expect((await send(tester, 'DELETE', `/api/v1/issue-links/${mine.id}`)).statusCode).toBe(204);
    expect((await send(lead, 'DELETE', `/api/v1/issue-links/${second.id}`)).statusCode).toBe(204);
    expect((await send(lead, 'DELETE', `/api/v1/issue-links/${second.id}`)).statusCode).toBe(404);
    expect((await call(tester, 'GET', issuesUrl('SHOP-101'))).issue_links).toEqual([]);

    const viewer = await user('vic', 'Viewer');
    const denied = await send(viewer, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-3' });
    expect([denied.statusCode, body(denied).required_permission]).toEqual([403, 'EXECUTE_RUN']);
    expect((await call(viewer, 'GET', issuesUrl('SHOP-101'))).can_add).toMatchObject({ allowed: false, code: 'FORBIDDEN' });
  });

  it('shows issues from earlier runs, in run summaries and in case history; they go with their run', async () => {
    await setJira();
    await record(admin, 'SHOP-101');
    await call(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-7' });
    await call(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-8' });
    const run2 = (await call(admin, 'POST', `/api/v1/plans/${seed.planId}/runs`, { name: 'Build 2' })).run;
    const result2 = await record(admin, 'SHOP-101', 'FAILED', run2.id);
    expect((await call(admin, 'GET', issuesUrl('SHOP-101', run2.id))).earlier.map((e: any) => [e.issue_key, e.run_name])).toEqual([
      ['SHOP-8', expect.any(String)],
      ['SHOP-7', expect.any(String)],
    ]);
    await call(admin, 'POST', issuesUrl('SHOP-101', run2.id), { issue: 'SHOP-8' });

    const summary = await call(admin, 'POST', `/api/v1/projects/${seed.projectId}/reports/run_summary`, { test_run_id: seed.buildId });
    expect(summary.failures.find((f: any) => f.external_id === 'SHOP-101').issues).toEqual([
      { key: 'SHOP-7', url: 'https://acme.atlassian.net/browse/SHOP-7' },
      { key: 'SHOP-8', url: 'https://acme.atlassian.net/browse/SHOP-8' },
    ]);
    const csv = await send(admin, 'POST', `/api/v1/projects/${seed.projectId}/reports/run_summary?format=csv`, { test_run_id: seed.buildId });
    expect(csv.payload.split('\n')[0]).toContain(',issues,');
    expect(csv.payload).toContain('SHOP-7 SHOP-8');

    const history = await call(admin, 'POST', `/api/v1/projects/${seed.projectId}/reports/case_history`, { test_case_id: 'SHOP-101' });
    expect(history.results.map((r: any) => [r.test_result_id === result2, r.issues.map((i: any) => i.key)])).toEqual([
      [true, ['SHOP-8']],
      [false, ['SHOP-7', 'SHOP-8']],
    ]);

    // Deleting a run takes its links with it.
    await call(admin, 'DELETE', `/api/v1/runs/${run2.id}?force=true`);
    expect(await db.selectFrom('issue_links').select('issue_key').where('test_run_id', '=', run2.id).execute()).toEqual([]);
    expect(await db.selectFrom('issue_links').select('issue_key').execute()).toHaveLength(2);
    await call(admin, 'DELETE', `/api/v1/projects/${seed.projectId}?force=true`);
    expect(await db.selectFrom('issue_links').select('id').execute()).toEqual([]);
    expect(await db.selectFrom('issue_trackers').select('project_id').execute()).toEqual([]);
  });

  it('works without a tracker for full links only, and through MCP', async () => {
    await record(admin, 'SHOP-101');
    const noTracker = await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'SHOP-12' });
    expect([noTracker.statusCode, body(noTracker).detail]).toEqual([400, expect.stringMatching(/no issue tracker/)]);
    expect((await send(admin, 'POST', issuesUrl('SHOP-101'), { issue: 'https://bugs.acme.test/5' })).statusCode).toBe(201);

    await call(admin, 'PUT', trackerUrl(), { kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop' } });
    const agent = (await call(admin, 'POST', `/api/v1/projects/${seed.projectId}/api-tokens`, { name: 'agent', capabilities: ['SPEC_VIEW', 'EXECUTE_RUN'], interfaces: 'MCP' })).plaintext;
    const rpc = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${agent}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'link_issue', arguments: { project_id: 'SHOP', test_run_id: seed.buildId, test_case_id: 'SHOP-101', issue: '#42' } } },
    });
    const out = JSON.parse(body(rpc).result.content[0].text);
    expect(out).toMatchObject({ issue: { key: '#42', url: 'https://github.com/acme/shop/issues/42', already_linked: false }, test_case_id: 'SHOP-101' });
    const viaMcp = (await call(admin, 'GET', issuesUrl('SHOP-101'))).issue_links.find((l: any) => l.issue_key === '#42');
    expect(viaMcp.created_via).toBe('MCP');
  });
});
