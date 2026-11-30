/**
 * Issue trackers and issue links (docs/rfc_03_api_and_xml_contracts.md §5.1): which trackers a
 * project can name, how a key or link a tester gives becomes an issue's key and address, and the
 * prefilled "File a bug" page. Pure, so the server (checking what's stored) and the web app
 * (building File a bug from what's on screen, unsaved notes included) share it.
 *
 * No tracker is called: Tessick stores keys and links, and opens the tracker's own new-issue page.
 */

export const ISSUE_TRACKER_KINDS = ['JIRA', 'GITHUB', 'GITLAB', 'AZURE_DEVOPS', 'CUSTOM'] as const;
export type IssueTrackerKind = (typeof ISSUE_TRACKER_KINDS)[number];

/** A project's tracker settings; which fields a kind takes is in TRACKER_FIELDS. */
export interface IssueTrackerSettings {
  /** JIRA: the site (https://acme.atlassian.net); GITHUB: the repository; GITLAB: the project; AZURE_DEVOPS: the project. */
  url?: string;
  /** JIRA: the project key (SHOP), so a bare number means SHOP-12. */
  project_key?: string;
  /** JIRA: the numeric project and issue type ids, both or neither, for a prefilled create page. */
  project_id?: string;
  issue_type_id?: string;
  /** AZURE_DEVOPS: the work item type to create (default Bug). */
  work_item_type?: string;
  /** CUSTOM: the tracker's name, the issue address with {id}, and an optional new-issue address with {title} and {body}. */
  name?: string;
  link_template?: string;
  new_issue_template?: string;
}

export interface IssueTracker {
  kind: IssueTrackerKind;
  settings: IssueTrackerSettings;
}

/** At most this many issues on one case's execution in a run. */
export const MAX_ISSUE_LINKS_PER_EXECUTION = 20;
/** The longest key or link accepted (issue_links.issue_key and url are varchar(2000)). */
export const MAX_ISSUE_REFERENCE = 2000;
/** A prefilled new-issue address is cut to stay under this, which every tracker and browser takes. */
export const MAX_NEW_ISSUE_URL = 7000;

const TRACKER_FIELDS: Record<IssueTrackerKind, { required: Array<keyof IssueTrackerSettings>; optional: Array<keyof IssueTrackerSettings> }> = {
  JIRA: { required: ['url'], optional: ['project_key', 'project_id', 'issue_type_id'] },
  GITHUB: { required: ['url'], optional: [] },
  GITLAB: { required: ['url'], optional: [] },
  AZURE_DEVOPS: { required: ['url'], optional: ['work_item_type'] },
  CUSTOM: { required: ['link_template'], optional: ['name', 'new_issue_template'] },
};

const LABELS: Record<IssueTrackerKind, string> = {
  JIRA: 'Jira',
  GITHUB: 'GitHub',
  GITLAB: 'GitLab',
  AZURE_DEVOPS: 'Azure DevOps',
  CUSTOM: 'the tracker',
};

/** The tracker's name as people say it: "Jira", or a custom tracker's own name. */
export function trackerLabel(tracker: IssueTracker): string {
  return tracker.kind === 'CUSTOM' ? tracker.settings.name?.trim() || LABELS.CUSTOM : LABELS[tracker.kind];
}

/** Why `value` isn't an http(s) address without a user name or password, or null. */
function httpUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a full address starting with https:// or http://';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must start with https:// or http://';
  if (url.username || url.password) return "mustn't contain a user name or password";
  return null;
}

/** A base address as kept: no trailing slash, query or fragment; GitHub and GitLab without a trailing /issues. */
function normalizeBase(kind: IssueTrackerKind, value: string): string {
  const url = new URL(value.trim());
  let path = url.pathname.replace(/\/+$/, '');
  if (kind === 'GITHUB') path = path.replace(/\.git$/, '').replace(/\/issues$/, '');
  if (kind === 'GITLAB') path = path.replace(/\.git$/, '').replace(/\/-\/issues$/, '').replace(/\/issues$/, '');
  return `${url.origin}${path}`;
}

