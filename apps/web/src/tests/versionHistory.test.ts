import { describe, it, expect } from 'vitest';
import { lineDiff, shortDate, stepDiff, versionOrigin, versionsDiffer } from '../utils/versionHistory';
import type { CaseVersion, Step } from '../types';

const step = (n: number, action: string, expected_result = ''): Step => ({ id: `s${n}-${action}`, step_number: n, action, expected_result });
const version = (over: Partial<CaseVersion>): CaseVersion => ({
  id: 'v', version_number: 1, status: 'APPROVED', summary: null, preconditions: null, steps: [],
  author_name: 'bob', reviewer_name: null, created_at: '2026-10-12T12:00:00.000Z', ...over,
});

describe('versionHistory', () => {
  it('lineDiff marks added, removed and unchanged lines', () => {
    expect(lineDiff('Signed in\nCart has one item', 'Signed in\nCart has two items\nA saved card')).toEqual([
      { kind: 'same', text: 'Signed in' },
      { kind: 'removed', text: 'Cart has one item' },
      { kind: 'added', text: 'Cart has two items' },
      { kind: 'added', text: 'A saved card' },
    ]);
    expect(lineDiff(null, 'New')).toEqual([{ kind: 'added', text: 'New' }]);
    expect(lineDiff('Old', '')).toEqual([{ kind: 'removed', text: 'Old' }]);
    expect(lineDiff(null, null)).toEqual([]);
  });

  it('stepDiff pairs a removed step with the one added in its place as changed', () => {
    const before = [step(1, 'Open checkout', 'The card form shows'), step(2, 'Pay', 'Receipt'), step(3, 'Sign out')];
    const after = [step(1, 'Open checkout', 'The saved card is offered'), step(2, 'Pay', 'Receipt'), step(3, 'Check the email', 'It arrived')];
    expect(stepDiff(before, after).map((c) => c.kind)).toEqual(['changed', 'same', 'changed']);
    const changed = stepDiff(before, after)[0];
    expect(changed.kind === 'changed' && [changed.before.expected_result, changed.after.expected_result]).toEqual(['The card form shows', 'The saved card is offered']);
  });

  it('stepDiff finds added, removed and moved steps', () => {
    const a = step(1, 'A');
    const b = step(2, 'B');
    const c = step(3, 'C');
    expect(stepDiff([a, b], [a, b, c]).map((x) => x.kind)).toEqual(['same', 'same', 'added']);
    expect(stepDiff([a, b, c], [a, c]).map((x) => x.kind)).toEqual(['same', 'removed', 'same']);
    // Moving C before A: one stays, the other is removed in one place and added in another.
    expect(stepDiff([a, b, c], [c, a, b]).map((x) => x.kind)).toEqual(['added', 'same', 'same', 'removed']);
    expect(stepDiff([], []).length).toBe(0);
  });

  it('versionsDiffer looks at the summary, preconditions and steps', () => {
    const v1 = version({ steps: [step(1, 'A')] });
    expect(versionsDiffer(v1, { ...v1, id: 'v2' })).toBe(false);
    expect(versionsDiffer(v1, { ...v1, preconditions: 'Signed in' })).toBe(true);
    expect(versionsDiffer(v1, { ...v1, summary: '' })).toBe(false);
    expect(versionsDiffer(v1, { ...v1, steps: [step(1, 'A'), step(2, 'B')] })).toBe(true);
  });

  it("says who made a version and when, and who approved it", () => {
    const now = new Date('2026-11-25T12:00:00.000Z');
    expect(shortDate('2026-10-12T12:00:00.000Z', now)).toBe('12 Oct');
    expect(shortDate('2025-03-02T12:00:00.000Z', now)).toBe('2 Mar 2025');
    expect(versionOrigin(version({}), now)).toBe('by bob, 12 Oct');
    expect(versionOrigin(version({ reviewer_name: 'alice' }), now)).toBe('by bob, 12 Oct · approved by alice');
  });
});
