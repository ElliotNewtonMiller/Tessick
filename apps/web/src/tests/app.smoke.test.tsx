// @vitest-environment jsdom
/**
 * Smoke tests for the whole app: <App /> rendered against a small fake API. They pin down the
 * main flows (sign-in, the Project/Plan/Run header, Spec and Execute mode, recording a result,
 * permissions) so App.tsx can be restructured without silently breaking them. They check what
 * a person sees and which requests go out -- not internal state -- so they survive the code
 * moving around.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';
import App from '../App';

const ALL_PERMISSIONS = [
  'SYSTEM_ADMIN', 'USER_MANAGE', 'PROJECT_CREATE', 'PROJECT_DELETE', 'SPEC_VIEW', 'SPEC_CREATE', 'SPEC_EDIT',
  'SPEC_APPROVE', 'SPEC_DELETE', 'SPEC_AUTO_APPROVE', 'PLAN_MANAGE', 'RUN_MANAGE', 'EXECUTE_RUN',
  'EXECUTE_OVERWRITE', 'IMPORT_DATA', 'EXPORT_DATA', 'API_TOKEN_MANAGE', 'CUSTOM_FIELD_MANAGE', 'REPORT_EMAIL',
];
const user = (username: string, global_role: string, permissions: string[]) => ({
  id: `usr-${username}`, username, email: `${username}@tessick.local`, global_role, permissions, must_change_password: false,
});
const ADMIN = user('admin', 'Admin', ALL_PERMISSIONS);
const VIEWER = user('viewer', 'Viewer', ['SPEC_VIEW', 'EXPORT_DATA']);

const T = '2026-10-01T00:00:00.000Z';
const project = { id: 'prj-1', name: 'Smoke Project', prefix: 'SMK', description: null, settings: {}, created_at: T, updated_at: T };
const plan = { id: 'pln-1', project_id: 'prj-1', name: 'Regression', description: null, status: 'ACTIVE', created_at: T, updated_at: T };
const run = { id: 'bld-1', test_plan_id: 'pln-1', name: 'Run 1', description: null, status: 'OPEN', release_date: T, created_at: T, updated_at: T };
const suite = (id: string, name: string, cases: number) => ({
  id, project_id: 'prj-1', parent_suite_id: null, name, description: null, position: 0, path: `/${id}`,
  created_at: T, updated_at: T, children: [], total_case_count: cases, in_plan_count: cases,
});
const steps = (caseNo: number) => [
  { id: `stp-${caseNo}-1`, step_number: 1, action: `Open screen ${caseNo}`, expected_result: 'It opens' },
  { id: `stp-${caseNo}-2`, step_number: 2, action: `Press save ${caseNo}`, expected_result: 'It saves' },
];
const CASES = [
  { n: 1, title: 'Log in with a password', suite: 'ste-login' },
  { n: 2, title: 'Lock out after failures', suite: 'ste-login' },
  { n: 3, title: 'Pay by card', suite: 'ste-pay' },
];
const specCase = (c: (typeof CASES)[number]) => ({
  id: `cas-${c.n}`, external_id: `SMK-${c.n}`, title: c.title, priority: 'MEDIUM', execution_type: 'MANUAL', test_suite_id: c.suite,
  latest_version: { id: `ver-${c.n}`, version_number: 1, status: 'APPROVED', summary: `Summary ${c.n}`, preconditions: null, updated_at: T },
  in_plan: true, test_plan_case_id: `tpc-${c.n}`, pinned_test_case_version_id: `ver-${c.n}`, is_pinned_version_stale: false, linkable: true,
});
const queueCase = (c: (typeof CASES)[number]) => ({
  test_plan_case_id: `tpc-${c.n}`, position: c.n, test_case_id: `cas-${c.n}`, test_suite_id: c.suite, external_id: `SMK-${c.n}`,
  title: c.title, priority: 'MEDIUM', execution_type: 'MANUAL', version_id: `ver-${c.n}`, version_number: 1,
  version_status: 'APPROVED', summary: `Summary ${c.n}`, preconditions: null, steps: steps(c.n),
  latest_verdict: 'UNTESTED', latest_test_result_id: null, latest_notes: null, removed_from_plan: false,
});
/** What Duplicate on SMK-1 makes (the fake API adds it to the spec tree once duplicated). */
const COPY = { n: 4, title: 'Log in with a password (copy)', suite: 'ste-login' };
const latestVersion = (n: number) => {
  const c = [...CASES, COPY][n - 1];
  return {
    test_case: { id: `cas-${n}`, project_id: 'prj-1', test_suite_id: c.suite, external_id: `SMK-${n}`, title: c.title, priority: 'MEDIUM', execution_type: 'MANUAL', created_at: T, updated_at: T },
    version: {
      id: `ver-${n}`, test_case_id: `cas-${n}`, version_number: 1, status: 'APPROVED', summary: `Summary ${n}`, preconditions: null,
      author_id: 'usr-admin', reviewer_id: 'usr-admin', created_at: T, updated_at: T,
      steps: steps(n).map((s) => ({ ...s, test_case_version_id: `ver-${n}`, execution_type: 'MANUAL', created_at: T, updated_at: T })),
    },
  };
};

