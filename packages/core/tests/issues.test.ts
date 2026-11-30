import { describe, it, expect } from 'vitest';
import { checkTracker, parseIssueReference, newIssueUrl, bugReport, bugTitle, bugFlavor, trackerLabel, MAX_NEW_ISSUE_URL, type IssueTracker } from '../src/issues/index.js';

const tracker = (kind: IssueTracker['kind'], settings: IssueTracker['settings']): IssueTracker => {
  const checked = checkTracker({ kind, settings });
  if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
  return checked.tracker;
};

const jira = tracker('JIRA', { url: 'https://acme.atlassian.net/', project_key: 'shop' });
const github = tracker('GITHUB', { url: 'https://github.com/acme/shop/issues' });
const gitlab = tracker('GITLAB', { url: 'https://gitlab.com/acme/web/shop.git' });
const ado = tracker('AZURE_DEVOPS', { url: 'https://dev.azure.com/acme/Shop' });
const custom = tracker('CUSTOM', { name: 'Redmine', link_template: 'https://redmine.acme.test/issues/{id}', new_issue_template: 'https://redmine.acme.test/projects/shop/issues/new?issue[subject]={title}&issue[description]={body}' });

const ok = (t: IssueTracker | null, input: string) => {
  const r = parseIssueReference(t, input);
  return r.ok ? [r.key, r.url] : ['refused', r.reason];
};

describe('issue trackers: settings', () => {
  it('keeps base addresses tidy: no trailing slash, .git or /issues; uppercase Jira keys; Bug by default', () => {
    expect(jira.settings).toEqual({ url: 'https://acme.atlassian.net', project_key: 'SHOP' });
    expect(github.settings.url).toBe('https://github.com/acme/shop');
    expect(gitlab.settings.url).toBe('https://gitlab.com/acme/web/shop');
    expect(ado.settings).toEqual({ url: 'https://dev.azure.com/acme/Shop', work_item_type: 'Bug' });
    expect(trackerLabel(jira)).toBe('Jira');
    expect(trackerLabel(custom)).toBe('Redmine');
    expect(trackerLabel(tracker('CUSTOM', { link_template: 'https://x.test/{id}' }))).toBe('the tracker');
  });

  it('names each problem by its field', () => {
    const problems = (input: unknown) => {
      const r = checkTracker(input);
      return r.ok ? [] : r.problems.map((p) => p.name);
    };
    expect(problems({ kind: 'BUGZILLA', settings: {} })).toEqual(['kind']);
    expect(problems({ kind: 'JIRA' })).toEqual(['settings']);
    expect(problems({ kind: 'JIRA', settings: {} })).toEqual(['settings.url']);
    expect(problems({ kind: 'JIRA', settings: { url: 'ftp://acme.test' } })).toEqual(['settings.url']);
    expect(problems({ kind: 'JIRA', settings: { url: 'https://me:secret@acme.test' } })).toEqual(['settings.url']);
    expect(problems({ kind: 'JIRA', settings: { url: 'https://acme.test', project_key: '12AB' } })).toEqual(['settings.project_key']);
    expect(problems({ kind: 'JIRA', settings: { url: 'https://acme.test', project_id: '10001' } })).toEqual(['settings.issue_type_id']);
    expect(problems({ kind: 'JIRA', settings: { url: 'https://acme.test', project_id: 'x', issue_type_id: '1' } })).toEqual(['settings.project_id']);
    expect(problems({ kind: 'GITHUB', settings: { url: 'https://github.com/acme' } })).toEqual(['settings.url']);
    expect(problems({ kind: 'GITHUB', settings: { url: 'https://github.com/acme/shop', project_key: 'X' } })).toEqual(['settings.project_key']);
    expect(problems({ kind: 'GITHUB', settings: { url: 42 } })).toEqual(['settings.url']);
    expect(problems({ kind: 'CUSTOM', settings: { link_template: 'https://x.test/issues' } })).toEqual(['settings.link_template']);
    expect(problems({ kind: 'CUSTOM', settings: { link_template: 'javascript:alert({id})' } })).toEqual(['settings.link_template']);
    expect(problems({ kind: 'CUSTOM', settings: { link_template: 'https://x.test/{id}', new_issue_template: 'data:text/html,{body}' } })).toEqual(['settings.new_issue_template']);
  });
});

