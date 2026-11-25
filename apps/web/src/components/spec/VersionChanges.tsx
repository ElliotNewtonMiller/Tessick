import type { CaseVersion } from "../../types";
import { lineDiff, stepDiff, type LineChange } from "../../utils/versionHistory";

// "Show changes since vN": an earlier version compared with the latest, in the case details.

const box = { marginBottom: "16px", backgroundColor: "#111827", padding: "12px", borderRadius: "6px", border: "1px solid #1f2937" };
const heading = { fontSize: "11px", fontWeight: 600, color: "#6b7280", textTransform: "uppercase" as const, marginBottom: "4px" };
const ADDED = { color: "#4ade80", backgroundColor: "rgba(34, 197, 94, 0.1)" };
const REMOVED = { color: "#f87171", backgroundColor: "rgba(239, 68, 68, 0.08)", textDecoration: "line-through" };

function Lines({ label, changes }: { label: string; changes: LineChange[] }) {
  if (changes.length === 0) return null;
  return (
    <div style={box}>
      <div style={heading}>{label}</div>
      {changes.map((c, i) => (
        <div
          key={i}
          style={{
            fontSize: "12px",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            padding: "1px 4px",
            color: "#d1d5db",
            ...(c.kind === "added" ? ADDED : c.kind === "removed" ? REMOVED : {}),
          }}
        >
          {c.kind === "added" ? "+ " : c.kind === "removed" ? "− " : "  "}
          {c.text || " "}
        </div>
      ))}
    </div>
  );
}

export function VersionChanges({ before, after }: { before: CaseVersion; after: CaseVersion }) {
  const steps = stepDiff(before.steps, after.steps);
  const tag = (text: string, color: string) => (
    <span style={{ fontSize: "10px", fontWeight: 700, color, marginLeft: "4px" }}>{text}</span>
  );
  return (
    <>
      <Lines label="Summary" changes={lineDiff(before.summary, after.summary)} />
      <Lines label="Preconditions" changes={lineDiff(before.preconditions, after.preconditions)} />
      <div style={{ ...heading, marginBottom: "8px" }}>
        Steps <span style={{ textTransform: "none" }}>(v{before.version_number} → v{after.version_number})</span>
      </div>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
        <thead>
          <tr style={{ borderBottom: "1px solid #1f2937", color: "#9ca3af", textAlign: "left" }}>
            <th style={{ padding: "6px", width: "90px" }}>#</th>
            <th style={{ padding: "6px" }}>Action</th>
            <th style={{ padding: "6px" }}>Expected Result</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((c, i) => {
            const cell = { padding: "8px 6px", whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const, verticalAlign: "top" as const };
            if (c.kind === "changed") {
              const field = (old: string, now: string) =>
                old === now ? (
                  now
                ) : (
                  <>
                    <div style={REMOVED}>{old || " "}</div>
                    <div style={ADDED}>{now || " "}</div>
                  </>
                );
              return (
                <tr key={i} style={{ borderBottom: "1px solid #1f2937", color: "#d1d5db", backgroundColor: "rgba(245, 158, 11, 0.06)" }}>
                  <td style={{ ...cell, fontWeight: 600 }}>
                    {c.after.step_number}
                    {tag("CHANGED", "#fbbf24")}
                  </td>
                  <td style={cell}>{field(c.before.action, c.after.action)}</td>
                  <td style={{ ...cell, color: "#a7f3d0" }}>{field(c.before.expected_result, c.after.expected_result)}</td>
                </tr>
              );
            }
            const step = c.kind === "removed" ? c.before : c.after;
            const look = c.kind === "added" ? ADDED : c.kind === "removed" ? REMOVED : {};
            return (
              <tr key={i} style={{ borderBottom: "1px solid #1f2937", color: "#d1d5db" }}>
                <td style={{ ...cell, fontWeight: 600 }}>
                  {c.kind === "removed" ? "" : step.step_number}
                  {c.kind === "added" && tag("ADDED", "#4ade80")}
                  {c.kind === "removed" && tag("REMOVED", "#f87171")}
                </td>
                <td style={{ ...cell, ...look }}>{step.action}</td>
                <td style={{ ...cell, color: c.kind === "same" ? "#a7f3d0" : undefined, ...look }}>{step.expected_result}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
