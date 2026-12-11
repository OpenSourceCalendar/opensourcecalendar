import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../api";
import { adminApi, setUnauthorizedHandler } from "../admin/api";
import { captureSessionFromUrl, clearToken, getToken, setClientId, setToken } from "../admin/session";
import { Setup } from "../admin/Setup";
import { Card, Loading, LOGIN_ERRORS, PasswordForm, SignInOptions, SignupForm, useAccountConfig, useTurnstile } from "./AccountPages";

// /oauth/authorize: an AI app (Claude, ChatGPT…) sends the person here to connect it to their calendar. The app's
// request is checked and kept on the server; this page signs the person in, shows who is asking and what it may do,
// and moves to the app only on a click (Allow, Cancel, or "Go back" after a fault). The page's own calls are bare fetches:
// never X-Client / X-Member, so the page can't be made to connect some other calendar than the sign-in's own. A new
// account gets the app's first-run set-up form here; it only makes the calendar, and Allow is still its own click
// after. That form calls adminApi, which would add those headers: setClientId(null) before it shows is what keeps
// the promise, so it must stay ahead of the form.

const PAGE = "/oauth/authorize";
const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"];

type Scope = "bookings" | "calendar";
type Reason = "not_available" | "no_calendar" | "team_off";
type View = {
  site: string; name: string; business: string | null; email: string | null; scope: Scope; can_allow: boolean; reason?: Reason;
  /** No calendar yet, and this sign-in may make its own (decided on the server). */
  can_setup?: boolean;
};
/** A message instead of the Allow screen. `back`: the app's own address, followed only on a click. */
type Fault = { text: ReactNode; back?: string; returnTo?: string; signOut?: boolean };

const TITLE = "Connect an AI app to your calendar";
const EXPIRED = "This request has expired. Go back to the app and connect again.";
const NOT_HERE = "Connecting an AI app isn't available here.";
const NETWORK = "We couldn't reach the server. Check your connection and try again.";
const REASONS: Record<Reason, ReactNode> = {
  not_available: "This account can't connect an AI app this way. Keys still work: ask the account owner.",
  no_calendar: (
    <>
      Finish setting up your calendar first: <a href="/admin" target="_blank" rel="noopener">open the app</a>, then come back to
      this page and reload it, or go back to the AI app and connect again.
    </>
  ),
  team_off: "This team is switched off, so its members can't connect.",
};
const ACCESS: Record<Scope, [string, string]> = {
  calendar: ["Full access", "See and manage bookings, hours, services, customers, the team and calendar settings, and any client businesses this account manages."],
  bookings: ["Bookings only", "Find, make, move and cancel bookings."],
};

/** Only ever to a web address: never `javascript:` or the like, whatever the server answered. */
const webUrl = (u: unknown): u is string => typeof u === "string" && (u.startsWith("https://") || u.startsWith("http://"));

