import React, { useEffect, useRef, useState } from "react";
import { checkTracker, newIssueUrl, parseIssueReference, type IssueTrackerKind, type IssueTrackerSettings } from "../../../../packages/core/src/issues";
import { authHeaders, jsonHeaders } from "../utils/session";
import { errorMessage } from "../api/errors";
import { api } from "../api/routes";

/**
 * Admin Panel "Issue Tracker" tab: which tracker a project files bugs in (Jira, GitHub, GitLab,
 * Azure DevOps, or any other by its link addresses). Tessick keeps no credentials and never calls
 * it: issue keys become links, and Execute mode's "File a bug" opens its new-issue page. Needs
 * PROJECT_CREATE (as editing a project). The server side is apps/server/src/routes/issueLinks.ts.
 */

interface ProjectOption {
  id: string;
  name: string;
  permissions?: string[];
}

const KINDS: Array<{ kind: IssueTrackerKind; label: string }> = [
  { kind: "JIRA", label: "Jira" },
  { kind: "GITHUB", label: "GitHub Issues" },
  { kind: "GITLAB", label: "GitLab Issues" },
  { kind: "AZURE_DEVOPS", label: "Azure DevOps" },
  { kind: "CUSTOM", label: "Another tracker (link addresses)" },
];

/** The fields each kind takes: label, placeholder, help. */
const FIELDS: Record<IssueTrackerKind, Array<{ name: keyof IssueTrackerSettings; label: string; placeholder: string; help?: string }>> = {
  JIRA: [
    { name: "url", label: "Jira site", placeholder: "https://acme.atlassian.net" },
    { name: "project_key", label: "Project key (optional)", placeholder: "SHOP", help: "So a bare number, such as 12, means SHOP-12." },
    {
      name: "project_id",
      label: "Project id (optional)",
      placeholder: "10001",
      help: "With the issue type id, File a bug fills in Jira's create page (Jira Data Center; Jira Cloud may ignore it, and the details are copied either way).",
    },
    { name: "issue_type_id", label: "Issue type id (optional)", placeholder: "10004" },
  ],
  GITHUB: [{ name: "url", label: "Repository", placeholder: "https://github.com/acme/shop" }],
  GITLAB: [{ name: "url", label: "Project", placeholder: "https://gitlab.com/acme/shop" }],
  AZURE_DEVOPS: [
    { name: "url", label: "Project", placeholder: "https://dev.azure.com/acme/Shop" },
    { name: "work_item_type", label: "Work item type", placeholder: "Bug" },
  ],
  CUSTOM: [
    { name: "name", label: "Name", placeholder: "Redmine" },
    { name: "link_template", label: "Issue address, with {id}", placeholder: "https://redmine.acme.com/issues/{id}" },
    {
      name: "new_issue_template",
      label: "New-issue address (optional), with {title} and {body}",
      placeholder: "https://redmine.acme.com/projects/shop/issues/new?issue[subject]={title}&issue[description]={body}",
    },
  ],
};

const SAMPLE_KEY: Record<IssueTrackerKind, string> = { JIRA: "SHOP-12", GITHUB: "#12", GITLAB: "#12", AZURE_DEVOPS: "12", CUSTOM: "12" };

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "7px 9px",
  backgroundColor: "#0f172a",
  border: "1px solid #334155",
  borderRadius: "4px",
  color: "#e2e8f0",
  fontSize: "12px",
  boxSizing: "border-box",
};
const labelStyle: React.CSSProperties = { fontSize: "11px", color: "#94a3b8", fontWeight: 700, display: "block", marginBottom: "4px" };
const buttonStyle: React.CSSProperties = {
  padding: "6px 12px",
  borderRadius: "4px",
  border: "1px solid #334155",
  backgroundColor: "transparent",
  color: "#cbd5e1",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};
const primaryButton: React.CSSProperties = { ...buttonStyle, backgroundColor: "#0284c7", border: "none", color: "#fff" };
const amberBanner: React.CSSProperties = {
  fontSize: "12px",
  color: "#fde68a",
  backgroundColor: "#78350f",
  border: "1px solid #92400e",
  borderRadius: "6px",
  padding: "8px 10px",
  display: "flex",
  alignItems: "center",
  gap: "8px",
  flexWrap: "wrap",
};