const pathSegments = (value: string) => new URL(value).pathname.split('/').filter(Boolean);
const hasControl = (s: string) => /[\u0000-\u001f\u007f]/.test(s);

/**
 * Checks a tracker as sent (`{ kind, settings }`) and answers it as kept, or each problem by
 * field name (`settings.url`, ...) for `invalid_params`.
 */
export function checkTracker(input: unknown): { ok: true; tracker: IssueTracker } | { ok: false; problems: Array<{ name: string; reason: string }> } {
  const problems: Array<{ name: string; reason: string }> = [];
  const body = (input ?? {}) as { kind?: unknown; settings?: unknown };
  if (typeof body.kind !== 'string' || !(ISSUE_TRACKER_KINDS as readonly string[]).includes(body.kind)) {
    return { ok: false, problems: [{ name: 'kind', reason: `must be one of ${ISSUE_TRACKER_KINDS.join(', ')}` }] };
  }
  const kind = body.kind as IssueTrackerKind;
  if (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings)) {
    return { ok: false, problems: [{ name: 'settings', reason: 'must be an object' }] };
  }
  const raw = body.settings as Record<string, unknown>;
  const { required, optional } = TRACKER_FIELDS[kind];
  const settings: IssueTrackerSettings = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!(required as string[]).includes(name) && !(optional as string[]).includes(name)) {
      problems.push({ name: `settings.${name}`, reason: `isn't a setting of this kind of tracker (${[...required, ...optional].join(', ')})` });
      continue;
    }
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') {
      problems.push({ name: `settings.${name}`, reason: 'must be text' });
      continue;
    }
    (settings as Record<string, string>)[name] = value.trim();
  }
  for (const name of required) {
    if (!settings[name] && !problems.some((p) => p.name === `settings.${name}`)) problems.push({ name: `settings.${name}`, reason: 'is required' });
  }
  const problem = (name: keyof IssueTrackerSettings, reason: string) => problems.push({ name: `settings.${name}`, reason });

  if (settings.url) {
    const p = settings.url.length > 500 ? 'can be at most 500 characters' : httpUrlProblem(settings.url);
    if (p) problem('url', p);
    else {
      settings.url = normalizeBase(kind, settings.url);
      const segments = pathSegments(settings.url).length;
      if ((kind === 'GITHUB' || kind === 'GITLAB') && segments < 2) problem('url', `must be the ${kind === 'GITHUB' ? 'repository' : 'project'}'s address, such as https://${kind === 'GITHUB' ? 'github.com/acme/shop' : 'gitlab.com/acme/shop'}`);
      if (kind === 'AZURE_DEVOPS' && segments < 1) problem('url', "must be the project's address, such as https://dev.azure.com/acme/Shop");
    }
  }
  if (settings.project_key !== undefined) {
    settings.project_key = settings.project_key.toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(settings.project_key)) problem('project_key', 'must be a Jira project key, such as SHOP');
  }
  for (const name of ['project_id', 'issue_type_id'] as const) {
    if (settings[name] !== undefined && !/^\d{1,20}$/.test(settings[name]!)) problem(name, 'must be a number (Jira shows it in the project or issue type settings)');
  }
  if ((settings.project_id === undefined) !== (settings.issue_type_id === undefined)) {
    problem(settings.project_id === undefined ? 'project_id' : 'issue_type_id', 'is needed with the other: give the project id and issue type id together, or neither');
  }
  if (kind === 'AZURE_DEVOPS') {
    settings.work_item_type ??= 'Bug';
    if (settings.work_item_type.length > 100 || hasControl(settings.work_item_type)) problem('work_item_type', 'must be a work item type name, such as Bug');
  }
  if (settings.name !== undefined && (settings.name.length > 100 || hasControl(settings.name))) problem('name', 'can be at most 100 characters, without control characters');
  if (settings.link_template !== undefined) {
    if (settings.link_template.length > 1000) problem('link_template', 'can be at most 1000 characters');
    else if (!settings.link_template.includes('{id}')) problem('link_template', "must contain {id}, where the issue's id goes");
    else {
      const p = httpUrlProblem(settings.link_template.replaceAll('{id}', '1'));
      if (p) problem('link_template', p);
    }
  }
  if (settings.new_issue_template !== undefined) {
    if (settings.new_issue_template.length > 2000) problem('new_issue_template', 'can be at most 2000 characters');
    else {
      const p = httpUrlProblem(settings.new_issue_template.replaceAll('{title}', 't').replaceAll('{body}', 'b'));
      if (p) problem('new_issue_template', p);
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, tracker: { kind, settings } };
}

