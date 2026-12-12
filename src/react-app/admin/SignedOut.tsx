import { useEffect, useState, type FormEvent } from "react";
import { accountApi, ApiError } from "../api";
import { adminApi } from "./api";
import { lastLoginWasHosted, loginPage, setToken } from "./session";

/**
 * Shown without a valid session. Standalone installs get a password form;
 * installs opened from a host app are told to open the calendar again from there.
 */
export function SignedOut({ ended, onSignedIn }: { ended: boolean; onSignedIn: () => void }) {
  const [mode, setMode] = useState<"checking" | "password" | "host" | "hosted" | "demo">("checking");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A self-hosted copy with accounts on: the owner's password form, and a link to /login for everyone else.
  const [othersLogIn, setOthersLogIn] = useState(false);

  useEffect(() => {
    // Hosted accounts log in on /login; the token was already cleared, so this flag is what remembers it. The config is
    // still asked: on a self-hosted copy the owner may use this browser after a team member or client did.
    const wasHosted = lastLoginWasHosted();
    let live = true;
    // A fresh browser on a hosted install (accounts on): send it to /login, never to the standalone password box. Not
    // inside a frame: that's a host app's embed (its storage is often partitioned), which signs in from the app.
    (window.self !== window.top && !wasHosted ? Promise.reject() : accountApi.config()).then(
      (cfg) => {
        if (!live) return;
        setOthersLogIn(!!cfg.owner_password);
        setMode(cfg.owner_password ? "password" : "hosted");
      },
      () => {
        if (wasHosted) {
          if (live) setMode("hosted");
          return;
        }
        // An empty password is always refused: 401 means password login exists, 404 means it doesn't.
        adminApi.login("").then(
          () => live && setMode("password"),
          (e) => live && setMode(e instanceof ApiError && e.error === "demo" ? "demo" : e instanceof ApiError && e.status === 404 ? "host" : "password"),
        );
      },
    );
    return () => {
      live = false;
    };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError("");
    try {
      const { token } = await adminApi.login(password);
      setToken(token, "password");
      onSignedIn();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? "That password isn't right."
          : err instanceof ApiError && err.status === 429
          ? "Too many tries. Wait 15 minutes and try again."
          : "We couldn't sign you in. Check your connection and try again.",
      );
      setBusy(false);
    }
  }

  async function openDemo() {
    setBusy(true);
    setError("");
    try {
      setToken((await adminApi.openDemo()).token, "password");
      onSignedIn();
    } catch {
      setError("The demo didn't open. Please try again.");
      setBusy(false);
    }
  }

  return (
    <div className="admin-center">
      <main className="admin-card">
        {mode === "checking" && <span className="skeleton block" aria-label="Loading" />}
        {mode === "hosted" && (
          <>
            <h1 className="title">{ended ? "Your session ended" : "Log in to your calendar"}</h1>
            <p className="lede">Log in again to keep going.</p>
            <a className="btn btn-primary" href={loginPage()}>
              Log in
            </a>
          </>
        )}
        {mode === "demo" && (
          <div className="form">
            <h1 className="title">Look around the demo</h1>
            <p className="lede">You’ll be the owner of a pretend agency with a team and four client businesses. Open anything you like; changes are switched off.</p>
            {error && <p className="field-error" role="alert">{error}</p>}
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void openDemo()}>
              {busy ? "Opening…" : "Open the dashboard"}
            </button>
          </div>
        )}
        {mode === "host" && (
          <>
            <h1 className="title">{ended ? "Your session ended" : "Sign in from your app"}</h1>
            <p className="lede">Open the calendar again from your app to keep going.</p>
          </>
        )}
        {mode === "password" && (
          <form className="form" onSubmit={submit}>
            <h1 className="title">{ended ? "Your session ended" : "Sign in to your calendar"}</h1>
            {ended && <p className="lede">Sign in again to keep going.</p>}
            <div className="field">
              <label className="label" htmlFor="owner-password">
                Password
              </label>
              <input
                id="owner-password"
                className="input"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                aria-invalid={!!error}
                aria-describedby={error ? "owner-password-error" : undefined}
                onChange={(e) => setPassword(e.target.value)}
              />
              {error && (
                <p className="field-error" id="owner-password-error" role="alert">
                  {error}
                </p>
              )}
            </div>
            <button className="btn btn-primary" type="submit" disabled={!password || busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            {othersLogIn && (
              <p className="muted center">
                Team member or client? <a href="/login">Log in here</a>
              </p>
            )}
          </form>
        )}
      </main>
    </div>
  );
}