export function IssueTrackerPanel({ projects }: { projects: ProjectOption[] }) {
  const manageable = projects.filter((p) => !p.permissions || p.permissions.includes("PROJECT_CREATE") || p.permissions.includes("SYSTEM_ADMIN"));
  const [projectId, setProjectId] = useState<string>(manageable[0]?.id ?? "");
  const [saved, setSaved] = useState<{ kind: IssueTrackerKind; settings: IssueTrackerSettings } | null>(null);
  const [kind, setKind] = useState<IssueTrackerKind>("JIRA");
  const [values, setValues] = useState<IssueTrackerSettings>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const loadSeq = useRef(0);

  useEffect(() => {
    // Also when the chosen project leaves the list (deleted, or replaced after a sign-in).
    if (!manageable.some((p) => p.id === projectId)) setProjectId(manageable[0]?.id ?? "");
  }, [manageable, projectId]);

  useEffect(() => {
    const seq = ++loadSeq.current;
    setSaved(null);
    setKind("JIRA");
    setValues({});
    setNotice(null);
    setFieldErrors({});
    setConfirmRemove(false);
    if (!projectId) return;
    setLoading(true);
    fetch(api.projectIssueTracker(projectId), { headers: authHeaders() })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (seq !== loadSeq.current) return;
        if (!res.ok) {
          setNotice({ ok: false, text: errorMessage(data) || "The tracker couldn't be loaded." });
          return;
        }
        const t = data.issue_tracker;
        if (t) {
          setSaved({ kind: t.kind, settings: t.settings });
          setKind(t.kind);
          setValues(t.settings);
        }
      })
      .catch(() => seq === loadSeq.current && setNotice({ ok: false, text: "The server couldn't be reached." }))
      .finally(() => seq === loadSeq.current && setLoading(false));
  }, [projectId]);

  // Only this kind's fields are sent.
  const settings: IssueTrackerSettings = Object.fromEntries(
    FIELDS[kind].map((f) => [f.name, values[f.name]?.trim() ?? ""]).filter(([, v]) => v !== ""),
  );
  const checked = checkTracker({ kind, settings });
  const preview = (() => {
    if (!checked.ok) return null;
    const ref = parseIssueReference(checked.tracker, SAMPLE_KEY[kind]);
    return {
      link: ref.ok ? `${ref.key} → ${ref.url}` : null,
      newIssue: newIssueUrl(checked.tracker, { title: "Tessick: checking the new-issue page", body: "Opened from Tessick's issue tracker settings. Close it without saving." }),
    };
  })();

  const save = async () => {
    setBusy(true);
    setNotice(null);
    setFieldErrors({});
    try {
      const res = await fetch(api.projectIssueTracker(projectId), { method: "PUT", headers: jsonHeaders(), body: JSON.stringify({ kind, settings }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFieldErrors(Object.fromEntries((data.invalid_params ?? []).map((p: { name: string; reason: string }) => [p.name.replace(/^settings\./, ""), p.reason])));
        setNotice({ ok: false, text: errorMessage(data) || "The tracker wasn't saved." });
        return;
      }
      const t = data.issue_tracker;
      setSaved({ kind: t.kind, settings: t.settings });
      setValues(t.settings);
      setNotice({ ok: true, text: `Saved. Testers can now link ${t.label} issues and file bugs from Execute mode.` });
    } catch {
      setNotice({ ok: false, text: "The server couldn't be reached." });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setConfirmRemove(false);
    try {
      const res = await fetch(api.projectIssueTracker(projectId), { method: "DELETE", headers: authHeaders() });
      if (!res.ok && res.status !== 404) {
        setNotice({ ok: false, text: errorMessage(await res.json().catch(() => ({}))) || "The tracker wasn't removed." });
        return;
      }
      setSaved(null);
      setValues({});
      setKind("JIRA");
      setNotice({ ok: true, text: "Removed. Issues already linked keep their links." });
    } catch {
      setNotice({ ok: false, text: "The server couldn't be reached." });
    } finally {
      setBusy(false);
    }
  };

  if (manageable.length === 0) {
    return <div style={{ fontSize: "13px", color: "#64748b" }}>You don't set up any project (that needs PROJECT_CREATE).</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px", flex: 1, overflowY: "auto", minHeight: 0, maxWidth: "720px" }} data-testid="issue-tracker-panel">
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <label style={{ ...labelStyle, marginBottom: 0 }}>PROJECT</label>
        <select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ ...inputStyle, width: "auto" }} aria-label="Project">
          {manageable.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        {saved && <span style={{ fontSize: "11px", color: "#4ade80" }}>● Set</span>}
      </div>
      <p style={{ margin: 0, fontSize: "11px", color: "#64748b", lineHeight: 1.5 }}>
        Where this project's bugs are filed. Testers link issues to a failed case by key or link, and <strong>File a bug</strong> in Execute mode opens the
        tracker's new-issue page with the case, its steps, the run and their notes. Tessick stores no tracker credentials and never calls it.
      </p>

      {notice && (
        <div
          style={{
            fontSize: "12px",
            padding: "8px 10px",
            borderRadius: "6px",
            color: notice.ok ? "#86efac" : "#fca5a5",
            backgroundColor: notice.ok ? "#052e16" : "#450a0a",
            border: `1px solid ${notice.ok ? "#16a34a" : "#991b1b"}`,
          }}
        >
          {notice.text}
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: "12px", color: "#64748b" }}>Loading…</div>
      ) : (
        <>
          <div>
            <label style={labelStyle} htmlFor="issue-tracker-kind">
              TRACKER
            </label>
            <select id="issue-tracker-kind" value={kind} onChange={(e) => setKind(e.target.value as IssueTrackerKind)} style={inputStyle}>
              {KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>

          {FIELDS[kind].map((f) => (
            <div key={f.name}>
              <label style={labelStyle} htmlFor={`issue-tracker-${f.name}`}>
                {f.label.toUpperCase()}
              </label>
              <input
                id={`issue-tracker-${f.name}`}
                value={values[f.name] ?? ""}
                placeholder={f.placeholder}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                style={{ ...inputStyle, ...(fieldErrors[f.name] ? { borderColor: "#dc2626" } : {}) }}
              />
              {fieldErrors[f.name] && <div style={{ fontSize: "11px", color: "#fca5a5", marginTop: "3px" }}>{fieldErrors[f.name]}</div>}
              {f.help && <div style={{ fontSize: "11px", color: "#64748b", marginTop: "3px" }}>{f.help}</div>}
            </div>
          ))}

          <div style={{ fontSize: "11px", color: "#94a3b8", backgroundColor: "#0f172a", border: "1px solid #1e293b", borderRadius: "6px", padding: "8px 10px", lineHeight: 1.6 }}>
            {preview ? (
              <>
                <div>
                  Links: <code style={{ color: "#cbd5e1", overflowWrap: "anywhere" }}>{preview.link}</code>
                </div>
                <div>
                  New issues:{" "}
                  {preview.newIssue ? (
                    <a href={preview.newIssue} target="_blank" rel="noreferrer" style={{ color: "#7dd3fc" }}>
                      Try the new-issue page ↗
                    </a>
                  ) : (
                    "no new-issue address: File a bug copies the details for pasting"
                  )}
                </div>
              </>
            ) : (
              <span>
                {checked.ok
                  ? ""
                  : checked.problems.every((p) => p.reason === "is required")
                    ? "Fill in the fields above to see how issue keys become links."
                    : checked.problems
                        .filter((p) => p.reason !== "is required")
                        .map((p) => `${FIELDS[kind].find((f) => `settings.${f.name}` === p.name)?.label ?? p.name}: ${p.reason}`)
                        .join("; ")}
              </span>
            )}
          </div>

          {confirmRemove && (
            <div style={amberBanner}>
              <span>⚠️ Remove this project's tracker? Issues already linked keep their links, but testers can't file bugs or link keys until one is set again.</span>
              <button onClick={() => setConfirmRemove(false)} style={buttonStyle}>
                Cancel
              </button>
              <button onClick={remove} style={{ ...primaryButton, backgroundColor: "#dc2626" }} disabled={busy}>
                Remove Anyway
              </button>
            </div>
          )}

          <div style={{ display: "flex", gap: "8px" }}>
            <button onClick={save} style={primaryButton} disabled={busy || !checked.ok}>
              {busy ? "Saving…" : "Save"}
            </button>
            {saved && !confirmRemove && (
              <button onClick={() => setConfirmRemove(true)} style={buttonStyle} disabled={busy}>
                Remove
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