export type IssueReference = { ok: true; key: string; url: string | null } | { ok: false; reason: string };

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The address of `key` in the tracker, for keys in the tracker's own form. */
function addressOf(tracker: IssueTracker, key: string): string | null {
  const { url, link_template } = tracker.settings;
  switch (tracker.kind) {
    case 'JIRA':
      return `${url}/browse/${encodeURIComponent(key)}`;
    case 'GITHUB':
    case 'GITLAB': {
      const cross = /^([\w.-]+(?:\/[\w.-]+)+)#(\d+)$/.exec(key);
      const base = cross ? `${new URL(url!).origin}/${cross[1]}` : url!;
      const number = cross ? cross[2] : key.replace(/^#/, '');
      return tracker.kind === 'GITHUB' ? `${base}/issues/${number}` : `${base}/-/issues/${number}`;
    }
    case 'AZURE_DEVOPS':
      return `${url}/_workitems/edit/${key}`;
    case 'CUSTOM':
      return link_template!.replaceAll('{id}', encodeURIComponent(key));
  }
}

/** The tracker's key for one of its own issue addresses, or null for any other address. */
function keyFromAddress(tracker: IssueTracker, url: URL): string | null {
  const base = tracker.settings.url ? new URL(tracker.settings.url) : null;
  const sameSite = base !== null && url.origin === base.origin;
  switch (tracker.kind) {
    case 'JIRA': {
      if (!sameSite) return null;
      const browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)\/?$/.exec(url.pathname);
      const selected = url.searchParams.get('selectedIssue');
      const key = browse?.[1] ?? (selected && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(selected) ? selected : null);
      return key ? key.toUpperCase() : null;
    }
    case 'GITHUB':
    case 'GITLAB': {
      if (!sameSite) return null;
      const m = (tracker.kind === 'GITHUB' ? /^\/(.+?)\/issues\/(\d+)\/?$/ : /^\/(.+?)\/-\/(?:issues|work_items)\/(\d+)\/?$/).exec(url.pathname);
      if (!m) return null;
      const repo = m[1];
      return repo === base!.pathname.replace(/^\//, '') ? `#${m[2]}` : `${repo}#${m[2]}`;
    }
    case 'AZURE_DEVOPS': {
      if (!sameSite) return null;
      const m = /\/_workitems\/edit\/(\d+)\/?$/.exec(url.pathname);
      const fromQuery = url.searchParams.get('workitem');
      return m?.[1] ?? (fromQuery && /^\d+$/.test(fromQuery) ? fromQuery : null);
    }
    case 'CUSTOM': {
      const [before, ...rest] = tracker.settings.link_template!.split('{id}');
      if (rest.length !== 1) return null;
      const m = new RegExp(`^${escapeRegExp(before)}([^/?#\\s]+)${escapeRegExp(rest[0])}$`).exec(url.href);
      return m ? decodeURIComponent(m[1]) : null;
    }
  }
}

/** How a key looks for each tracker, for the refusal. */
const KEY_EXAMPLES: Record<IssueTrackerKind, string> = {
  JIRA: 'a Jira issue key such as SHOP-12',
  GITHUB: 'a GitHub issue number such as #12',
  GITLAB: 'a GitLab issue number such as #12',
  AZURE_DEVOPS: 'an Azure DevOps work item number such as 12',
  CUSTOM: 'an issue id without spaces',
};

/**
 * An issue key or link as a tester gives it, as the key and address kept: `SHOP-12`, `#12`, `12`,
 * `acme/web#3`, or a link (the tracker's own links become its key; any other http(s) link is kept
 * as itself). Only http and https links are accepted.
 */
export function parseIssueReference(tracker: IssueTracker | null, input: unknown): IssueReference {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, reason: 'Give an issue key or a link to the issue.' };
  const text = input.trim();
  if (text.length > MAX_ISSUE_REFERENCE) return { ok: false, reason: `An issue key or link can be at most ${MAX_ISSUE_REFERENCE} characters.` };
  if (hasControl(text)) return { ok: false, reason: "An issue key or link can't contain control characters." };

  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    const problem = httpUrlProblem(text);
    if (problem) return { ok: false, reason: `A link to an issue ${problem}.` };
    const url = new URL(text);
    const key = tracker ? keyFromAddress(tracker, url) : null;
    if (key) return { ok: true, key, url: addressOf(tracker!, key) };
    return { ok: true, key: url.href, url: url.href };
  }

  if (!tracker) return { ok: false, reason: "This project has no issue tracker set, so give the issue's full link (https://...)." };
  const refuse = (): IssueReference => ({ ok: false, reason: `"${text.length > 60 ? `${text.slice(0, 60)}…` : text}" isn't ${KEY_EXAMPLES[tracker.kind]}, or a link to an issue.` });
  let key: string | null = null;
  switch (tracker.kind) {
    case 'JIRA':
      if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(text)) key = text.toUpperCase();
      else if (/^\d+$/.test(text) && tracker.settings.project_key) key = `${tracker.settings.project_key}-${text}`;
      break;
    case 'GITHUB':
    case 'GITLAB': {
      const number = /^#?(\d+)$/.exec(text);
      if (number) key = `#${number[1]}`;
      else if (/^[\w.-]+(?:\/[\w.-]+)+#\d+$/.test(text)) key = text;
      break;
    }
    case 'AZURE_DEVOPS': {
      const number = /^#?(\d+)$/.exec(text);
      if (number) key = number[1];
      break;
    }
    case 'CUSTOM':
      if (/^\S+$/.test(text) && text.length <= 255) key = text;
      break;
  }
  if (!key) return refuse();
  return { ok: true, key, url: addressOf(tracker, key) };
}

