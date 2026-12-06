import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../api";
import { shortDate } from "../time";
import type { PageProps } from "./AdminApp";
import { adminApi, adminErrorText, type Team as TeamData, type TeamMember } from "./api";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";

const toCome = (x: { upcoming: number; next_booking: string | null }, zone: string) =>
  x.upcoming === 0 ? "No bookings to come" : `${x.upcoming} to come${x.next_booking ? `, next ${shortDate(x.next_booking, zone)}` : ""}`;
// Close enough to catch a typo before the server does.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The team: who takes round-robin bookings. Each member has a calendar of their own, opened from here. */
export function Team({ calendar, notify, navigate, onOpenMember }: PageProps & { onOpenMember: (id: string) => void }) {
  const [team, setTeam] = useState<TeamData | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<TeamMember | null>(null);
  const [busy, setBusy] = useState(false);
  const [ownerName, setOwnerName] = useState("");

  useEffect(() => {
    adminApi.team().then(
      (t) => {
        setTeam(t);
        setOwnerName(t.owner_name);
      },
      (e) => setError(adminErrorText(e)),
    );
  }, []);

  async function run(action: () => Promise<unknown>, done?: string) {
    setBusy(true);
    try {
      await action();
      setTeam(await adminApi.team());
      if (done) notify({ text: done });
    } catch (e) {
      notify({ text: adminErrorText(e), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (error) return <p className="alert" role="alert">{error}</p>;
  if (!team) return <span className="skeleton block" aria-label="Loading" />;
  const full = team.members.length >= team.max_members;

  return (
    <>
      <header className="page-head admin-band">
        <div>
          <h1 className="admin-title">Team</h1>
          <p className="muted">
            Each person has their own hours, time off and Google Calendar. A round-robin service is booked with whoever is free, and the
            person who has waited longest gets it.
          </p>
        </div>
        {team.can_add && !full && (
          <button type="button" className="btn btn-primary btn-auto" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            Add person
          </button>
        )}
      </header>
      {!team.can_add && <p className="banner" role="status">Adding team members needs a paid plan.</p>}
      {team.can_add && full && (
        <p className="banner" role="status">
          Your team is full: {team.max_members} people.
          {team.more_on_white_label && (
            <>
              {" "}
              <a href="/admin/plan" onClick={(e) => (e.preventDefault(), navigate("/admin/plan"))}>
                White-label
              </a>{" "}
              allows more.
            </>
          )}
        </p>
      )}

      <ul className="client-list">
        <li className="client-row">
          <div className="client-main">
            <span>
              <strong>{team.owner_name || "You"}</strong> <span className="badge">This calendar</span>
            </span>
            <label className="check-row">
              <input
                type="checkbox"
                checked={team.owner_in_rotation}
                disabled={busy}
                onChange={(e) => run(() => adminApi.updateTeam({ owner_in_rotation: e.target.checked }))}
              />
              Takes round-robin bookings too
            </label>
            <span className="muted small">
              {toCome(team.owner, calendar.time_zone)} ·{" "}
              <a href="/admin/schedule" onClick={(e) => (e.preventDefault(), navigate("/admin/schedule"))}>
                See your schedule
              </a>
            </span>
          </div>
          <form
            className="client-actions"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => adminApi.updateTeam({ owner_name: ownerName.trim() }), "Name saved");
            }}
          >
            <input
              className="input"
              aria-label="Your name, as customers see it"
              placeholder="Your name"
              maxLength={60}
              value={ownerName}
              onChange={(e) => setOwnerName(e.target.value)}
            />
            <button type="submit" className="btn btn-secondary btn-auto" disabled={busy || ownerName.trim() === team.owner_name}>
              Save name
            </button>
          </form>
        </li>
        {team.members.map((m) => (
          <li key={m.id} className="client-row">
            <div className="client-main">
              <span>
                <strong>{m.name}</strong> {m.paused && <span className="badge">Paused</span>}
              </span>
              <span className="small">{m.email || "No email: they aren't told about bookings"}</span>
              <span className="muted small">
                {toCome(m, calendar.time_zone)}
                {" · "}
                {m.google === "active" ? "Google Calendar connected" : m.google === "broken" ? "Google Calendar needs reconnecting" : "Google Calendar not connected"}
              </span>
            </div>
            <div className="client-actions">
              <button type="button" className="btn btn-secondary btn-auto" onClick={() => onOpenMember(m.id)}>
                Open calendar
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-auto"
                disabled={busy}
                onClick={() => run(() => adminApi.updateMember(m.id, { paused: !m.paused }), m.paused ? `${m.name} takes bookings again` : `${m.name} is paused`)}
              >
                {m.paused ? "Resume" : "Pause"}
              </button>
              <button type="button" className="link small" onClick={() => setRemoving(m)}>
                Remove
              </button>
            </div>
          </li>
        ))}
      </ul>
      {team.members.length === 0 ? (
        <div className="admin-empty">
          <p className="sub">No one else yet</p>
          <p className="muted small">Add a person, then turn on "Round robin" for a service.</p>
        </div>
      ) : (
        <p className="muted small">
          To share bookings out, open a service in{" "}
          <a href="/admin/services" onClick={(e) => (e.preventDefault(), navigate("/admin/services"))}>
            Services
          </a>{" "}
          and tick "Round robin".
        </p>
      )}

      {adding && (
        <AddMember
          onClose={() => setAdding(false)}
          onAdded={(m) => {
            setAdding(false);
            void run(async () => {}, `Added ${m.name}. Open their calendar to set their hours.`);
          }}
        />
      )}
      {removing && (
        <Dialog kind="modal" title={`Remove ${removing.name} from the team?`} onClose={() => setRemoving(null)}>
          <p className="lede">They stop getting bookings and their calendar closes. Past bookings are kept.</p>
          <div className="two">
            <button type="button" className="btn btn-secondary" onClick={() => setRemoving(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => {
                const m = removing;
                setRemoving(null);
                void run(() => adminApi.removeMember(m.id), `${m.name} removed`);
              }}
            >
              Remove
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function AddMember({ onClose, onAdded }: { onClose: () => void; onAdded: (m: TeamMember) => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !name.trim()) return;
    // An address never has spaces in it: one pasted or typed in by mistake is dropped rather than refused.
    const address = email.replace(/\s+/g, "");
    if (address && !EMAIL_RE.test(address)) return setError("That email address doesn't look right. Check it and try again.");
    setBusy(true);
    setError("");
    try {
      onAdded(await adminApi.addMember({ name: name.trim(), email: address }));
    } catch (err) {
      setError(err instanceof ApiError && err.error === "invalid_input" ? "That email address doesn't look right. Check it and try again." : adminErrorText(err));
      setBusy(false);
    }
  }

  return (
    <Dialog kind="modal" title="Add a person" onClose={onClose}>
      <form className="form" onSubmit={submit} autoComplete="off" noValidate>
        <p className="lede">They start with the same hours as this calendar. You can change them afterwards.</p>
        <div className="field">
          <label className="label" htmlFor="member-name">
            Name
          </label>
          <input id="member-name" className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          <p className="hint">Customers see this: "With Sam".</p>
        </div>
        <div className="field">
          <label className="label" htmlFor="member-email">
            Email <span className="opt">(optional)</span>
          </label>
          <input id="member-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <p className="hint">Their booking emails go here.</p>
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="two">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy ? "Adding…" : "Add"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
