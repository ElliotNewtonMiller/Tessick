import React, { useEffect, useState } from "react";
import { authHeaders, jsonHeaders } from "../utils/session";
import { errorMessage } from "../api/errors";
import { api } from "../api/routes";

interface SsoSettings {
  enabled: boolean;
  label: string;
  issuer: string;
  client_id: string;
  has_client_secret: boolean;
  /** A secret is saved but the server can't decrypt it (its SECRETS_KEY is missing or changed). */
  client_secret_unreadable: boolean;
  /** False when the server has no SECRETS_KEY, so it can't store a secret. */
  can_store_secret: boolean;
  create_users: boolean;
  default_role: string;
  allowed_domains: string[];
  trust_email: boolean;
  password_sign_in: "all" | "admins";
  redirect_base: string;
  redirect_uri: string;
  ready: boolean;
}

const CALLBACK_PATH = "/api/v1/auth/oidc/callback";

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
const checkLabel: React.CSSProperties = { ...labelStyle, display: "flex", alignItems: "flex-start", gap: "6px", cursor: "pointer", fontWeight: 600 };
const buttonStyle: React.CSSProperties = {
  padding: "7px 14px",
  borderRadius: "4px",
  border: "1px solid #334155",
  backgroundColor: "transparent",
  color: "#cbd5e1",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};
const section: React.CSSProperties = { backgroundColor: "#111827", border: "1px solid #1f2937", borderRadius: "8px", padding: "16px" };
const amber: React.CSSProperties = { fontSize: "12px", color: "#fde68a", backgroundColor: "#78350f", border: "1px solid #92400e", borderRadius: "6px", padding: "8px 10px", marginBottom: "12px" };
const hint: React.CSSProperties = { margin: "4px 0 0", fontSize: "11px", color: "#64748b" };

