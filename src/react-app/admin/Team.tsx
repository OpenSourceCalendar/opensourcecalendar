import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../api";
import { shortDate } from "../time";
import type { PageProps } from "./AdminApp";
import { adminApi, adminErrorText, SELF_HOST_ACCOUNTS_DOC, type Share, type Team as TeamData, type TeamMember } from "./api";

import { Dialog } from "./Dialog";
import { Icon } from "./Icon";

const SHARES: { value: Share; name: string; note: string }[] = [
  { value: 0.5, name: "Half", note: "About one booking for every two the others get" },
  { value: 1, name: "Normal", note: "The same as everyone else" },
  { value: 2, name: "Double", note: "About two bookings for every one the others get" },
];

/** How many round-robin bookings a person gets next to the others: a button that opens the three choices. */
function ShareSelect({ who, value, disabled, onChange }: { who: string; value: Share; disabled: boolean; onChange: (share: Share) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="small">
        Share of round-robin bookings: <strong>{SHARES.find((o) => o.value === value)?.name}</strong>{" "}
        <button type="button" className="link" disabled={disabled} onClick={() => setOpen(true)}>
          Change
        </button>
      </span>
      {open && (
        <Dialog kind="modal" title={`Share of round-robin bookings for ${who}`} onClose={() => setOpen(false)}>
          <div className="services" role="group" aria-label="Share of bookings">
            {SHARES.map((o) => (
              <button
                key={o.value}
                type="button"
                className="service"
                aria-pressed={o.value === value}
                onClick={() => {
                  setOpen(false);
                  if (o.value !== value) onChange(o.value);
                }}
              >
                <span className="service-main">
                  <span className="service-name">{o.name}</span>
                  <span className="service-desc">{o.note}</span>
                </span>
                <span className="radio-dot" aria-hidden="true" />
              </button>
            ))}
          </div>
        </Dialog>
      )}
    </>
  );
}

const toCome = (x: { upcoming: number; next_booking: string | null }, zone: string) =>
  x.upcoming === 0 ? "No bookings to come" : `${x.upcoming} to come${x.next_booking ? `, next ${shortDate(x.next_booking, zone)}` : ""}`;
// Close enough to catch a typo before the server does.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** One line for a person's email and how they sign in; a second line only if their booking emails go somewhere else. */
function emailLines(m: TeamMember, canInvite: boolean): string[] {
  const s = m.signin;
  if (!canInvite) return [m.email || "No email of their own: booking emails go to this calendar's address"];
  if (s.status === "not_invited") return [`${m.email || "No email yet"} · can't sign in yet (click "Send sign-in")`];
  const elsewhere = m.email && m.email !== s.email ? [`Booking emails go to: ${m.email}`] : [];
  if (s.status === "invited") return [`${s.email} · sign-in sent, not used yet`, ...elsewhere];
  const when = s.last_login_at ? ` (last ${new Date(s.last_login_at).toLocaleDateString()})` : "";
  // Neither set: they have only ever used an emailed one-time link.
  const how = s.google && s.password ? "a password or Google" : s.google ? "Google" : s.password ? "a password" : "an emailed link";
  return [`${s.email} · signs in with ${how}${when}`, ...elsewhere];
}