describe('issue references', () => {
  it("reads each tracker's keys and its own links as its key", () => {
    expect(ok(jira, 'shop-12')).toEqual(['SHOP-12', 'https://acme.atlassian.net/browse/SHOP-12']);
    expect(ok(jira, '12')).toEqual(['SHOP-12', 'https://acme.atlassian.net/browse/SHOP-12']);
    expect(ok(jira, 'https://acme.atlassian.net/browse/OPS-7')).toEqual(['OPS-7', 'https://acme.atlassian.net/browse/OPS-7']);
    expect(ok(jira, 'https://acme.atlassian.net/jira/software/projects/SHOP/boards/1?selectedIssue=SHOP-3')).toEqual(['SHOP-3', 'https://acme.atlassian.net/browse/SHOP-3']);
    expect(ok(github, '#12')).toEqual(['#12', 'https://github.com/acme/shop/issues/12']);
    expect(ok(github, '12')).toEqual(['#12', 'https://github.com/acme/shop/issues/12']);
    expect(ok(github, 'acme/api#5')).toEqual(['acme/api#5', 'https://github.com/acme/api/issues/5']);
    expect(ok(github, 'https://github.com/acme/shop/issues/9')).toEqual(['#9', 'https://github.com/acme/shop/issues/9']);
    expect(ok(github, 'https://github.com/acme/api/issues/9')).toEqual(['acme/api#9', 'https://github.com/acme/api/issues/9']);
    expect(ok(gitlab, '#4')).toEqual(['#4', 'https://gitlab.com/acme/web/shop/-/issues/4']);
    expect(ok(gitlab, 'https://gitlab.com/acme/web/shop/-/work_items/8')).toEqual(['#8', 'https://gitlab.com/acme/web/shop/-/issues/8']);
    expect(ok(ado, '1234')).toEqual(['1234', 'https://dev.azure.com/acme/Shop/_workitems/edit/1234']);
    expect(ok(ado, 'https://dev.azure.com/acme/Shop/_workitems/edit/77/')).toEqual(['77', 'https://dev.azure.com/acme/Shop/_workitems/edit/77']);
    expect(ok(custom, 'RM-5')).toEqual(['RM-5', 'https://redmine.acme.test/issues/RM-5']);
    expect(ok(custom, 'https://redmine.acme.test/issues/88')).toEqual(['88', 'https://redmine.acme.test/issues/88']);
  });

  it('keeps any other http(s) link as itself, with or without a tracker', () => {
    expect(ok(jira, 'https://github.com/acme/shop/issues/3')).toEqual(['https://github.com/acme/shop/issues/3', 'https://github.com/acme/shop/issues/3']);
    expect(ok(null, 'https://bugs.acme.test/show_bug.cgi?id=5')).toEqual(['https://bugs.acme.test/show_bug.cgi?id=5', 'https://bugs.acme.test/show_bug.cgi?id=5']);
  });

  it('refuses other schemes, keys in the wrong form, and keys with no tracker', () => {
    for (const [t, input] of [
      [jira, 'javascript:alert(1)'],
      [null, 'data:text/html,<script>x</script>'],
      [github, 'mailto:a@b.test'],
      [jira, 'not a key'],
      [jira, 'SHOP12'],
      [github, 'SHOP-12'],
      [ado, 'abc'],
      [custom, 'two words'],
      [null, 'SHOP-12'],
      [jira, ''],
      [jira, 'SHOP-1\u0000'],
      [jira, `https://x.test/${'a'.repeat(2000)}`],
    ] as Array<[IssueTracker | null, string]>) {
      expect(ok(t, input)[0], input).toBe('refused');
    }
    expect(ok(tracker('JIRA', { url: 'https://acme.atlassian.net' }), '12')[0]).toBe('refused');
    expect(ok(null, 'SHOP-12')[1]).toMatch(/no issue tracker/);
    expect(ok(github, 'SHOP-12')[1]).toMatch(/GitHub issue number/);
  });
});

