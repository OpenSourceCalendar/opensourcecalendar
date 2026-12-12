import { useState, type FormEvent } from "react";
import { ApiError } from "../api";
import { PasswordInput } from "../components/PasswordInput";
import { adminApi, adminErrorText, type AccountInfo, type AdminCalendar } from "./api";
import { InstallCard } from "./Install";
import { refreshHostedToken } from "./session";
import type { Notify } from "./Toast";

/** The signed-in person's own settings: password and devices. Never about a client the agency is viewing. */
export function Account({
  account, notify, onAccount, calendar, onCalendar,
}: {
  account: AccountInfo; notify: Notify; onAccount: (a: AccountInfo) => void;
  /** A team member's own sign-in: their calendar, so they can change the name customers see. */
  calendar?: AdminCalendar; onCalendar?: (c: AdminCalendar) => void;
}) {
  const memberName = calendar?.team?.member ? calendar.team.member_name : null;
  const [name, setName] = useState(memberName ?? "");
  async function saveName(e: FormEvent) {
    e.preventDefault();
    try {
      onCalendar?.(await adminApi.updateCalendar({ member_name: name.trim() }));
      notify({ text: "Name saved" });
    } catch (err) {
      notify({ text: adminErrorText(err), error: true });
    }
  }
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if ([...next.normalize("NFC")].length < 15) return setError("Use at least 15 characters. A short sentence works well.");
    setBusy(true);
    setError("");
    try {
      const s = await adminApi.setPassword({ password: next, ...(current && { current_password: current }) });
      // Same sign-in, new token: this tab keeps working while other devices are signed out.
      refreshHostedToken(s.token);
      setCurrent("");
      setNext("");
      onAccount({ ...account, has_password: true });
      notify({ text: account.has_password ? "Password changed. Your other devices are signed out." : "Password set." });
    } catch (err) {
      // Without a password there's no current one to enter: the only way is a fresh sign-in.
      if (err instanceof ApiError && err.error === "reauth_required" && !account.has_password) {
        setError("For safety, sign out and sign in again with an emailed link, then set your password within 15 minutes.");
      } else setError(adminErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function everywhere() {
    try {
      refreshHostedToken((await adminApi.signOutEverywhere()).token);
      notify({ text: "Signed out of all other devices." });
    } catch (err) {
      notify({ text: adminErrorText(err), error: true });
    }
  }

  return (
    <>
      <header className="admin-band">
        <h1 className="admin-title">Account</h1>
        {account.email && <p className="muted">Signed in as {account.email}</p>}
      </header>
      {memberName !== null && (
        <section className="card settings" aria-labelledby="acct-name">
          <h2 className="card-title" id="acct-name">Your name</h2>
          <p className="muted small">Customers see this on their booking ("With {name.trim() || "…"}").</p>
          <form className="form" onSubmit={saveName}>
            <div className="field">
              <label className="label" htmlFor="acct-member-name">Name</label>
              <input id="acct-member-name" className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-secondary" disabled={!name.trim() || name.trim() === memberName}>Save name</button>
          </form>
        </section>
      )}
      {account.owner_password ? (
        // The self-hosted owner: the password is a secret of the install, changed where it was set.
        <section className="card settings" aria-labelledby="acct-password">
          <h2 className="card-title" id="acct-password">Password</h2>
          <p className="muted small">Your password is the OWNER_PASSWORD secret of your install.</p>
        </section>
      ) : (
        <section className="card settings" aria-labelledby="acct-password">
          <h2 className="card-title" id="acct-password">
            {account.has_password ? "Change password" : "Set a password"}
          </h2>
          <p className="muted small">
            {account.has_password ? "Changing it signs out your other devices." : "Then you can sign in with your email and password as well."}
          </p>
          <form className="form" onSubmit={save} noValidate>
            <input type="email" autoComplete="username" value={account.email ?? ""} readOnly hidden />
            {account.has_password && (
              <div className="field">
                <label className="label" htmlFor="acct-current">
                  Current password
                </label>
                <PasswordInput id="acct-current" value={current} onChange={setCurrent} autoComplete="current-password" />
                <p className="hint">Not needed if you signed in within the last 15 minutes (for example with an emailed link).</p>
              </div>
            )}
            <div className="field">
              <label className="label" htmlFor="acct-new">
                New password
              </label>
              <PasswordInput id="acct-new" value={next} onChange={setNext} autoComplete="new-password" invalid={!!error} />
              <p className="hint">At least 15 characters. A short sentence you'll remember works well.</p>
            </div>
            {error && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
            <button type="submit" className="btn btn-primary btn-auto" disabled={busy}>
              {busy ? "Saving…" : "Save password"}
            </button>
          </form>
        </section>
      )}
      <InstallCard />
      <section className="card settings" aria-labelledby="acct-devices">
        <h2 className="card-title" id="acct-devices">
          Devices
        </h2>
        <p className="muted small">
          Signs out every other phone and computer. This one stays signed in.
          {/* A client's sign-in never hears of connected apps (A6). */}
          {(account.role === "account" || account.own_team) && " Connected AI apps are disconnected too. Keys keep working until you revoke them in Settings."}
        </p>
        <button type="button" className="btn btn-secondary btn-auto" onClick={everywhere}>
          Sign out of all devices
        </button>
      </section>
    </>
  );
}
