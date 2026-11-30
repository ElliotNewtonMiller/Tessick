/** How an issue key shows: itself, or a plain link shortened to its site and path. */
export function issueLabel(key: string): string {
  if (!/^https?:\/\//i.test(key)) return key;
  try {
    const url = new URL(key);
    const text = `${url.host}${url.pathname}${url.search}`.replace(/\/$/, "");
    return text.length > 40 ? `${text.slice(0, 39)}…` : text;
  } catch {
    return key;
  }
}

/** An issue as a small chip: a link to it when it has one, with an optional remove button. */
export function IssueChip({ issueKey, url, onRemove, title }: { issueKey: string; url: string | null; onRemove?: () => void; title?: string }) {
  const label = issueLabel(issueKey);
  return (
    <span
      style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "2px 8px", border: "1px solid #7f1d1d", borderRadius: "999px", backgroundColor: "#1f1315", fontSize: "11px", maxWidth: "100%" }}
      title={title ?? (url ?? issueKey)}
    >
      <span aria-hidden>🐞</span>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" style={{ color: "#fca5a5", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {label} ↗
        </a>
      ) : (
        <span style={{ color: "#fca5a5", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      )}
      {onRemove && (
        <button
          onClick={onRemove}
          aria-label={`Remove ${label}`}
          title="Remove the link (the issue itself is untouched)"
          style={{ padding: 0, marginLeft: "2px", border: "none", background: "none", color: "#9ca3af", fontSize: "12px", cursor: "pointer", lineHeight: 1 }}
        >
          ×
        </button>
      )}
    </span>
  );
}

/** A list of issues as chips, for reports. */
export function IssueChips({ issues }: { issues: Array<{ key: string; url: string | null }> | undefined }) {
  if (!issues?.length) return null;
  return (
    <span style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px" }}>
      {issues.map((i) => (
        <IssueChip key={i.key} issueKey={i.key} url={i.url} />
      ))}
    </span>
  );
}