describe('File a bug', () => {
  const details = {
    case: {
      external_id: 'SHOP-12',
      title: 'Checkout with an expired card',
      preconditions: 'A card that expired last month',
      steps: [
        { action: 'Add an item to the cart', expected_result: 'The cart shows 1 item' },
        { action: 'Pay with the expired card', expected_result: 'A clear "card expired" message' },
      ],
    },
    plan: 'Release 2.3',
    run: 'Build 41',
    verdict: 'FAILED',
    tested_by: 'tester',
    executed_at: '2026-11-30T10:15:00.000Z',
    notes: 'The page spins forever.',
    failure_message: 'TimeoutError: ```oops```',
    link: 'https://tessick.acme.test/#/reports/run?run=r1&case=c1',
  };

  it('writes the title and the report, as Markdown or plain text', () => {
    expect(bugTitle(details)).toBe('Failed: SHOP-12 Checkout with an expired card');
    expect(bugTitle({ ...details, verdict: 'BLOCKED' })).toBe('Blocked: SHOP-12 Checkout with an expired card');
    const md = bugReport(details, 'markdown');
    expect(md).toContain('**Test case:** SHOP-12 Checkout with an expired card');
    expect(md).toContain('**Run:** Build 41 (plan: Release 2.3)');
    expect(md).toContain('**Result:** Failed by tester on 2026-11-30 10:15 UTC');
    expect(md).toContain('### What happened\nThe page spins forever.');
    expect(md).toContain("```\nTimeoutError: '''oops'''\n```");
    expect(md).toContain('1. Add an item to the cart\n   *Expected:* The cart shows 1 item');
    expect(md).toContain('[View in Tessick](https://tessick.acme.test/#/reports/run?run=r1&case=c1)');
    const plain = bugReport(details, 'plain');
    expect(plain).toContain('Test case: SHOP-12 Checkout with an expired card');
    expect(plain).toContain('What happened:\nThe page spins forever.');
    expect(plain).toContain('2. Pay with the expired card\n   Expected: A clear "card expired" message');
    expect(plain).not.toContain('**');
    expect(bugFlavor(github)).toBe('markdown');
    expect(bugFlavor(jira)).toBe('plain');
    expect(bugFlavor(null)).toBe('plain');
    expect(bugReport({ case: { external_id: 'X-1', title: 'T' } }, 'plain')).toBe('Test case: X-1 T');
  });

  it("opens each tracker's new-issue page, filled in where it takes it", () => {
    const draft = { title: 'Failed: SHOP-12 Checkout & pay', body: 'Line 1\nLine 2 #3' };
    expect(newIssueUrl(github, draft)).toBe('https://github.com/acme/shop/issues/new?title=Failed%3A%20SHOP-12%20Checkout%20%26%20pay&body=Line%201%0ALine%202%20%233');
    expect(newIssueUrl(gitlab, draft)).toBe('https://gitlab.com/acme/web/shop/-/issues/new?issue%5Btitle%5D=Failed%3A%20SHOP-12%20Checkout%20%26%20pay&issue%5Bdescription%5D=Line%201%0ALine%202%20%233');
    expect(newIssueUrl(jira, draft)).toBe('https://acme.atlassian.net/secure/CreateIssue!default.jspa');
    expect(newIssueUrl(tracker('JIRA', { url: 'https://jira.acme.test/jira', project_id: '10001', issue_type_id: '10004' }), draft)).toBe(
      'https://jira.acme.test/jira/secure/CreateIssueDetails!init.jspa?pid=10001&issuetype=10004&summary=Failed%3A%20SHOP-12%20Checkout%20%26%20pay&description=Line%201%0ALine%202%20%233'
    );
    expect(newIssueUrl(ado, draft)).toBe('https://dev.azure.com/acme/Shop/_workitems/create/Bug?[System.Title]=Failed%3A%20SHOP-12%20Checkout%20%26%20pay');
    expect(newIssueUrl(custom, draft)).toBe('https://redmine.acme.test/projects/shop/issues/new?issue[subject]=Failed%3A%20SHOP-12%20Checkout%20%26%20pay&issue[description]=Line%201%0ALine%202%20%233');
    expect(newIssueUrl(tracker('CUSTOM', { link_template: 'https://x.test/{id}' }), draft)).toBeNull();
  });

  it('cuts a long body so the address stays short enough, and says so', () => {
    const body = `${'Ünïcødé step with spaces & symbols. '.repeat(600)}END`;
    const url = newIssueUrl(github, { title: 'T', body })!;
    expect(url.length).toBeLessThanOrEqual(MAX_NEW_ISSUE_URL);
    const sent = decodeURIComponent(new URL(url).searchParams.get('body')!);
    expect(sent.endsWith('… (cut short: the rest is in Tessick)')).toBe(true);
    expect(sent.length).toBeGreaterThan(1000);
    expect(body.startsWith(sent.slice(0, 500))).toBe(true);
  });
});