const evidenceItem = (id: string, kind: string, filename: string, media_type: string) => ({
  id, test_case_id: 'cas-1', test_result_id: 'exe-1', kind, media_type, filename, description: null, size_bytes: 2048, sha256: 'ab'.repeat(32),
  uploaded_by: 'admin', uploaded_by_id: 'usr-admin', uploaded_via: 'API', after_close: false, created_at: T, content_url: `/api/v1/evidence/${id}/content`, can_delete: true,
});
const EVIDENCE = [evidenceItem('evd-1', 'image', 'login-failed.png', 'image/png'), evidenceItem('evd-2', 'log', 'console.log', 'text/plain; charset=utf-8')];

type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
/** Runs added to the plan from elsewhere (CI) after the app loaded, newest first. */
let laterRuns: Array<typeof run> = [];

/** Serves the fixture above. `signedIn: null` makes /auth/me answer 401 (signed out).
 *  `completesRun`: each result completes the run (it closes unless deferred). `notesStatus`:
 *  how results carrying notes are answered (422: the run is closed). */
function installApi(opts: {
  signedIn: ReturnType<typeof user> | null;
  executionStatus?: number;
  projectPermissions?: string[];
  completesRun?: boolean;
  notesStatus?: number;
  /** Demo mode's sign-in, as GET /instance answers it. */
  demo?: { username: string; password: string | null; public?: boolean } | null;
  /** Single sign-on, as GET /instance answers it. */
  sso?: { label: string } | null;
}) {
  calls = [];
  laterRuns = [];
  // Evidence: none, and none allowed, until a result is recorded.
  let recorded = false;
  let duplicated = false;
  let evidence = EVIDENCE;
  let issueLinks: Array<Record<string, unknown>> = [];
  const json = (data: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }));
  const fake = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, path: url.pathname, body });
    const p = url.pathname;
    if (p === '/api/v1/instance') return json({ demo: opts.demo ?? null, sso: opts.sso ?? null });
    if (p === '/api/v1/auth/me') return opts.signedIn ? json({ user: opts.signedIn }) : json({ status: 401, code: 'UNAUTHORIZED', detail: 'Unauthorized' }, 401);
    if (p === '/api/v1/projects' && method === 'GET')
      return json({ projects: [{ ...project, permissions: opts.projectPermissions ?? opts.signedIn?.permissions ?? [] }] });
    if (p === '/api/v1/projects/prj-1/plans') return json({ plans: [plan] });
    if (p === '/api/v1/plans/pln-1/runs') return json({ runs: [...laterRuns, run] });
    if (p === '/api/v1/projects/prj-1/spec-tree')
      return json({ project: { id: 'prj-1', name: project.name, prefix: 'SMK', settings: {} }, suites: [suite('ste-login', 'Login', 2), suite('ste-pay', 'Payments', 1)], cases: [...CASES, ...(duplicated ? [COPY] : [])].map(specCase) });
    if (p === '/api/v1/projects/prj-1/case-search/fields') return json({ fields: [] });
    if (p === '/api/v1/plans/pln-1/cases') return json({ plan, runs: [...laterRuns, run], cases: CASES.map(queueCase) });
    const latest = p.match(/^\/api\/v1\/cases\/cas-(\d+)\/versions\/latest$/);
    if (latest) return json(latestVersion(Number(latest[1])));
    if (/custom-fields$/.test(p)) return json({ values: [] });
    if (/^\/api\/v1\/runs\/bld-1\/cases\/cas-\d+\/evidence$/.test(p)) {
      return recorded
        ? json({ evidence, can_add: { allowed: true, code: null, reason: null } })
        : json({ evidence: [], can_add: { allowed: false, code: 'NO_RESULT_TO_ATTACH', reason: 'Record a result for the case in this run first: evidence documents a result.' } });
    }
    if (p === '/api/v1/projects/prj-1/issue-tracker') {
      return json({ issue_tracker: { kind: 'GITHUB', label: 'GitHub', settings: { url: 'https://github.com/acme/shop' }, updated_at: T } });
    }
    if (/^\/api\/v1\/runs\/bld-1\/cases\/cas-\d+\/issues$/.test(p) && method === 'GET') {
      const earlier = [{ issue_key: '#7', url: 'https://github.com/acme/shop/issues/7', test_run_id: 'bld-0', run_name: 'Run 0', created_at: T }];
      return recorded
        ? json({ issue_links: issueLinks, earlier, can_add: { allowed: true, code: null, reason: null } })
        : json({ issue_links: [], earlier, can_add: { allowed: false, code: 'NO_RESULT_TO_ATTACH', reason: 'Record a result for the case in this run first: an issue link documents a result.' } });
    }
    if (/^\/api\/v1\/runs\/bld-1\/cases\/cas-\d+\/issues$/.test(p) && method === 'POST') {
      const n = String(body.issue).replace(/^#/, '');
      const link = { id: `iss-${n}`, test_result_id: 'exe-1', issue_key: `#${n}`, url: `https://github.com/acme/shop/issues/${n}`, tracker_kind: 'GITHUB', created_by: 'admin', created_via: 'UI', created_at: T, can_delete: true };
      issueLinks = [...issueLinks, link];
      return json({ issue_link: { ...link, duplicate: false } }, 201);
    }
    if (/^\/api\/v1\/issue-links\/iss-\d+$/.test(p) && method === 'DELETE') {
      issueLinks = issueLinks.filter((l) => p !== `/api/v1/issue-links/${l.id}`);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (/^\/api\/v1\/evidence\/evd-\d+$/.test(p) && method === 'DELETE') {
      evidence = evidence.filter((e) => p !== `/api/v1/evidence/${e.id}`);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (p === '/api/v1/cases/cas-1/duplicate' && method === 'POST') {
      duplicated = true;
      const copy = latestVersion(4);
      return json({ ...copy, version: { ...copy.version, status: 'DRAFT' }, duplicated_from: { test_case_id: 'cas-1', external_id: 'SMK-1', version_number: 1 } }, 201);
    }
    if (p === '/api/v1/runs/bld-1/results' && method === 'POST') {
      recorded = true;
      if (body.notes && opts.notesStatus === 422) {
        return json({ status: 422, code: 'RUN_CLOSED', detail: "Test run (ID: bld-1) is closed. Results can't be added to a closed run; reopen it first." }, 422);
      }
      const status = opts.executionStatus ?? 201;
      const deferred = Boolean(opts.completesRun && body.defer_auto_close);
      const runStatus = opts.completesRun && !deferred ? 'CLOSED' : 'OPEN';
      return status === 201
        ? json({ result: { id: 'exe-1', verdict: body.verdict, status: 'COMPLETED', created_at: T }, run_status: runStatus, auto_close_deferred: deferred }, 201)
        : json({ status, code: 'FORBIDDEN', detail: 'Forbidden: Insufficient privileges' }, status);
    }
    if (p === '/api/v1/runs/bld-1/auto-close' && method === 'POST') return json({ run_status: 'CLOSED' });
    return json({ status: 404, code: 'NOT_FOUND', detail: `no fixture for ${method} ${p}` }, 404);
  });
  vi.stubGlobal('fetch', fake);
  window.fetch = fake as unknown as typeof window.fetch;
}