/** The team: who takes round-robin bookings. Each member has a calendar of their own, opened from here. */
export function Team({ calendar, notify, navigate, onOpenMember, canUpgrade, clientCalendar, selfHosted }: PageProps & {
  onOpenMember: (id: string) => void;
  /** Not a client's own sign-in: the Plan page is theirs to open. */
  canUpgrade: boolean;
  /** A White-label client's calendar: only White-label keeps its team on. */
  clientCalendar: boolean;
  /** Billing off and an account's own sign-in (a self-hosted copy's owner): may be told how to turn sign-ins on. */
  selfHosted: boolean;
}) {
  const [team, setTeam] = useState<TeamData | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<TeamMember | null>(null);
  const [inviting, setInviting] = useState<TeamMember | null>(null);
  const [busy, setBusy] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const [teamWord, setTeamWord] = useState("");
  // The word is shown as saved (locked in) until "Change" is pressed.
  const [editingWord, setEditingWord] = useState(false);

  useEffect(() => {
    adminApi.team().then(
      (t) => {
        setTeam(t);
        setOwnerName(t.owner_name);
        setTeamWord(t.team_word);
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
      return true;
    } catch (e) {
      notify({ text: adminErrorText(e), error: true });
      return false;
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
            person with the fewest recent bookings for their share gets it.
          </p>
        </div>
        {team.can_add && !full && (
          <button type="button" className="btn btn-primary btn-auto" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            Add person
          </button>
        )}
      </header>
      {selfHosted && !team.can_invite && (
        <p className="muted small">
          To give people their own sign-in, turn on accounts: see{" "}
          <a href={SELF_HOST_ACCOUNTS_DOC} target="_blank" rel="noreferrer">docs/self-host-accounts.md</a>
        </p>
      )}
      {!team.team_on && (
        <p className="banner" role="status">
          {!canUpgrade ? (
            "This team is switched off. Everyone's calendar and bookings are saved. Please contact your provider."
          ) : (
            <>
              {clientCalendar
                ? "This client's team is switched off. Everyone's calendar and bookings are saved. "
                : team.members.length > 0
                  ? "Your team is switched off. Everyone's calendar and bookings are saved, and new bookings come to you only. "
                  : "Team members are part of the Teams plan. "}
              <a href="/admin/plan" onClick={(e) => (e.preventDefault(), navigate("/admin/plan"))}>
                {clientCalendar ? "White-label switches it on again" : team.members.length > 0 ? "Go back to the Teams plan to switch it on again" : "See the plans"}
              </a>
            </>
          )}
        </p>
      )}
      {team.members.length > 0 && (
        <div className="team-word">
          <p className="small">
            <strong>Booking page:</strong> what should customers call someone on your team?{" "}
            <span className="muted">(for example stylist or technician; leave empty for "person")</span>
          </p>
          {editingWord ? (
            <form
              className="team-word-row"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => adminApi.updateTeam({ team_word: teamWord.trim() }), "Saved").then((ok) => ok && setEditingWord(false)); // a failed save keeps what was typed
              }}
            >
              <input className="input team-word-input" aria-label="What customers call someone on your team" placeholder="person" maxLength={30} value={teamWord} autoFocus onChange={(e) => setTeamWord(e.target.value)} />
              <button type="submit" className="btn btn-primary btn-auto" disabled={busy}>
                Save
              </button>
              <button type="button" className="btn btn-secondary btn-auto" onClick={() => (setTeamWord(team.team_word), setEditingWord(false))}>
                Cancel
              </button>
            </form>
          ) : (
            <p className="team-word-row">
              <span className="team-word-saved">{team.team_word || "person"}</span>
              <button type="button" className="link" onClick={() => (setTeamWord(team.team_word), setEditingWord(true))}>
                Change
              </button>
            </p>
          )}
        </div>
      )}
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
            {team.owner_in_rotation && team.members.length > 0 && (
              <ShareSelect who={team.owner_name || "you"} value={team.owner_share} disabled={busy} onChange={(owner_share) => run(() => adminApi.updateTeam({ owner_share }))} />
            )}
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
              {emailLines(m, !!team.can_invite).map((line) => (
                <span key={line} className="small">{line}</span>
              ))}
              <ShareSelect who={m.name} value={m.share} disabled={busy} onChange={(share) => run(() => adminApi.updateMember(m.id, { share }))} />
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
              {team.can_invite && team.team_on && (
                <button type="button" className="btn btn-secondary btn-auto" onClick={() => setInviting(m)}>
                  {m.signin.status === "not_invited" ? "Send sign-in" : "Resend sign-in"}
                </button>
              )}
              {team.can_invite && m.signin.status !== "not_invited" && (
                <button
                  type="button"
                  className="link small"
                  disabled={busy}
                  onClick={() => run(() => adminApi.removeMemberSignIn(m.id), `${m.name} can no longer sign in`)}
                >
                  Remove sign-in
                </button>
              )}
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
      {inviting && (
        <InviteMember
          member={inviting}
          onClose={() => setInviting(null)}
          onSent={(email) => {
            setInviting(null);
            void run(async () => {}, `Sign-in link sent to ${email}`);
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

function InviteMember({ member, onClose, onSent }: { member: TeamMember; onClose: () => void; onSent: (email: string) => void }) {
  // The address they already sign in with, else the one their booking emails go to.
  const [email, setEmail] = useState(member.signin.email ?? member.email ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const address = email.replace(/\s+/g, "");
    if (!EMAIL_RE.test(address)) return setError("That email address doesn't look right. Check it and try again.");
    setBusy(true);
    setError("");
    try {
      await adminApi.inviteMember(member.id, address);
      onSent(address);
    } catch (err) {
      setError(adminErrorText(err));
      setBusy(false);
    }
  }

  return (
    <Dialog kind="modal" title={`Let ${member.name} sign in`} onClose={onClose}>
      <form className="form" onSubmit={submit} autoComplete="off" noValidate>
        <p className="lede">
          We'll email a link to set a password. It works once, for 7 days. After that {member.name} signs in to their own calendar only: their
          bookings, hours, time off and Google Calendar. Their booking emails go to this address too.
        </p>
        <div className="field">
          <label className="label" htmlFor="member-invite-email">
            {member.name}'s email
          </label>
          <input id="member-invite-email" className="input" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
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
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Sending…" : "Send sign-in"}
          </button>
        </div>
      </form>
    </Dialog>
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