/** What a bug report says: the case, its run, and what happened. */
export interface BugDetails {
  case: {
    external_id: string;
    title: string;
    preconditions?: string | null;
    steps?: Array<{ action: string; expected_result?: string | null }>;
  };
  plan?: string | null;
  run?: string | null;
  verdict?: string | null;
  tested_by?: string | null;
  executed_at?: string | null;
  notes?: string | null;
  failure_message?: string | null;
  environment?: string | null;
  /** The case in Tessick. */
  link?: string | null;
}

const VERDICT_WORDS: Record<string, string> = { FAILED: 'Failed', BLOCKED: 'Blocked', PASSED: 'Passed', SKIPPED: 'Skipped', RETEST_REQUIRED: 'Retest required', KNOWN_ISSUE: 'Known issue' };

/** A bug's title: "Failed: SHOP-12 Checkout with an expired card". */
export function bugTitle(details: BugDetails): string {
  const verdict = details.verdict ? VERDICT_WORDS[details.verdict] ?? details.verdict : 'Failed';
  const title = `${verdict}: ${details.case.external_id} ${details.case.title}`;
  return title.length > 250 ? `${title.slice(0, 249)}…` : title;
}

/** Markdown for GitHub and GitLab, plain text for the rest. */
export function bugFlavor(tracker: IssueTracker | null): 'markdown' | 'plain' {
  return tracker?.kind === 'GITHUB' || tracker?.kind === 'GITLAB' ? 'markdown' : 'plain';
}