/** POST JSON to /api/oauth. `session`: the sign-in's token, sent in the header (never a cookie another site could use). */
async function post(path: string, body: unknown, session?: string): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (session !== undefined) headers.Authorization = `Session ${session}`;
  const res = await fetch(`/api/oauth${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const data: unknown = await res.json().catch(() => null);
  return { status: res.status, data: data && typeof data === "object" ? (data as Record<string, unknown>) : {} };
}

function requestFault(status: number, data: Record<string, unknown>): Fault {
  if (status === 404) return { text: NOT_HERE };
  if (status === 429) return { text: "Too many tries. Wait a while and try again." };
  const text = "This app's request to connect isn't valid, so it can't go ahead.";
  if (webUrl(data.back) && typeof data.return_to === "string") return { text, back: data.back, returnTo: data.return_to };
  return { text: `${text} Go back to the app and connect again.` };
}

export function AuthorizePage() {
  // A Google sign-in comes back with #login=<token>: into storage and out of the address bar before anything else.
  const [session, setSession] = useState(() => {
    captureSessionFromUrl();
    return getToken();
  });
  const cfg = useAccountConfig();
  const human = useTurnstile(cfg && cfg !== "off" ? cfg.turnstile_site_key : null);
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const [requestId, setRequestId] = useState(() => params.get("request"));
  // A self-hosted copy with accounts on: the owner asked for the owner password form.
  const [ownerForm, setOwnerForm] = useState(false);
  const [fault, setFault] = useState<Fault | null>(() =>
    !params.get("request") && !params.get("client_id") ? { text: "This page opens when an AI app connects to your calendar. Start from the app." } : null,
  );
  const [view, setView] = useState<View | null>(null);
  // A failed Google sign-in comes back with ?error=<code>: read once, then out of the address bar (a reload or a later
  // sign-in doesn't show it again).
  const [loginError, setLoginError] = useState(() => params.get("error") ?? "");
  const [scope, setScope] = useState<Scope>("calendar");
  const [busy, setBusy] = useState(false);
  // Bumped to load the view again (the set-up form made the calendar).
  const [reload, setReload] = useState(0);
  // "Create a free account" was clicked: the sign-up form instead of the sign-in forms (signing in stays the default).
  const [signingUp, setSigningUp] = useState(false);

  useEffect(() => {
    document.title = "Connect an AI app";
    const url = new URL(window.location.href);
    if (url.searchParams.has("error")) {
      url.searchParams.delete("error");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  }, []);

  // The app's request: checked and stored on the server, then only its id stays in the address bar (a reload doesn't
  // start a second one). Waits for the config, which may first move the page to the install's own address.
  useEffect(() => {
    if (!cfg || requestId || fault) return;
    let live = true;
    const query = Object.fromEntries(FIELDS.flatMap((k): [string, string][] => (params.has(k) ? [[k, params.get(k)!]] : [])));
    post("/request", query).then(
      ({ status, data }) => {
        if (!live) return;
        if (status !== 200 || typeof data.request !== "string") return setFault(requestFault(status, data));
        window.history.replaceState(null, "", `${PAGE}?request=${encodeURIComponent(data.request)}`);
        setRequestId(data.request);
      },
      () => live && setFault({ text: NETWORK }),
    );
    return () => {
      live = false;
    };
  }, [cfg, requestId, fault, params]);

  // Signed in: what to show.
  useEffect(() => {
    if (!cfg || !requestId || !session || fault) return;
    let live = true;
    setView(null);
    post("/request/view", { request: requestId }, session).then(
      ({ status, data }) => {
        if (!live) return;
        if (status === 200) {
          const v = data as unknown as View;
          // The set-up form calls adminApi, which adds X-Client / X-Member from what this browser last had open (a
          // stale choice from an earlier sign-in can linger in this tab). A sign-in with no calendar has neither to
          // open, so clear both: the form then speaks only for the sign-in's own calendar.
          if (v.can_setup) setClientId(null);
          setScope(v.scope);
          return setView(v);
        }
        if (status === 401) {
          // The sign-in has ended: sign in again. The request is still good.
          clearToken();
          setView(null);
          return setSession(null);
        }
        if (status === 404 && data.error === "expired") return setFault({ text: EXPIRED });
        if (status === 404) return setFault({ text: "This sign-in can't connect an AI app.", signOut: true });
        setFault({ text: "We couldn't load this request. Reload the page to try again." });
      },
      () => live && setFault({ text: NETWORK }),
    );
    return () => {
      live = false;
    };
  }, [cfg, requestId, session, fault, reload]);

  const settingUp = !!view && !view.can_allow && !!view.can_setup;

  // While the set-up form shows: a sign-in that ends there (adminApi has cleared the token) drops to the sign-in
  // screen instead of leaving a dead form; and the calendar may be made in another tab (the emailed link opens the
  // app there), so look again when this tab regains focus. Only a changed answer replaces the form, so a person
  // halfway through typing keeps what they typed.
  useEffect(() => {
    if (!settingUp || !requestId || !session) return;
    let live = true;
    setUnauthorizedHandler(() => {
      if (!live) return;
      setView(null);
      setSession(null);
    });
    const onFocus = () => {
      post("/request/view", { request: requestId }, session).then(
        ({ status, data }) => {
          if (!live) return;
          if (status === 200 && !(data as unknown as View).can_setup) setReload((n) => n + 1);
          else if (status === 401) {
            // Only this page's own sign-in: a newer one made in another tab is not ours to end.
            if (getToken() === session) clearToken();
            setView(null);
            setSession(getToken());
          }
        },
        () => {}, // the form still works; Allow checks everything again
      );
    };
    // The form acts as whoever is signed in in this browser now (adminApi reads the stored sign-in on every call), the
    // page as the sign-in it loaded with. Another tab signing in as someone else must not leave the page saying one
    // account while the form sets up the other's calendar: follow the stored sign-in and show the page again for it.
    const onStorage = () => {
      const t = getToken();
      if (t === session) return;
      setView(null);
      setSession(t);
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("storage", onStorage);
    return () => {
      live = false;
      setUnauthorizedHandler(() => {});
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("storage", onStorage);
    };
  }, [settingUp, requestId, session]);

  // The emailed link is opened in another tab of this browser: move on when its sign-in appears in storage.
  useEffect(() => {
    if (session) return;
    const onStorage = () => {
      const t = getToken();
      if (t) {
        setLoginError("");
        setSession(t);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [session]);

  function signOut() {
    clearToken();
    setSession(null);
    setView(null);
    setFault(null);
    setLoginError("");
    setSigningUp(false);
    // The security check's token may have been spent on the last sign-in: a fresh one for the next.
    human.reset();
  }

  async function answer(allow: boolean) {
    if (busy || !requestId || !session) return;
    setBusy(true);
    try {
      const { status, data } = await post("/consent", { request: requestId, allow, ...(allow && { scope }) }, session);
      if (status === 200 && webUrl(data.redirect)) return window.location.assign(data.redirect); // stays busy while the browser leaves
      if (status === 401) {
        clearToken();
        setView(null);
        setSession(null);
      } else if (status === 404) setFault({ text: EXPIRED });
      else if (status === 403 && typeof data.error === "string" && Object.hasOwn(REASONS, data.error)) setFault({ text: REASONS[data.error as Reason] });
      else if (status === 409) setFault({ text: "You have 20 connected apps. Disconnect one in Settings, then go back to the AI app and connect again." });
      else setFault({ text: "This app can't be connected with that choice. Go back to the app and connect again." });
    } catch {
      setFault({ text: NETWORK });
    }
    setBusy(false);
  }

  if (fault) {
    return (
      <Card>
        <h1 className="title">{TITLE}</h1>
        <div className="stack">
          <p className="lede" role="alert">{fault.text}</p>
          {fault.back && fault.returnTo && (
            <button type="button" className="btn btn-secondary" onClick={() => webUrl(fault.back) && window.location.assign(fault.back)}>
              Go back to <span className="oauth-host">{fault.returnTo}</span>
            </button>
          )}
          {fault.signOut && (
            <button type="button" className="btn btn-secondary" onClick={signOut}>
              Sign out
            </button>
          )}
        </div>
      </Card>
    );
  }
  if (!cfg || !requestId) return <Loading />;

  if (!session) {
    const code = loginError;
    // With open sign-up, no_account only happens when the day's new-account cap is reached (as on /login).
    const error = cfg !== "off" && code === "no_account" && cfg.open
      ? "We couldn't create your account right now. Please try again tomorrow."
      : Object.hasOwn(LOGIN_ERRORS, code) ? LOGIN_ERRORS[code] : "";
    const signedIn = () => {
      setLoginError("");
      setSession(getToken());
    };
    const canSignUp = cfg !== "off" && cfg.open && cfg.passwords && cfg.email;
    return (
      <Card>
        <h1 className="title">{TITLE}</h1>
        <p className="lede">{signingUp && canSignUp ? "Create your free account. Then you choose what the app can do." : "Sign in first. Then you choose what the app can do."}</p>
        {error && <p className="field-error" role="alert">{error}</p>}
        {cfg === "off" || ownerForm ? (
          <OwnerPasswordForm onDone={signedIn} />
        ) : signingUp && canSignUp ? (
          <>
            {/* The confirm email's button comes back to this request; this tab also moves on when the sign-in appears. */}
            <SignupForm human={human} oauth={requestId} />
            {human.widget}
            <p className="muted center">
              Already have an account?{" "}
              <button type="button" className="link" onClick={() => setSigningUp(false)}>
                Sign in
              </button>
            </p>
          </>
        ) : (
          <>
            {cfg.passwords && (
              <>
                <PasswordForm loginPath="/login" human={human} onDone={signedIn} />
                <p className="muted center">or</p>
              </>
            )}
            <SignInOptions cfg={cfg} human={human} oauth={requestId} />
            {/* One security check for both forms. */}
            {human.widget}
            {canSignUp ? (
              <>
                <p className="muted center">New here?</p>
                <button type="button" className="btn btn-secondary" onClick={() => setSigningUp(true)}>
                  Create a free account
                </button>
              </>
            ) : (
              cfg.open && cfg.google && <p className="muted center">New here? Continue with Google: that creates your free account.</p>
            )}
            {cfg.owner_password && (
              <p className="muted center">
                Owner?{" "}
                <button type="button" className="link" onClick={() => setOwnerForm(true)}>
                  Sign in with your password
                </button>
              </p>
            )}
          </>
        )}
      </Card>
    );
  }
  if (!view) return <Loading />;

  // The site leads, in full: an app's name is whatever it chose to call itself. Allow is never focused for the person
  // and the buttons aren't in a form, so nothing (Enter included) allows without a deliberate click.
  const choices: Scope[] = view.scope === "bookings" ? ["bookings"] : ["calendar", "bookings"];
  return (
    <Card>
      <div className="stack">
        <h1 className="title">{TITLE}</h1>
        {view.site === "local" ? (
          <p className="lede">This is an app running on this computer. Only continue if you just started connecting from an app on this device.</p>
        ) : (
          <p className="lede">
            This app will send you back to <strong className="oauth-site">{view.site}</strong>
          </p>
        )}
        {view.name && <p className="muted small">It calls itself “{view.name}”</p>}
        <div className="small">
          {view.email && (
            <p>
              Signed in as <strong className="oauth-host">{view.email}</strong>
            </p>
          )}
          {view.business && (
            <p>
              Calendar: <strong className="oauth-host">{view.business}</strong>
            </p>
          )}
          <p className="muted">
            Not you?{" "}
            <button type="button" className="link small" onClick={signOut} disabled={busy}>
              Sign out
            </button>
          </p>
        </div>
        {view.can_allow ? (
          <>
            <fieldset className="fieldset">
              <legend className="label">What the app can do</legend>
              {choices.map((s) => (
                <label key={s} className="check-row nt-option">
                  <input type="radio" name="oauth-scope" checked={scope === s} onChange={() => setScope(s)} disabled={busy} />
                  <span>
                    <strong>{ACCESS[s][0]}:</strong> <span className="muted small">{ACCESS[s][1]}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <p className="muted small">It can never: delete customers or services, change billing or passwords, or make keys.</p>
            <div className="two">
              <button type="button" className="btn btn-secondary" onClick={() => void answer(false)} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void answer(true)} disabled={busy}>
                Allow
              </button>
            </div>
          </>
        ) : settingUp ? (
          <>
            {/* Its submit only makes the calendar, then the view loads again: Allow is a separate click after. */}
            <p className="lede">One quick step first: set up your calendar.</p>
            <Setup bare onCreated={() => setReload((n) => n + 1)} />
            <button type="button" className="btn btn-secondary" onClick={() => void answer(false)} disabled={busy}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <p className="field-error" role="alert">{view.reason ? REASONS[view.reason] : REASONS.not_available}</p>
            <button type="button" className="btn btn-secondary" onClick={() => void answer(false)} disabled={busy}>
              Cancel
            </button>
          </>
        )}
      </div>
    </Card>
  );
}

/** A self-hosted install: the owner's password, stored per tab as the owner's sign-in on /admin does. */
function OwnerPasswordForm({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError("");
    try {
      const { token } = await adminApi.login(password);
      setToken(token, "password");
      onDone();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401 ? "That password isn't right."
        : err instanceof ApiError && err.status === 404 ? NOT_HERE
        : "We couldn't sign you in. Check your connection and try again.",
      );
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <div className="field">
        <label className="label" htmlFor="owner-password">Password</label>
        <input
          id="owner-password"
          className="input"
          type="password"
          autoComplete="current-password"
          value={password}
          aria-invalid={!!error}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>
      <button className="btn btn-primary" type="submit" disabled={!password || busy}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