/** Admin Panel "SSO" tab: single sign-on with an OpenID Connect provider (services/sso.ts on the server). */
export function SsoSettingsPanel({ roles }: { roles: string[] }) {
  const [settings, setSettings] = useState<SsoSettings | null>(null);
  const [form, setForm] = useState({
    enabled: false,
    label: "",
    issuer: "",
    client_id: "",
    client_secret: "",
    create_users: true,
    default_role: "Tester",
    allowed_domains: "",
    trust_email: false,
    password_sign_in: "all" as "all" | "admins",
    redirect_base: "",
  });
  const [secretTouched, setSecretTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const applySettings = (s: SsoSettings) => {
    setSettings(s);
    setForm({
      enabled: s.enabled,
      label: s.label,
      issuer: s.issuer,
      client_id: s.client_id,
      client_secret: "",
      create_users: s.create_users,
      default_role: s.default_role,
      allowed_domains: s.allowed_domains.join(", "),
      trust_email: s.trust_email,
      password_sign_in: s.password_sign_in,
      // Until saved, the address this browser is using.
      redirect_base: s.redirect_base || (typeof window !== "undefined" ? window.location.origin : ""),
    });
    setSecretTouched(false);
  };

  useEffect(() => {
    fetch(api.admin.ssoSettings, { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Failed to load SSO settings (${r.status})`))))
      .then((d) => applySettings(d.settings))
      .catch((e) => setNotice({ ok: false, text: e.message }));
  }, []);

  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    if (ok) setTimeout(() => setNotice((n) => (n?.text === text ? null : n)), 3500);
  };

  const save = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        ...form,
        allowed_domains: form.allowed_domains.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean),
      };
      if (!secretTouched) delete body.client_secret;
      const res = await fetch(api.admin.ssoSettings, { method: "PUT", headers: jsonHeaders(), body: JSON.stringify(body) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(d) || "Couldn't save");
      applySettings(d.settings);
      flash(true, d.settings.ready ? "✓ Saved. The sign-in page now offers single sign-on." : "✓ Saved.");
    } catch (e) {
      flash(false, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const checkProvider = async () => {
    setBusy(true);
    try {
      const res = await fetch(api.admin.ssoSettingsTest, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ issuer: form.issuer }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorMessage(d) || "Couldn't check the provider");
      if (d.provider.ok) flash(true, `✓ Found the provider: ${d.provider.issuer}`);
      else flash(false, `The provider couldn't be read: ${d.provider.error}`);
    } catch (e) {
      flash(false, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const text = (key: "label" | "issuer" | "client_id" | "client_secret" | "allowed_domains" | "redirect_base", label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div>
      <label style={labelStyle} htmlFor={`sso-${key}`}>
        {label}
      </label>
      <input
        id={`sso-${key}`}
        value={form[key]}
        onChange={(e) => {
          setForm((f) => ({ ...f, [key]: e.target.value }));
          if (key === "client_secret") setSecretTouched(true);
        }}
        style={inputStyle}
        {...props}
      />
    </div>
  );
  const check = (key: "enabled" | "create_users" | "trust_email", label: string, detail?: string) => (
    <label style={checkLabel}>
      <input type="checkbox" checked={form[key]} onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.checked }))} style={{ marginTop: "2px" }} />
      <span>
        {label}
        {detail && <span style={{ display: "block", color: "#64748b", fontWeight: 400, marginTop: "2px" }}>{detail}</span>}
      </span>
    </label>
  );

  const redirectUri = `${form.redirect_base.replace(/\/+$/, "")}${CALLBACK_PATH}`;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {notice && (
        <div
          role="status"
          style={{
            backgroundColor: notice.ok ? "#052e16" : "#450a0a",
            border: `1px solid ${notice.ok ? "#16a34a" : "#991b1b"}`,
            color: notice.ok ? "#86efac" : "#fca5a5",
            padding: "8px 12px",
            borderRadius: "6px",
            fontSize: "12px",
            overflowWrap: "anywhere",
          }}
        >
          {notice.text}
        </div>
      )}

      <section style={section}>
        <h3 style={{ margin: "0 0 4px", fontSize: "14px", color: "#e2e8f0" }}>Single sign-on (OpenID Connect)</h3>
        <p style={{ margin: "0 0 12px", fontSize: "11px", color: "#64748b" }}>
          People sign in through your identity provider: Microsoft Entra ID, Okta, Google, Keycloak, Authentik and others. Register Tessick there as a web
          application, then fill in what it gives you. Roles stay managed here, in the User Roster.
        </p>
        {settings?.client_secret_unreadable && <div style={amber}>⚠️ The saved client secret can't be read: the server's SECRETS_KEY is missing or has changed. Enter the secret again and save.</div>}
        {settings && !settings.can_store_secret && (
          <div style={amber}>⚠️ The server has no SECRETS_KEY, so it can't store a client secret securely. Set SECRETS_KEY (32+ characters) in its environment and restart it.</div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
          {text("redirect_base", "TESSICK'S ADDRESS", { placeholder: "https://tessick.example.com" })}
          <div>
            <label style={labelStyle}>REDIRECT URI (REGISTER THIS WITH THE PROVIDER)</label>
            <div style={{ display: "flex", gap: "6px" }}>
              <input readOnly value={redirectUri} style={{ ...inputStyle, color: "#a5b4fc" }} onFocus={(e) => e.target.select()} aria-label="Redirect URI" />
              <button
                type="button"
                style={buttonStyle}
                onClick={() => navigator.clipboard?.writeText(redirectUri).then(() => flash(true, "✓ Redirect URI copied."), () => {})}
              >
                Copy
              </button>
            </div>
          </div>
          {text("issuer", "ISSUER URL", { placeholder: "https://login.microsoftonline.com/<tenant>/v2.0" })}
          {text("label", "BUTTON LABEL", { placeholder: "SSO", maxLength: 60 })}
          {text("client_id", "CLIENT ID", { autoComplete: "off" })}
          {text("client_secret", "CLIENT SECRET", {
            type: "password",
            autoComplete: "new-password",
            placeholder: settings?.client_secret_unreadable ? "Saved secret unreadable — enter it again" : settings?.has_client_secret ? "•••••••• (saved, encrypted — type to replace)" : "",
          })}
        </div>
        <p style={hint}>
          The sign-in page will say “Sign in with {form.label.trim() || "SSO"}”. Tessick asks for the <code>openid email profile</code> scopes.
        </p>
      </section>

      <section style={section}>
        <h3 style={{ margin: "0 0 10px", fontSize: "14px", color: "#e2e8f0" }}>Who can sign in</h3>
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {check("create_users", "Create an account for someone signing in for the first time", "Otherwise only people who already have an account (matched by email) can sign in.")}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={labelStyle} htmlFor="sso-default-role">
                NEW ACCOUNTS' GLOBAL ROLE
              </label>
              <select
                id="sso-default-role"
                value={form.default_role}
                onChange={(e) => setForm((f) => ({ ...f, default_role: e.target.value }))}
                style={inputStyle}
              >
                {(roles.includes(form.default_role) ? roles : [form.default_role, ...roles])
                  .filter((r) => r !== "Admin")
                  .map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
              </select>
            </div>
            {text("allowed_domains", "ALLOWED EMAIL DOMAINS (EMPTY: ANY)", { placeholder: "example.com, example.org" })}
          </div>
          {check(
            "trust_email",
            "Trust this provider's email addresses",
            "Links someone to the existing account with their email even when the provider doesn't mark the address verified. Microsoft Entra ID usually needs this; only tick it if people can't change their own email there."
          )}
          <div>
            <label style={labelStyle} htmlFor="sso-password">
              PASSWORD SIGN-IN
            </label>
            <select
              id="sso-password"
              value={form.password_sign_in}
              onChange={(e) => setForm((f) => ({ ...f, password_sign_in: e.target.value as "all" | "admins" }))}
              style={{ ...inputStyle, width: "auto" }}
            >
              <option value="all">Everyone may still use a password</option>
              <option value="admins">Only admins (everyone else uses single sign-on)</option>
            </select>
            <p style={hint}>Admins can always sign in with a password, so a problem with the provider can't lock everyone out.</p>
          </div>
        </div>
      </section>

      <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
        {check("enabled", "Turn on single sign-on")}
        <span style={{ flex: 1 }} />
        <button type="button" onClick={checkProvider} disabled={busy || !form.issuer.trim()} style={buttonStyle}>
          Check provider
        </button>
        <button type="button" onClick={save} disabled={busy} style={{ ...buttonStyle, backgroundColor: "#0284c7", border: "none", color: "#fff" }}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
