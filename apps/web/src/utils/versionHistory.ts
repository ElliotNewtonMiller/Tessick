// A case's version history in Spec mode: the version menu's rows, and what changed between a
// version and the latest ("Show changes since vN").
import type { CaseVersion, Step } from "../types";

type Op<T> = { kind: "same"; a: T; b: T } | { kind: "removed"; a: T } | { kind: "added"; b: T };

/** The longest common subsequence of `a` and `b`, as the edits that turn `a` into `b`. */
export function lcs<T>(a: T[], b: T[], same: (x: T, y: T) => boolean): Op<T>[] {
  // lengths[i][j]: the LCS of a[i..] and b[j..].
  const lengths = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] = same(a[i], b[j]) ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const ops: Op<T>[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (same(a[i], b[j])) ops.push({ kind: "same", a: a[i++], b: b[j++] });
    else if (lengths[i + 1][j] >= lengths[i][j + 1]) ops.push({ kind: "removed", a: a[i++] });
    else ops.push({ kind: "added", b: b[j++] });
  }
  while (i < a.length) ops.push({ kind: "removed", a: a[i++] });
  while (j < b.length) ops.push({ kind: "added", b: b[j++] });
  return ops;
}

export type LineChange = { kind: "same" | "added" | "removed"; text: string };

/** Line by line, what changed from `before` to `after` (summary, preconditions). */
export function lineDiff(before: string | null, after: string | null): LineChange[] {
  const lines = (text: string | null) => (text ? text.split("\n") : []);
  return lcs(lines(before), lines(after), (x, y) => x === y).map((op) =>
    op.kind === "added" ? { kind: "added", text: op.b } : { kind: op.kind, text: op.a },
  );
}

export type StepChange =
  | { kind: "same"; before: Step; after: Step }
  | { kind: "changed"; before: Step; after: Step }
  | { kind: "removed"; before: Step }
  | { kind: "added"; after: Step };

/**
 * Step by step, what changed from `before` to `after`: steps are matched in order by their action
 * and expected result, and a step removed where another was added counts as changed.
 */
export function stepDiff(before: Step[], after: Step[]): StepChange[] {
  const ops = lcs(before, after, (x, y) => x.action === y.action && x.expected_result === y.expected_result);
  const changes: StepChange[] = [];
  for (let k = 0; k < ops.length; ) {
    const op = ops[k];
    if (op.kind === "same") {
      changes.push({ kind: "same", before: op.a, after: op.b });
      k++;
      continue;
    }
    // A run of removed steps, then a run of added ones: pair them up as changes.
    const removed: Step[] = [];
    const added: Step[] = [];
    while (k < ops.length && ops[k].kind === "removed") removed.push((ops[k++] as { a: Step }).a);
    while (k < ops.length && ops[k].kind === "added") added.push((ops[k++] as { b: Step }).b);
    const paired = Math.min(removed.length, added.length);
    for (let n = 0; n < paired; n++) changes.push({ kind: "changed", before: removed[n], after: added[n] });
    for (const s of removed.slice(paired)) changes.push({ kind: "removed", before: s });
    for (const s of added.slice(paired)) changes.push({ kind: "added", after: s });
  }
  return changes;
}

/** Whether anything changed from one version to another. */
export function versionsDiffer(before: CaseVersion, after: CaseVersion): boolean {
  return (
    (before.summary ?? "") !== (after.summary ?? "") ||
    (before.preconditions ?? "") !== (after.preconditions ?? "") ||
    stepDiff(before.steps, after.steps).some((c) => c.kind !== "same")
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "12 Oct", with the year when it isn't this year's. */
export function shortDate(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
}

const STATUS_TEXT: Record<string, string> = { DRAFT: "Draft", APPROVED: "Approved", DEPRECATED: "Deprecated" };

export function statusText(status: string): string {
  return STATUS_TEXT[status] ?? status;
}

/** Who made a version and when, and who approved it: "by bob, 12 Oct · approved by alice". */
export function versionOrigin(v: CaseVersion, now = new Date()): string {
  const made = `by ${v.author_name ?? "someone"}, ${shortDate(v.created_at, now)}`;
  return v.reviewer_name ? `${made} · approved by ${v.reviewer_name}` : made;
}