beforeEach(() => {
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Signs in (via /auth/me) and waits until the workspace has loaded the fixture's scope. */
async function renderSignedIn(
  signedIn = ADMIN,
  executionStatus?: number,
  projectPermissions?: string[],
  more: { completesRun?: boolean; notesStatus?: number; demo?: { username: string; password: string | null; public?: boolean } } = {},
) {
  installApi({ signedIn, executionStatus, projectPermissions, ...more });
  render(<App />);
  await screen.findByRole('button', { name: /Sign Out/ });
  await waitFor(() => expect(screen.getByDisplayValue('Smoke Project (SMK)')).toBeTruthy());
  await waitFor(() => expect(screen.getByDisplayValue(/Regression/)).toBeTruthy());
  await waitFor(() => expect(screen.getByDisplayValue(/Run 1/)).toBeTruthy());
}

describe('App smoke tests', () => {
  it('shows the login page when signed out', async () => {
    installApi({ signedIn: null });
    render(<App />);
    expect(await screen.findByRole('button', { name: /^Log In$/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sign Out/ })).toBeNull();
    expect(screen.queryByText(/Demo instance/)).toBeNull();
  });

  it("shows a demo server's sign-in on the login page, and fills it in", async () => {
    installApi({ signedIn: null, demo: { username: 'admin', password: 'tessick-demo-admin' } });
    render(<App />);
    const note = await screen.findByRole('note');
    expect(note.textContent).toContain('Demo instance. Sign in as admin with the password tessick-demo-admin');
    await waitFor(() => expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('tessick-demo-admin'));
    expect((screen.getByLabelText(/Username or Email/) as HTMLInputElement).value).toBe('admin');
  });

  it("a public demo says so on its sign-in page and under the header once signed in; other servers don't", async () => {
    const demo = { username: 'demo', password: 'tessick-public-demo', public: true };
    installApi({ signedIn: null, demo });
    const { unmount } = render(<App />);
    expect((await screen.findByRole('note')).textContent).toContain('Public demo. Sign in as demo');
    unmount();

    await renderSignedIn(ADMIN, undefined, undefined, { demo });
    await waitFor(() => expect(screen.getByRole('note').textContent).toContain('Everyone signed in shares it'));
  });

  it('offers single sign-on on the sign-in page when it is set up, as a link to start it', async () => {
    installApi({ signedIn: null, sso: { label: 'Acme SSO' } });
    render(<App />);
    const link = await screen.findByRole('link', { name: 'Sign in with Acme SSO' });
    expect(link.getAttribute('href')).toBe('/api/v1/auth/oidc/start');
  });

  it("explains a refused single sign-on, and takes the code off the address", async () => {
    window.history.replaceState(null, '', '/?sso_error=DOMAIN_NOT_ALLOWED');
    installApi({ signedIn: null, sso: { label: 'Acme SSO' } });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain("Your email address isn't one this server lets sign in");
    expect(window.location.search).toBe('');
  });

  it('shows no public demo banner on an ordinary server, or a local demo', async () => {
    await renderSignedIn(ADMIN, undefined, undefined, { demo: { username: 'admin', password: 'tessick-demo-admin', public: false } });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Everyone signed in shares it/)).toBeNull();
  });

  it('shows the selected project, plan and run in the header', async () => {
    await renderSignedIn();
    expect(screen.getByDisplayValue('Smoke Project (SMK)')).toBeTruthy();
    expect(screen.getByDisplayValue(/Regression/)).toBeTruthy();
    expect(screen.getByDisplayValue(/Run 1/)).toBeTruthy();
  });

  it('a run CI created since loading shows up when the window regains focus, and the chosen run stays chosen', async () => {
    await renderSignedIn();
    laterRuns = [{ ...run, id: 'bld-2', name: 'CI build 42' }];
    expect(screen.queryByRole('option', { name: 'CI build 42' })).toBeNull();
    fireEvent.focus(window);
    expect(await screen.findByRole('option', { name: 'CI build 42' })).toBeTruthy();
    expect(screen.getByDisplayValue(/Run 1/)).toBeTruthy();

    // In Execute mode too, where the queue's own request brings the runs.
    fireEvent.click(screen.getByRole('button', { name: 'Execute' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/plans/pln-1/cases')).toBe(true));
    laterRuns = [{ ...run, id: 'bld-3', name: 'CI build 43' }, ...laterRuns];
    fireEvent.focus(window);
    expect(await screen.findByRole('option', { name: 'CI build 43' })).toBeTruthy();
    expect(screen.getByDisplayValue(/Run 1/)).toBeTruthy();
    expect((await screen.findAllByText('SMK-1')).length).toBeGreaterThan(0); // the queue is still there
  });

  it('opens in Spec mode with the suite tree and the case list', async () => {
    await renderSignedIn();
    expect(await screen.findByText('Login')).toBeTruthy();
    expect(screen.getByText('Payments')).toBeTruthy();
    for (const c of CASES) expect(await screen.findByText(`SMK-${c.n}`)).toBeTruthy();
  });

  it("selecting a case shows its details and steps", async () => {
    await renderSignedIn();
    fireEvent.click(await screen.findByText('SMK-3'));
    await waitFor(() => expect(screen.getByDisplayValue('Pay by card')).toBeTruthy());
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/cases/cas-3/versions/latest')).toBe(true));
    expect(await screen.findByText(/Open screen 3/)).toBeTruthy();
  });

  it('Duplicate makes a copy of the case, selects it and readies its title for renaming', async () => {
    await renderSignedIn();
    fireEvent.click(await screen.findByText('SMK-1'));
    await waitFor(() => expect(screen.getByDisplayValue('Log in with a password')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Duplicate/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/cases/cas-1/duplicate')).toBe(true));
    const title = (await screen.findByDisplayValue('Log in with a password (copy)')) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(await screen.findByText(/Duplicated as SMK-4 \(draft\)/)).toBeTruthy();
    expect(calls.some((c) => c.path === '/api/v1/cases/cas-4/versions/latest')).toBe(true);
  });

  it('Execute mode shows the queue, and Pass records a result against the selected run', async () => {
    await renderSignedIn();
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/v1/plans/pln-1/cases')).toBe(true));
    // (The active case's title shows twice: in the queue and in the detail pane.)
    for (const c of CASES) expect((await screen.findAllByText(c.title)).length).toBeGreaterThan(0);

    fireEvent.click(await screen.findByRole('button', { name: /^Pass$/ }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v1/runs/bld-1/results')).toBe(true));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/api/v1/runs/bld-1/results')!;
    expect(post.body).toMatchObject({ test_plan_case_id: 'tpc-1', verdict: 'PASSED' });
    expect(post.body).not.toHaveProperty('build_id');
  });

  it("a Viewer doesn't get editing or admin controls", async () => {
    await renderSignedIn(VIEWER);
    await screen.findByText('SMK-1');
    expect(screen.queryByRole('button', { name: /Admin Panel/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Import/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /\+ Suite/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /\+ Case/ })).toBeNull();
    fireEvent.click(screen.getByText('SMK-1'));
    await waitFor(() => expect(screen.getByDisplayValue('Log in with a password')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Duplicate/ })).toBeNull();
    // An admin does get them.
    cleanup();
    await renderSignedIn(ADMIN);
    expect(screen.getByRole('button', { name: /Admin Panel/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Import/ })).toBeTruthy();
  });

  it('a user with access only through a project role gets that role\'s controls in the project', async () => {
    // Global role No Access (no permissions); Tester in the selected project.
    const projectOnly = user('member', 'No Access', []);
    await renderSignedIn(projectOnly, undefined, ['SPEC_VIEW', 'SPEC_CREATE', 'SPEC_EDIT', 'EXECUTE_RUN', 'EXPORT_DATA']);
    // Spec mode stays available and shows the cases, with the Tester's create buttons.
    expect(await screen.findByText('SMK-1')).toBeTruthy();
    expect(screen.getByRole('button', { name: /\+ Suite/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Export/ })).toBeTruthy();
    // Global things stay off.
    expect(screen.queryByRole('button', { name: /Admin Panel/ })).toBeNull();
    expect(screen.queryByTitle('Create New Project')).toBeNull();
  });

  it('shows the "Not permitted" banner when the server refuses a result', async () => {
    await renderSignedIn(ADMIN, 403);
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    for (const c of CASES) await screen.findAllByText(c.title);
    fireEvent.click(await screen.findByRole('button', { name: /^Pass$/ }));
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByText(/Not permitted/)).toBeTruthy();
  });
  const resultPosts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/runs/bld-1/results');
  const autoClosePosts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/runs/bld-1/auto-close');

  /** Execute mode, Fail on the active case (SMK-1), then the notes box with `text` typed. */
  async function failAndType(text: string) {
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    for (const c of CASES) await screen.findAllByText(c.title);
    fireEvent.click(await screen.findByRole('button', { name: /^Fail$/ }));
    await waitFor(() => expect(resultPosts()).toHaveLength(1));
    const notes = screen.getByPlaceholderText(/Type execution details or notes/) as HTMLTextAreaElement;
    notes.focus();
    fireEvent.change(notes, { target: { value: text } });
    return notes;
  }

  it('Fail on the last missing result keeps the run open; Ctrl+Enter saves the notes, which close it', async () => {
    await renderSignedIn(ADMIN, undefined, undefined, { completesRun: true });
    const notes = await failAndType('Card form never loads');
    expect(resultPosts()[0].body).toMatchObject({ test_plan_case_id: 'tpc-1', verdict: 'FAILED', defer_auto_close: true });
    // The run is still open, so the notes box still takes notes.
    expect(notes.disabled).toBe(false);
    expect(screen.queryByDisplayValue(/\[CLOSED\]/)).toBeNull();

    fireEvent.keyDown(notes, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(resultPosts()).toHaveLength(2));
    expect(resultPosts()[1].body).toMatchObject({ test_plan_case_id: 'tpc-1', verdict: 'FAILED', notes: 'Card form never loads' });
    expect(resultPosts()[1].body).not.toHaveProperty('defer_auto_close');
    // The notes' result closed the run; no separate auto-close was needed.
    await waitFor(() => expect(screen.getByDisplayValue(/Run 1 \[CLOSED\]/)).toBeTruthy());
    expect(autoClosePosts()).toHaveLength(0);
  });

  it('leaving a failed case without notes finishes the deferred auto-close', async () => {
    await renderSignedIn(ADMIN, undefined, undefined, { completesRun: true });
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    for (const c of CASES) await screen.findAllByText(c.title);
    fireEvent.click(await screen.findByRole('button', { name: /^Fail$/ }));
    await waitFor(() => expect(resultPosts()).toHaveLength(1));
    expect(autoClosePosts()).toHaveLength(0);

    fireEvent.click(screen.getByText('Lock out after failures'));
    await waitFor(() => expect(autoClosePosts()).toHaveLength(1));
    expect(autoClosePosts()[0].body).toEqual({ test_result_id: 'exe-1' });
    await waitFor(() => expect(screen.getByDisplayValue(/Run 1 \[CLOSED\]/)).toBeTruthy());
  });

  it('a refused note shows the "Notes not saved" banner with the reason and the text', async () => {
    await renderSignedIn(ADMIN, undefined, undefined, { notesStatus: 422 });
    const notes = await failAndType('Card form never loads');
    fireEvent.keyDown(notes, { key: 'Enter', ctrlKey: true });
    const banner = await screen.findByRole('alert');
    expect(within(banner).getByText(/Notes not saved/)).toBeTruthy();
    expect(within(banner).getByText(/SMK-1 weren't saved\. Test run \(ID: bld-1\) is closed/)).toBeTruthy();
    expect(within(banner).getByText('Card form never loads')).toBeTruthy();
    fireEvent.click(within(banner).getByRole('button', { name: 'OK' }));
    expect(screen.queryByText(/Notes not saved/)).toBeNull();
  });
  it("Execute mode's Evidence section: waits for a result, then shows the files, opens them, and deletes with a warning", async () => {
    await renderSignedIn();
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    const panel = await screen.findByTestId('evidence-panel');
    await waitFor(() => expect(within(panel).getByText(/Record a result for the case in this run first/)).toBeTruthy());
    expect((within(panel).getByRole('button', { name: /Add files/ }) as HTMLButtonElement).disabled).toBe(true);

    // Fail stays on the case; once the result is recorded, the evidence list reloads.
    fireEvent.click(screen.getByRole('button', { name: /^Fail$/ }));
    await within(panel).findByRole('button', { name: 'Open login-failed.png' });
    expect((within(panel).getByRole('button', { name: /Add files/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(panel).getByText('Evidence (2)')).toBeTruthy();

    // The viewer: the image full size, the next file with →, closed with Esc.
    fireEvent.click(within(panel).getByRole('button', { name: 'Open login-failed.png' }));
    const dialog = await screen.findByRole('dialog', { name: 'Evidence: login-failed.png' });
    expect((within(dialog).getByRole('img') as HTMLImageElement).getAttribute('src')).toBe('/api/v1/evidence/evd-1/content');
    expect(within(dialog).getByText('Download').getAttribute('href')).toBe('/api/v1/evidence/evd-1/content?download=1');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await screen.findByRole('dialog', { name: 'Evidence: console.log' });
    // Keys go to the viewer, not the verdict hotkeys.
    fireEvent.keyDown(window, { key: 'p' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/runs/bld-1/results')).toHaveLength(1);

    // Deleting asks first.
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete console.log' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete Anyway' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/v1/evidence/evd-2')).toBe(true));
    await waitFor(() => expect(within(panel).queryByRole('button', { name: 'Open console.log' })).toBeNull());
    expect(within(panel).getByText('Evidence (1)')).toBeTruthy();
  });

  it("Execute mode's Issues section: File a bug opens the tracker's new-issue page filled in, and issues link and unlink", async () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    window.open = open as unknown as typeof window.open;
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderSignedIn();
    fireEvent.click(screen.getByRole('button', { name: /^Execute$/ }));
    const panel = await screen.findByTestId('issues-panel');
    await waitFor(() => expect((within(panel).getByRole('textbox', { name: 'Link an issue' }) as HTMLInputElement).placeholder).toMatch(/an issue link documents a result/));
    expect(within(panel).getByText('(Run 0)')).toBeTruthy();

    // Fail, type notes, then File a bug: GitHub's new-issue page with the case, its steps and the notes.
    fireEvent.click(screen.getByRole('button', { name: /^Fail$/ }));
    const notes = (await screen.findByPlaceholderText(/Type execution details/)) as HTMLTextAreaElement;
    fireEvent.change(notes, { target: { value: 'The save button does nothing' } });
    fireEvent.click(within(panel).getByRole('button', { name: /File a bug in GitHub/ }));
    expect(open).toHaveBeenCalledTimes(1);
    const opened = new URL(open.mock.calls[0][0] as string);
    expect(opened.origin + opened.pathname).toBe('https://github.com/acme/shop/issues/new');
    expect(opened.searchParams.get('title')).toBe('Failed: SMK-1 Log in with a password');
    const report = opened.searchParams.get('body')!;
    expect(report).toContain('**Run:** Run 1 (plan: Regression)');
    expect(report).toContain('### What happened\nThe save button does nothing');
    expect(report).toContain('1. Open screen 1\n   *Expected:* It opens');
    expect(report).toMatch(/\[View in Tessick\]\(http:\/\/localhost(:\d+)?\/#\/reports\/run\?project=prj-1&plan=pln-1&run=bld-1&case=cas-1\)/);
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Failed: SMK-1 Log in with a password\n\n**Test case:** SMK-1'));

    // Link the new issue by its number; then the earlier one too; then remove one.
    const input = within(panel).getByRole('textbox', { name: 'Link an issue' }) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '#12' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Link' }));
    await within(panel).findByRole('link', { name: '#12 ↗' });
    expect(calls.find((c) => c.method === 'POST' && c.path.endsWith('/issues'))?.body).toEqual({ issue: '#12' });
    expect(within(panel).getByRole('link', { name: '#12 ↗' }).getAttribute('href')).toBe('https://github.com/acme/shop/issues/12');
    fireEvent.click(within(panel).getByRole('button', { name: /Link here too/ }));
    await within(panel).findByRole('link', { name: '#7 ↗' });
    expect(within(panel).queryByText('(Run 0)')).toBeNull();
    expect(within(panel).getByText('Issues (2)')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove #12' }));
    await waitFor(() => expect(within(panel).queryByRole('link', { name: '#12 ↗' })).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/v1/issue-links/iss-12')).toBe(true);
  });
});
