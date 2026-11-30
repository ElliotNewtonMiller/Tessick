import { useCallback, useEffect, useRef, useState } from "react";
import type { IssueTracker } from "../../../../packages/core/src/issues";
import type { EarlierIssue, IssueLinkItem, TestCase } from "../types";
import { api } from "../api/routes";
import { errorMessage } from "../api/errors";
import { authHeaders, jsonHeaders } from "../utils/session";

export interface IssueLinksOptions {
  workspaceMode: "EXECUTION" | "SPECIFICATION";
  projectId: string;
  runId: string;
  runStatus: string | undefined;
  activeCase: TestCase | null;
  /** Bumped by useExecution each time a result is recorded (the first one makes linking possible). */
  resultsRecorded: number;
  showToast: (msg: string) => void;
  onAuthExpired: () => void;
}

interface CanAdd {
  allowed: boolean;
  code: string | null;
  reason: string | null;
}

const NOT_YET: CanAdd = { allowed: false, code: null, reason: null };

/**
 * Execute mode: the issues linked to the active case's execution in the selected run, the ones
 * linked in its earlier runs, and the project's tracker (for keys, and File a bug). Linking and
 * removing go to the server, which says whether each is allowed (`can_add`, `can_delete`).
 */
export function useIssueLinks({ workspaceMode, projectId, runId, runStatus, activeCase, resultsRecorded, showToast, onAuthExpired }: IssueLinksOptions) {
  const caseId = workspaceMode === "EXECUTION" ? activeCase?.test_case_id ?? null : null;
  const target = runId && caseId ? `${runId}/${caseId}` : null;
  const [tracker, setTracker] = useState<IssueTracker | null>(null);
  const [trackerLabel, setTrackerLabel] = useState<string>("");
  const [items, setItems] = useState<IssueLinkItem[]>([]);
  const [earlier, setEarlier] = useState<EarlierIssue[]>([]);
  const [canAdd, setCanAdd] = useState<CanAdd>(NOT_YET);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const loadSeqRef = useRef(0);
  const trackerSeqRef = useRef(0);
  const targetRef = useRef(target);
  targetRef.current = target;

  // The project's tracker, whenever the project changes (and when Execute mode opens).
  useEffect(() => {
    const seq = ++trackerSeqRef.current;
    setTracker(null);
    setTrackerLabel("");
    if (!projectId || workspaceMode !== "EXECUTION") return;
    fetch(api.projectIssueTracker(projectId), { headers: authHeaders() })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (seq !== trackerSeqRef.current || !res.ok) return;
        const t = data.issue_tracker;
        setTracker(t ? { kind: t.kind, settings: t.settings } : null);
        setTrackerLabel(t?.label ?? "");
      })
      .catch(() => undefined);
  }, [projectId, workspaceMode]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!runId || !caseId) return;
    try {
      const res = await fetch(api.runCaseIssues(runId, caseId), { headers: authHeaders() });
      const data = await res.json().catch(() => ({}));
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setItems([]);
        setEarlier([]);
        setCanAdd(NOT_YET);
        setLoadError(errorMessage(data) || "The linked issues couldn't be loaded.");
        return;
      }
      setItems(data.issue_links ?? []);
      setEarlier(data.earlier ?? []);
      setCanAdd(data.can_add ?? NOT_YET);
      setLoadError(null);
    } catch {
      if (seq === loadSeqRef.current) setLoadError("The linked issues couldn't be loaded.");
    }
  }, [runId, caseId]);

  // Another case or run: nothing of the last one may show while this one loads.
  useEffect(() => {
    loadSeqRef.current++;
    setItems([]);
    setEarlier([]);
    setCanAdd(NOT_YET);
    setLoadError(null);
    setInput("");
  }, [target]);

  useEffect(() => {
    load();
  }, [load, resultsRecorded, runStatus]);

  /** Links `issue` (a key or a link), or what's typed. */
  const link = useCallback(
    async (issue = input) => {
      const text = issue.trim();
      if (!runId || !caseId || !target || !text) return;
      if (!canAdd.allowed) {
        showToast(canAdd.reason ?? "Issues can't be linked to this case now.");
        return;
      }
      setBusy(true);
      try {
        const res = await fetch(api.runCaseIssues(runId, caseId), { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ issue: text }) });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) return onAuthExpired();
        if (!res.ok) {
          showToast(errorMessage(data) || "The issue wasn't linked.");
          return;
        }
        if (issue === input) setInput("");
        if (data.issue_link?.duplicate) showToast(`${data.issue_link.issue_key} is already linked.`);
      } catch {
        showToast("The server couldn't be reached.");
        return;
      } finally {
        setBusy(false);
      }
      if (targetRef.current === target) load();
    },
    [input, runId, caseId, target, canAdd, showToast, onAuthExpired, load],
  );

  const unlink = useCallback(
    async (item: IssueLinkItem) => {
      try {
        const res = await fetch(api.issueLink(item.id), { method: "DELETE", headers: authHeaders() });
        if (!res.ok && res.status !== 404) {
          showToast(errorMessage(await res.json().catch(() => ({}))) || `${item.issue_key} wasn't removed.`);
          return;
        }
      } catch {
        showToast("The server couldn't be reached.");
        return;
      }
      load();
    },
    [showToast, load],
  );

  return { tracker, trackerLabel, items, earlier, canAdd, loadError, input, setInput, busy, link, unlink };
}

export type IssueLinks = ReturnType<typeof useIssueLinks>;
