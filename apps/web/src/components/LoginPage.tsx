import React, { useEffect, useState } from 'react';
import { UserProfile } from './AuthModal';
import { jsonHeaders } from '../utils/session';

import { errorMessage as apiErrorMessage } from "../api/errors";
import { api } from "../api/routes";
import tessickMark from "../assets/tessick-mark.svg";
import tessickWordmark from "../assets/tessick-wordmark.svg";
interface LoginPageProps {
  onLoginSuccess: (user: UserProfile) => void;
  /** Why you're back here, e.g. the sign-in ended while you were working. */
  notice?: string | null;
}

/** What each `?sso_error=` from the server's single sign-on redirect means, for the person signing in. */
export const SSO_ERRORS: Record<string, string> = {
  NOT_CONFIGURED: "Single sign-on isn't set up on this server.",
  PROVIDER_UNREACHABLE: "The sign-in provider couldn't be reached. Try again in a minute, or ask your administrator.",
  FLOW_EXPIRED: 'That sign-in took too long or was started in another browser. Please try again.',
  PROVIDER_REFUSED: "The sign-in provider didn't let you in: you may have cancelled, or not have access to Tessick there.",
  CHECK_FAILED: "The sign-in couldn't be verified. Please try again; if it keeps happening, ask your administrator.",
  NO_EMAIL: "The sign-in provider didn't share your email address, which Tessick needs.",
  DOMAIN_NOT_ALLOWED: "Your email address isn't one this server lets sign in. Ask your administrator.",
  EMAIL_NOT_VERIFIED: 'A Tessick account already uses your email, but the provider doesn\'t confirm the address is yours. Ask your administrator.',
  NO_ACCOUNT: "You don't have a Tessick account yet. Ask your administrator to make one.",
  ACCOUNT_DISABLED: 'Your Tessick account is disabled. Ask your administrator.',
};

/** The `?sso_error=` the server's single sign-on redirect added, if any. */
function readSsoError(): string | null {
  return typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('sso_error');
}