/** A bug report's body: the case, its run and result, what the tester saw, the steps, and a link back. */
export function bugReport(details: BugDetails, flavor: 'markdown' | 'plain'): string {
  const md = flavor === 'markdown';
  const field = (label: string, value: string) => (md ? `**${label}:** ${value}` : `${label}: ${value}`);
  const heading = (text: string) => (md ? `### ${text}` : `${text}:`);
  const block = (text: string) => (md ? `\`\`\`\n${text.replace(/```/g, "'''")}\n\`\`\`` : text);
  const lines: string[] = [];
  lines.push(field('Test case', `${details.case.external_id} ${details.case.title}`));
  if (details.run) lines.push(field('Run', details.plan ? `${details.run} (plan: ${details.plan})` : details.run));
  else if (details.plan) lines.push(field('Plan', details.plan));
  if (details.verdict) {
    const by = details.tested_by ? ` by ${details.tested_by}` : '';
    const when = details.executed_at ? ` on ${details.executed_at.slice(0, 16).replace('T', ' ')} UTC` : '';
    lines.push(field('Result', `${VERDICT_WORDS[details.verdict] ?? details.verdict}${by}${when}`));
  }
  const section = (title: string, text: string | null | undefined, asBlock = false) => {
    if (!text?.trim()) return;
    lines.push('', heading(title), asBlock ? block(text.trim()) : text.trim());
  };
  section('What happened', details.notes);
  section('Failure message', details.failure_message, true);
  section('Preconditions', details.case.preconditions);
  const steps = details.case.steps ?? [];
  if (steps.length) {
    lines.push('', heading('Steps'));
    steps.forEach((step, i) => {
      lines.push(`${i + 1}. ${step.action.trim().replace(/\n/g, '\n   ')}`);
      if (step.expected_result?.trim()) lines.push(`   ${md ? '*Expected:*' : 'Expected:'} ${step.expected_result.trim().replace(/\n/g, '\n   ')}`);
    });
  }
  section('Environment', details.environment);
  if (details.link) lines.push('', md ? `[View in Tessick](${details.link})` : `View in Tessick: ${details.link}`);
  return lines.join('\n');
}

const CUT_NOTE = '\n\n… (cut short: the rest is in Tessick)';

/**
 * The tracker's new-issue page, filled in with `draft` where the tracker takes it (GitHub, GitLab,
 * Jira with its project and issue type ids, Azure DevOps' title, a custom template), or null when
 * a custom tracker has no new-issue address. The body is cut so the address stays under
 * MAX_NEW_ISSUE_URL; the web app copies the whole report to the clipboard as well.
 */
export function newIssueUrl(tracker: IssueTracker, draft: { title: string; body: string }): string | null {
  const build = (body: string): string | null => {
    const t = encodeURIComponent(draft.title);
    const b = encodeURIComponent(body);
    const { url } = tracker.settings;
    switch (tracker.kind) {
      case 'JIRA':
        return tracker.settings.project_id && tracker.settings.issue_type_id
          ? `${url}/secure/CreateIssueDetails!init.jspa?pid=${tracker.settings.project_id}&issuetype=${tracker.settings.issue_type_id}&summary=${t}&description=${b}`
          : `${url}/secure/CreateIssue!default.jspa`;
      case 'GITHUB':
        return `${url}/issues/new?title=${t}&body=${b}`;
      case 'GITLAB':
        return `${url}/-/issues/new?issue%5Btitle%5D=${t}&issue%5Bdescription%5D=${b}`;
      case 'AZURE_DEVOPS':
        return `${url}/_workitems/create/${encodeURIComponent(tracker.settings.work_item_type ?? 'Bug')}?[System.Title]=${t}`;
      case 'CUSTOM':
        return tracker.settings.new_issue_template ? tracker.settings.new_issue_template.replaceAll('{title}', t).replaceAll('{body}', b) : null;
    }
  };
  let body = draft.body;
  let address = build(body);
  for (let i = 0; address !== null && address.length > MAX_NEW_ISSUE_URL && body.length > 0 && i < 20; i++) {
    const over = address.length - MAX_NEW_ISSUE_URL;
    // Encoded characters can take up to 9 bytes each, so cut at least a ninth of the excess.
    const keep = Math.max(0, body.length - CUT_NOTE.length - Math.max(Math.ceil(over / 3), 50));
    body = keep > 0 ? `${body.slice(0, keep)}${CUT_NOTE}` : '';
    address = build(body);
  }
  return address;
}
