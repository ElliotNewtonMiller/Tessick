import { useEffect, useRef, useState } from "react";
import type { CaseVersion } from "../../types";
import { statusText, versionOrigin } from "../../utils/versionHistory";

interface VersionMenuProps {
  /** The version the pane shows: the latest, or an earlier one being looked at. */
  shown: { id: string; version_number: number; status: string };
  latestId: string | null;
  /** Every version, newest first; null until loaded. */
  versions: CaseVersion[] | null;
  /** Loads the versions (each time the menu opens, so a draft edited meanwhile is current). */
  onOpen: () => void;
  onPick: (versionId: string | null) => void;
}

/** The version badge in a case's details: a button opening the list of its versions. */
export function VersionMenu({ shown, latestId, versions, onOpen, onPick }: VersionMenuProps) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const approved = shown.status === "APPROVED";
  return (
    <span ref={boxRef} style={{ position: "relative", display: "inline-block" }}>
      <button
        type="button"
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
        title="Versions of this case"
        aria-haspopup="listbox"
        aria-expanded={open}
        style={{
          fontSize: "11px",
          padding: "2px 8px",
          borderRadius: "4px",
          border: "none",
          backgroundColor: approved ? "#064e3b" : "#1f2937",
          color: approved ? "#34d399" : "#9ca3af",
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        v{shown.version_number} {shown.status} ▾
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="Versions"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            zIndex: 20,
            minWidth: "300px",
            maxHeight: "320px",
            overflowY: "auto",
            backgroundColor: "#111827",
            border: "1px solid #334155",
            borderRadius: "6px",
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.45)",
            padding: "4px",
          }}
        >
          {!versions && <div style={{ padding: "8px 10px", fontSize: "12px", color: "#9ca3af" }}>Loading versions…</div>}
          {versions?.map((v) => {
            const isLatest = v.id === latestId;
            const isShown = v.id === shown.id;
            return (
              <button
                key={v.id}
                type="button"
                role="option"
                aria-selected={isShown}
                onClick={() => {
                  onPick(isLatest ? null : v.id);
                  setOpen(false);
                }}
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  gap: "8px",
                  width: "100%",
                  textAlign: "left",
                  padding: "7px 10px",
                  border: "none",
                  borderRadius: "4px",
                  backgroundColor: isShown ? "rgba(59, 130, 246, 0.18)" : "transparent",
                  color: "#e5e7eb",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                <span style={{ width: "12px", color: "#60a5fa" }}>{isShown ? "✓" : ""}</span>
                <span style={{ fontWeight: 700, minWidth: "28px" }}>v{v.version_number}</span>
                <span style={{ color: v.status === "APPROVED" ? "#34d399" : v.status === "DRAFT" ? "#fbbf24" : "#9ca3af" }}>
                  {statusText(v.status)}
                </span>
                <span style={{ color: "#9ca3af", flex: 1 }}>{versionOrigin(v)}</span>
                {isLatest && <span style={{ color: "#6b7280", fontSize: "11px" }}>latest</span>}
              </button>
            );
          })}
        </div>
      )}
    </span>
  );
}