export function LoginPage({ onLoginSuccess, notice }: LoginPageProps) {
  // Pre-filled only in the Vite dev build, for the throwaway in-memory dev database's admin.
  // A production build starts empty: a real database has no well-known admin password.
  const [username, setUsername] = useState<string>(import.meta.env.DEV ? 'admin' : '');
  const [password, setPassword] = useState<string>(import.meta.env.DEV ? 'password' : '');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [showForgotPasswordModal, setShowForgotPasswordModal] = useState<boolean>(false);
  // Demo mode (TESSICK_DEMO on the server): who to sign in as, shown and filled in. `public`: a
  // demo on the internet, shared by everyone and started over every night.
  const [demo, setDemo] = useState<{ username: string; password: string | null; public?: boolean } | null>(null);
  // Single sign-on, when an admin has set it up: the label for its button.
  const [sso, setSso] = useState<{ label: string } | null>(null);
  // Why an SSO sign-in came back refused (the server's redirect adds ?sso_error=CODE).
  const [ssoError] = useState<string | null>(readSsoError);
  // Then off the address, so a reload doesn't show it again. (In an effect: React may run a state
  // initializer twice, and the second run would find it gone.)
  useEffect(() => {
    if (!ssoError) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('sso_error');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }, [ssoError]);

  useEffect(() => {
    let cancelled = false;
    fetch(api.instance)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.sso) setSso(data.sso);
        if (cancelled || !data?.demo) return;
        setDemo(data.demo);
        // Only fields nobody has typed in yet.
        setUsername((u) => (u === '' || (import.meta.env.DEV && u === 'admin') ? data.demo.username : u));
        if (data.demo.password) {
          setPassword((p) => (p === '' || (import.meta.env.DEV && p === 'password') ? data.demo.password : p));
        }
      })
      // Only a convenience: without it the page works as before.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setIsLoading(true);

    try {
      const res = await fetch(api.login, {
        method: 'POST',
        headers: jsonHeaders(),
        // The server keeps the sign-in in an HttpOnly cookie (never readable here) rather
        // than returning a token for this page to store.
        body: JSON.stringify({ username, password, session: 'cookie' }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 429) {
          // Locked account or too many attempts: say so and when to retry.
          setErrorMessage(apiErrorMessage(data) || 'Too many failed sign-in attempts. Please wait and try again.');
          return;
        }
        if (data?.code === 'PASSWORD_SIGN_IN_OFF') {
          // The password was right, but this server wants single sign-on for everyone but admins.
          setErrorMessage(apiErrorMessage(data));
          return;
        }
        throw new Error(apiErrorMessage(data) || 'The email and/or password are not correct.');
      }

      const data = await res.json();

      onLoginSuccess(data.user);
    } catch (err: any) {
      // No client-side fallback session here: a failed/unreachable login must not silently grant
      // a fake Admin session. (Previously, hitting admin/password while the request errored out --
      // e.g. offline -- fabricated one locally; removed 2026-09-11, since it never proved anything
      // to the server and just risked showing a session that wasn't real.)
      const isNetworkError =
        err?.name === 'TypeError' ||
        err?.message?.includes('fetch') ||
        err?.message?.includes('Failed to fetch') ||
        err?.message?.includes('NetworkError');

      setErrorMessage(
        isNetworkError
          ? 'Unable to reach the server. Please check your connection and try again.'
          : 'The email and/or password are not correct.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        width: '100vw',
        backgroundColor: '#090d16',
        backgroundImage: 'radial-gradient(ellipse 80% 80% at 50% -20%, rgba(59, 130, 246, 0.15), rgba(255, 255, 255, 0))',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        color: '#f8fafc',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* BACKGROUND DECORATIVE GLOW */}
      <div
        style={{
          position: 'absolute',
          top: '20%',
          left: '50%',
          transform: 'translate(-50%, -50%)',
          width: '500px',
          height: '500px',
          background: 'radial-gradient(circle, rgba(124, 58, 237, 0.12) 0%, rgba(0, 0, 0, 0) 70%)',
          pointerEvents: 'none',
        }}
      />

      {/* LOGIN CARD */}
      <div
        style={{
          width: '100%',
          maxWidth: '440px',
          backgroundColor: 'rgba(15, 23, 42, 0.85)',
          backdropFilter: 'blur(16px)',
          border: '1px solid rgba(255, 255, 255, 0.1)',
          borderRadius: '12px',
          padding: '36px',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.7)',
          zIndex: 10,
        }}
      >
        {/* LOGO & TITLE */}
        <div style={{ textAlign: 'center', marginBottom: '28px' }}>
          <img src={tessickMark} alt="" style={{ height: '56px', display: 'block', margin: '0 auto 16px' }} />
          <h1 style={{ margin: '0 0 10px 0', lineHeight: 0 }}>
            <img src={tessickWordmark} alt="Tessick" style={{ height: '24px' }} />
          </h1>
          <p style={{ fontSize: '13px', color: '#94a3b8', margin: 0 }}>
            Enterprise Test Execution & Quality Assurance
          </p>
        </div>

        {/* DEMO MODE: WHO TO SIGN IN AS */}
        {demo && (
          <div
            role="note"
            style={{
              backgroundColor: 'rgba(251, 191, 36, 0.12)',
              border: '1px solid rgba(251, 191, 36, 0.45)',
              color: '#fde68a',
              padding: '10px 12px',
              borderRadius: '6px',
              fontSize: '13px',
              marginBottom: '20px',
              lineHeight: 1.5,
            }}
          >
            <strong>{demo.public ? 'Public demo.' : 'Demo instance.'}</strong> Sign in as <code>{demo.username}</code>
            {demo.password ? (
              <>
                {' '}with the password <code>{demo.password}</code>
              </>
            ) : null}
            {demo.public
              ? ". Everyone who signs in shares this demo, so others see what you change, and it starts over every night. Don't enter anything private."
              : ". It's for trying Tessick: don't keep real data here."}
          </div>
        )}

        {/* SINGLE SIGN-ON: a plain link, so the browser goes to the provider and back */}
        {sso && (
          <>
            <a
              href={api.oidcStart}
              style={{
                display: 'block',
                textAlign: 'center',
                padding: '12px',
                borderRadius: '6px',
                border: '1px solid #475569',
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                fontWeight: 700,
                fontSize: '14px',
                textDecoration: 'none',
                marginBottom: '16px',
              }}
            >
              Sign in with {sso.label}
            </a>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', color: '#64748b', fontSize: '12px', marginBottom: '16px' }}>
              <span style={{ flex: 1, height: '1px', backgroundColor: '#334155' }} />
              or with a password
              <span style={{ flex: 1, height: '1px', backgroundColor: '#334155' }} />
            </div>
          </>
        )}
        {ssoError && !errorMessage && (
          <div
            role="alert"
            style={{
              backgroundColor: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              color: '#fca5a5',
              padding: '10px 12px',
              borderRadius: '6px',
              fontSize: '13px',
              marginBottom: '16px',
            }}
          >
            ⚠️ {SSO_ERRORS[ssoError] ?? 'Single sign-on didn\'t work. Try again, or ask your administrator.'}
          </div>
        )}

        {/* LOG IN FORM */}
        <form onSubmit={handleLogin}>
          {/* USERNAME FIELD */}
          <div style={{ marginBottom: '18px' }}>
            <label
              htmlFor="username"
              style={{
                display: 'block',
                fontSize: '12px',
                fontWeight: 600,
                color: '#cbd5e1',
                marginBottom: '6px',
                textTransform: 'uppercase',
                letterSpacing: '0.5px',
              }}
            >
              Username or Email
            </label>
            <input
              id="username"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Enter your username or email"
              required
              autoFocus
              style={{
                width: '100%',
                padding: '10px 14px',
                backgroundColor: '#1e293b',
                border: '1px solid #334155',
                borderRadius: '6px',
                color: '#f8fafc',
                fontSize: '14px',
                boxSizing: 'border-box',
                outline: 'none',
                transition: 'border-color 0.2s',
              }}
              onFocus={(e) => (e.target.style.borderColor = '#38bdf8')}
              onBlur={(e) => (e.target.style.borderColor = '#334155')}
            />
          </div>

          {/* PASSWORD FIELD WITH EYE TOGGLE */}
          <div style={{ marginBottom: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
              <label
                htmlFor="password"
                style={{
                  fontSize: '12px',
                  fontWeight: 600,
                  color: '#cbd5e1',
                  textTransform: 'uppercase',
                  letterSpacing: '0.5px',
                }}
              >
                Password
              </label>
              <button
                type="button"
                onClick={() => setShowForgotPasswordModal(true)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#38bdf8',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  padding: 0,
                  textDecoration: 'underline',
                }}
              >
                Forgot password?
              </button>
            </div>
            <div style={{ position: 'relative' }}>
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
                style={{
                  width: '100%',
                  padding: '10px 40px 10px 14px',
                  backgroundColor: '#1e293b',
                  border: '1px solid #334155',
                  borderRadius: '6px',
                  color: '#f8fafc',
                  fontSize: '14px',
                  boxSizing: 'border-box',
                  outline: 'none',
                  transition: 'border-color 0.2s',
                }}
                onFocus={(e) => (e.target.style.borderColor = '#38bdf8')}
                onBlur={(e) => (e.target.style.borderColor = '#334155')}
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                title={showPassword ? 'Hide password' : 'Show password'}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                style={{
                  position: 'absolute',
                  right: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: showPassword ? '#38bdf8' : '#94a3b8',
                  fontSize: '16px',
                  cursor: 'pointer',
                  padding: '4px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  lineHeight: 1,
                }}
              >
                {showPassword ? (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          {/* ERROR ALERT ABOVE LOG IN BUTTON */}
          {notice && !errorMessage && (
            <div
              style={{
                backgroundColor: 'rgba(251, 191, 36, 0.12)',
                border: '1px solid rgba(251, 191, 36, 0.45)',
                color: '#fde68a',
                padding: '10px 12px',
                borderRadius: '6px',
                fontSize: '13px',
                marginBottom: '12px',
              }}
            >
              {notice}
            </div>
          )}
          {errorMessage && (
            <div
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                color: '#fca5a5',
                padding: '10px 12px',
                borderRadius: '6px',
                fontSize: '13px',
                fontWeight: 500,
                marginBottom: '16px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span>⚠️</span>
              <span>{errorMessage}</span>
            </div>
          )}

          {/* LOG IN BUTTON */}
          <button
            type="submit"
            disabled={isLoading}
            style={{
              width: '100%',
              padding: '12px',
              backgroundColor: '#0284c7',
              backgroundImage: 'linear-gradient(to right, #0284c7, #2563eb)',
              border: 'none',
              borderRadius: '6px',
              color: '#ffffff',
              fontWeight: 700,
              fontSize: '14px',
              cursor: isLoading ? 'not-allowed' : 'pointer',
              boxShadow: '0 4px 14px rgba(2, 132, 199, 0.4)',
              transition: 'opacity 0.2s, transform 0.1s',
            }}
          >
            {isLoading ? 'Authenticating...' : 'Log In'}
          </button>
        </form>
      </div>

      {/* FORGOT PASSWORD MODAL */}
      {showForgotPasswordModal && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.75)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
        >
          <div
            style={{
              width: '400px',
              backgroundColor: '#0f172a',
              border: '1px solid #334155',
              borderRadius: '10px',
              padding: '24px',
              color: '#f8fafc',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
              <span style={{ fontSize: '20px' }}>🔑</span>
              <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#38bdf8' }}>
                Password Reset Assistance
              </h3>
            </div>
            <p style={{ fontSize: '13px', color: '#94a3b8', lineHeight: '1.5', marginBottom: '20px' }}>
              Self-service user registration and automated password resets are disabled for security compliance.
              <br /><br />
              Please contact your <strong>Tessick System Administrator</strong> or user manager to issue new credentials or reset your account password.
            </p>
            <button
              onClick={() => setShowForgotPasswordModal(false)}
              style={{
                width: '100%',
                padding: '10px',
                backgroundColor: '#334155',
                border: 'none',
                borderRadius: '6px',
                color: '#ffffff',
                fontWeight: 600,
                fontSize: '13px',
                cursor: 'pointer',
              }}
            >
              Understand & Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
