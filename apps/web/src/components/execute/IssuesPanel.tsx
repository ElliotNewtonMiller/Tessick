import { bugFlavor, bugReport, bugTitle, newIssueUrl, type BugDetails } from "../../../../../packages/core/src/issues";
import { useApp } from "../../app/AppContext";
import type { IssueLinks } from "../../hooks/useIssueLinks";
import type { TestCase, WorkspaceData } from "../../types";
import { IssueChip, issueLabel } from "../IssueChip";

const labelStyle = {
  fontSize: "11px",
  fontWeight: 600,
  color: "#6b7280",
  textTransform: "uppercase" as const,
};

const smallButton = (enabled: boolean) => ({
  padding: "4px 10px",
  backgroundColor: enabled ? "#1f2937" : "transparent",
  border: "1px solid #374151",
  borderRadius: "4px",
  color: enabled ? "#e5e7eb" : "#4b5563",
  fontSize: "12px",
  cursor: enabled ? "pointer" : "not-allowed",
  whiteSpace: "nowrap" as const,
});

/** The case in Tessick's Reports (run summary, this case), for a bug report to link back to. */
function reportLink(workspace: WorkspaceData | null, caseId: string | undefined): string | null {
  if (!workspace || !caseId) return null;
  const q = new URLSearchParams({ project: workspace.project.id, plan: workspace.plan.id, run: workspace.run.id, case: caseId });
  return `${window.location.origin}/#/reports/run?${q.toString()}`;
}

/**
 * The Issues section in Execute mode, between the notes and the evidence: the bugs linked to
 * the active case's execution in this run, linking another (a key or a link), "File a bug" in
 * the project's tracker (its new-issue page, filled in, and the report on the clipboard), and
 * the issues linked to the case in its earlier runs.
 */
export function IssuesPanel({
  issues,
  activeCase,
  workspace,
  notes,
  onInputFocus,
  onInputBlur,
}: {
  issues: IssueLinks;
  activeCase: TestCase;
  workspace: WorkspaceData | null;
  /** What's in the notes box now, saved or not. */
  notes: string;
  onInputFocus: () => void;
  onInputBlur: () => void;
}) {
  const { showToast, currentUser, globalCan } = useApp();
  const { tracker, trackerLabel, items, earlier, canAdd, loadError, input, setInput, busy, link, unlink } = issues;
  const linkedKeys = new Set(items.map((i) => i.issue_key));
  const earlierHere = earlier.filter((e) => !linkedKeys.has(e.issue_key));

  const fileBug = () => {
    if (!tracker) return;
    const details: BugDetails = {
      case: {
        external_id: activeCase.external_id,
        title: activeCase.title,
        preconditions: activeCase.preconditions,
        steps: (activeCase.steps ?? []).map((s) => ({ action: s.action, expected_result: s.expected_result })),
      },
      plan: workspace?.plan.name,
      run: workspace?.run.name,
      verdict: activeCase.latest_verdict !== "UNTESTED" ? activeCase.latest_verdict : null,
      tested_by: currentUser?.username,
      notes,
      link: reportLink(workspace, activeCase.test_case_id),
    };
    const title = bugTitle(details);
    const body = bugReport(details, bugFlavor(tracker));
    const url = newIssueUrl(tracker, { title, body });
    // Opened in the click itself, so popup blockers allow it.
    if (url) window.open(url, "_blank", "noopener,noreferrer");
    const copied = navigator.clipboard?.writeText(`${title}\n\n${body}`);
    const said = url
      ? `Opened ${trackerLabel}'s new-issue page. The bug details are also on the clipboard, if it didn't fill them in. Paste the new issue's key here to link it.`
      : `The bug details are on the clipboard. Paste the new issue's key here once it's filed.`;
    (copied ?? Promise.reject())
      .then(() => showToast(said))
      .catch(() => showToast(url ? `Opened ${trackerLabel}'s new-issue page. Paste the new issue's key here to link it.` : "The bug details couldn't be copied."));
  };

  const placeholder = tracker
    ? { JIRA: "SHOP-12", GITHUB: "#12", GITLAB: "#12", AZURE_DEVOPS: "12", CUSTOM: "the issue's id" }[tracker.kind]
    : null;

  return (
    <div style={{ marginTop: "20px" }} data-testid="issues-panel">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", gap: "8px" }}>
        <span style={labelStyle}>Issues{items.length > 0 ? ` (${items.length})` : ""}</span>
        {tracker ? (
          <button onClick={fileBug} title={`Opens ${trackerLabel}'s new-issue page with this case, its steps, the run and your notes, and copies them too.`} style={smallButton(true)}>
            🐞 File a bug in {trackerLabel}
          </button>
        ) : (
          globalCan.hasProjectCreatePermission && (
            <span style={{ fontSize: "11px", color: "#6b7280" }}>Set this project's tracker in the Admin Panel (Issue Tracker) to file bugs from here.</span>
          )
        )}
      </div>

      {loadError ? (
        <div style={{ fontSize: "12px", color: "#fca5a5" }}>{loadError}</div>
      ) : (
        <>
          {items.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
              {items.map((item) => (
                <IssueChip
                  key={item.id}
                  issueKey={item.issue_key}
                  url={item.url}
                  title={`${item.url ?? item.issue_key}\nLinked by ${item.created_by}`}
                  onRemove={item.can_delete ? () => unlink(item) : undefined}
                />
              ))}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              link();
            }}
            style={{ display: "flex", gap: "6px" }}
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onFocus={onInputFocus}
              onBlur={onInputBlur}
              disabled={!canAdd.allowed || busy}
              title={canAdd.allowed ? undefined : (canAdd.reason ?? undefined)}
              aria-label="Link an issue"
              placeholder={canAdd.allowed ? (placeholder ? `Link an issue: ${placeholder}, or a link` : "Link an issue: paste its link") : (canAdd.reason ?? "Record a result to link issues")}
              style={{
                flex: 1,
                minWidth: 0,
                padding: "5px 8px",
                backgroundColor: "#111827",
                border: "1px solid #1f2937",
                borderRadius: "4px",
                color: "#f9fafb",
                fontSize: "12px",
                outline: "none",
              }}
            />
            <button type="submit" disabled={!canAdd.allowed || busy || !input.trim()} style={smallButton(canAdd.allowed && !busy && Boolean(input.trim()))}>
              Link
            </button>
          </form>
          {earlierHere.length > 0 && (
            <div style={{ marginTop: "8px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", fontSize: "11px", color: "#6b7280" }}>
              <span>Linked before:</span>
              {earlierHere.map((e) => (
                <span key={e.issue_key} style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                  <IssueChip issueKey={e.issue_key} url={e.url} title={`${e.url ?? e.issue_key}\nIn ${e.run_name}`} />
                  <span>({e.run_name})</span>
                  {canAdd.allowed && (
                    <button onClick={() => link(e.issue_key)} title={`Link ${issueLabel(e.issue_key)} to this run too`} style={{ ...smallButton(true), padding: "1px 6px", fontSize: "11px" }}>
                      + Link here too
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
