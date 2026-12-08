import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../api";
import type { PageProps } from "./AdminApp";
import { adminApi, adminErrorText, type McpKey, type OAuthGrant, type Rules } from "./api";
import { CopyLink, Dialog } from "./Dialog";
import { SaveBar } from "./SaveBar";
import { Setting, Switch } from "./Switch";

type Form = Pick<Rules, "mcp_public" | "mcp_public_hourly" | "mcp_lookup_names">;
const pick = (r: Rules): Form => ({ mcp_public: r.mcp_public, mcp_public_hourly: r.mcp_public_hourly, mcp_lookup_names: r.mcp_lookup_names });
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "never");
const MAX_HOURLY = 100_000;
const KIND: Record<McpKey["scope"], string> = { booking: "Booking only", full: "Full access" };
const ACCESS: Record<OAuthGrant["scope"], string> = { bookings: "Bookings only", calendar: "Full access" };
const siteName = (g: OAuthGrant) => (g.site === "local" ? "An app on this computer" : g.site);

/**
 * MCP: the address customers' AI assistants book through, AI apps connected with Allow, and keys for the business's own agent.
 * `keysOnly`: a team member's own sign-in. No customers' card: the address and the name switch are the team's.
 * `connect`: an account's own sign-in, a member of its own team, or a self-hosted install, with its own calendar open: the
 * Allow way and Connected apps (only this sign-in's own). Never a White-label client's sign-in or a member of a client's
 * team (their pages must not show the product's name).
 */
export function Ai({ calendar, notify, setDirty, onCalendar, keysOnly, connect }: PageProps & { keysOnly?: boolean; connect?: boolean }) {
  const saved = pick(calendar.rules);
  const [form, setForm] = useState<Form>(saved);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [keys, setKeys] = useState<McpKey[] | null>(null);
  // A host app's own sessions have no keys (404): the keys card is then left out.
  const [noKeys, setNoKeys] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<McpKey["scope"]>("booking");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<McpKey | null>(null);
  // Connected apps belong to the sign-in, not the calendar open here. A 404 (not this kind of sign-in) hides the card.
  const [grants, setGrants] = useState<OAuthGrant[] | null>(null);
  const [noGrants, setNoGrants] = useState(false);
  const [disconnecting, setDisconnecting] = useState<OAuthGrant | null>(null);

  const changed = (Object.keys(form) as (keyof Form)[]).filter((k) => form[k] !== saved[k]);
  const dirty = changed.length > 0;
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);

  const loadKeys = () =>
    adminApi.mcpKeys().then(
      (r) => setKeys(r.keys),
      (e) => (e instanceof ApiError && e.status === 404 ? setNoKeys(true) : notify({ text: adminErrorText(e), error: true })),
    );
  useEffect(() => {
    void loadKeys();
  }, []);

  const loadGrants = () =>
    adminApi.oauthGrants().then(
      (r) => setGrants(r.grants),
      (e) => (e instanceof ApiError && e.status === 404 ? setNoGrants(true) : notify({ text: adminErrorText(e), error: true })),
    );
  useEffect(() => {
    if (connect) void loadGrants();
  }, [connect]);

  const origin = window.location.origin;
  const publicUrl = `${origin}/mcp/book/${calendar.slug}`;
  const keyUrl = `${origin}/mcp`;
  // Not chosen (null): the address follows the plan, and stays "not chosen" until the owner flips the switch.
  const publicDefault = calendar.access?.mcp_public_default ?? true;
  const publicOn = form.mcp_public ?? publicDefault;
  const hourlyOk = Number.isInteger(form.mcp_public_hourly) && form.mcp_public_hourly >= 1 && form.mcp_public_hourly <= MAX_HOURLY;
  // Only matters while the address is open (the box is hidden otherwise, so it couldn't be fixed).
  const blocked = publicOn && !hourlyOk ? `Bookings an hour must be a whole number from 1 to ${MAX_HOURLY.toLocaleString()}.` : "";

  async function save() {
    if (saving || blocked) return;
    setSaving(true);
    setSaveError("");
    try {
      // Only what changed, so a setting saved from elsewhere in the meantime isn't overwritten.
      const patch = Object.fromEntries(changed.filter((k) => k !== "mcp_public_hourly" || hourlyOk).map((k) => [k, form[k]])) as Partial<Form>;
      const next = await adminApi.updateCalendar({ rules: patch });
      onCalendar(next);
      setForm(pick(next.rules)); // the server may have lowered the hourly number to its ceiling
      notify({ text: "Saved" });
    } catch (e) {
      setSaveError(adminErrorText(e));
    }
    setSaving(false);
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const r = await adminApi.createMcpKey(name.trim(), scope);
      setMade(r.key);
      setName("");
      setScope("booking");
      await loadKeys();
    } catch (err) {
      notify({ text: adminErrorText(err), error: true });
    }
    setBusy(false);
  }

  async function disconnect(g: OAuthGrant) {
    setDisconnecting(null);
    try {
      await adminApi.disconnectGrant(g.id);
      notify({ text: "Disconnected" });
    } catch (err) {
      // Already gone (404): the list below shows that.
      if (!(err instanceof ApiError && err.status === 404)) notify({ text: adminErrorText(err), error: true });
    }
    await loadGrants();
  }

  async function revoke(k: McpKey) {
    setRevoking(null);
    try {
      await adminApi.revokeMcpKey(k.id);
      notify({ text: `"${k.name}" revoked` });
      await loadKeys();
    } catch (err) {
      notify({ text: adminErrorText(err), error: true });
    }
  }

  return (
    <>
      <header className="admin-band">
        <h1 className="admin-title">Settings</h1>
        <p className="muted">Let AI assistants and agents book appointments on this calendar.</p>
      </header>

      {!keysOnly && (
        <section className="card" aria-labelledby="ai-public">
          <h2 className="card-title" id="ai-public">
            Customers' AI assistants
          </h2>
          <p className="muted">
            An AI assistant such as ChatGPT or Claude can use this address to see your services and open times, and to book, move or cancel an
            appointment for its user. It needs no sign-in, and your booking page's rules apply.
          </p>
          <Setting title="Open to AI assistants" help="Turn off to close this address.">
            <Switch
              checked={publicOn}
              label="Open to AI assistants"
              onChange={(on) => setForm((f) => ({ ...f, mcp_public: saved.mcp_public === null && on === publicDefault ? null : on }))}
            />
          </Setting>
          {form.mcp_public === null && !publicDefault && (
            <p className="muted small">
              Off to start with on the Free plan, so junk bookings can't use up your 10 emailed bookings a month. You can turn it on.
            </p>
          )}
          {publicOn && (
            <>
              <CopyLink url={publicUrl} label="The MCP address for customers' AI assistants" button="Copy address" />
              <p className="muted small">
                To use this in the Claude or ChatGPT app, add this address as a custom connector. It needs no sign-in.
              </p>
              <Setting
                title="Most bookings an hour"
                help="How many bookings, moves and cancellations AI assistants can make in an hour. Raise it if you get more than that."
              >
                <input
                  className="input num-input"
                  type="number"
                  min={1}
                  max={MAX_HOURLY}
                  inputMode="numeric"
                  aria-label="Most bookings an hour"
                  aria-invalid={!hourlyOk}
                  value={form.mcp_public_hourly || ""}
                  onChange={(e) => setForm((f) => ({ ...f, mcp_public_hourly: Number(e.target.value) }))}
                />
              </Setting>
              <details>
                <summary>Why there's a limit</summary>
                <div className="stack small">
                  <p>
                    It's a safety net. This address needs no sign-in, and an AI assistant can't pass an "are you human?" check, so there
                    isn't one here. Without a limit, someone could run a program that books every open time with made-up names.
                  </p>
                  <p>
                    When the limit is reached, this address takes no more bookings until the next hour. Your booking page keeps working.
                    One internet connection can use a third of the limit at most.
                  </p>
                </div>
              </details>
            </>
          )}
        </section>
      )}

      {connect && !noGrants && (
        <section className="card" aria-labelledby="ai-apps">
          <h2 className="card-title" id="ai-apps">
            Connected apps
          </h2>
          <p className="muted">
            Connect Claude, ChatGPT or another AI app to your calendar: paste this address into the app, sign in, and click Allow. No
            key to copy.
          </p>
          <CopyLink url={keyUrl} label="The MCP address for AI apps" button="Copy address" />
          <details>
            <summary>How to connect</summary>
            <div className="stack small">
              <p>
                <strong>Claude:</strong> Settings → Connectors → Add custom connector, paste the address, sign in, Allow.
              </p>
              <p>
                <strong>ChatGPT:</strong> turn on developer mode and add a connector, paste the address, sign in, Allow.
              </p>
              <p>For a voice agent or a script, which can't click Allow, use a key below.</p>
            </div>
          </details>
          {grants !== null &&
            (grants.length === 0 ? (
              <p className="muted">No apps are connected.</p>
            ) : (
              <ul className="rows">
                {grants.map((g) => (
                  <li key={g.id} className="row">
                    <span className="row-main share-how">
                      <strong className="oauth-host">{siteName(g)}</strong>
                      {g.name && <span className="muted small oauth-host">Calls itself “{g.name}”</span>}
                      <span className="muted small">
                        {ACCESS[g.scope]} · connected {when(g.created_at)} · {g.last_used_at ? `last used ${when(g.last_used_at)}` : "not used yet"}
                      </span>
                    </span>
                    <button type="button" className="link small" onClick={() => setDisconnecting(g)}>
                      Disconnect
                    </button>
                  </li>
                ))}
              </ul>
            ))}
        </section>
      )}

      {!noKeys && (
        <section className="card" aria-labelledby="ai-keys">
          <h2 className="card-title" id="ai-keys">
            Your own AI agent
          </h2>
          <p className="muted">
            An AI agent that works for you connects with a key. A booking-only key can find open times, book, move and cancel
            appointments, and look up a caller's booking by their phone number or email. It can't change your services, hours or
            settings. A full-access key, for your own assistant, can also see and change your schedule, hours, services, customers and calendar settings
            {keysOnly ? "." : ", your team, and every team member's and client's calendar you can open."}
          </p>
          <CopyLink url={keyUrl} label="The MCP address for your agent" button="Copy address" />
          <p className="muted small">
            In your agent's tools or MCP settings, add a server with this address and the header <code>Authorization: Bearer YOUR-KEY</code>.
          </p>
          <details>
            <summary>How to connect</summary>
            <div className="stack small">
              <p>
                <strong>Claude Code:</strong>{" "}
                <code>
                  claude mcp add --transport http bookings {keyUrl} --header "Authorization: Bearer YOUR-KEY"
                </code>
              </p>
            </div>
          </details>

          {keys !== null &&
            (keys.length === 0 ? (
              <p className="muted">No keys yet.</p>
            ) : (
              <ul className="rows">
                {keys.map((k) => (
                  <li key={k.id} className="row">
                    <span className="row-main share-how">
                      <strong>{k.name}</strong>
                      <span className="muted small">
                        {KIND[k.scope]} · made {when(k.created_at)} · last used {when(k.last_used_at)}
                      </span>
                    </span>
                    <button type="button" className="link small" onClick={() => setRevoking(k)}>
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            ))}

          <form className="field" onSubmit={create}>
            <label className="label" htmlFor="ai-key-name">
              Name for a new key
            </label>
            <input id="ai-key-name" className="input" maxLength={60} placeholder="Front desk phone agent" value={name} onChange={(e) => setName(e.target.value)} />
            <fieldset className="fieldset">
              <legend className="label">What the key can do</legend>
              <label className="check-row nt-option">
                <input type="radio" name="ai-key-kind" checked={scope === "booking"} onChange={() => setScope("booking")} />
                <span>
                  <strong>{KIND.booking}</strong>
                  <span className="muted small">
                    {" "}
                    Finds open times, books, moves and cancels appointments, and looks up a caller's booking. For a phone or chat agent
                    that talks to customers.
                  </span>
                </span>
              </label>
              <label className="check-row nt-option">
                <input type="radio" name="ai-key-kind" checked={scope === "full"} onChange={() => setScope("full")} />
                <span>
                  <strong>{KIND.full}</strong>
                  <span className="muted small">
                    {" "}
                    {keysOnly
                      ? "Everything above, plus your whole schedule, hours, services, customers and calendar settings. For your own assistant. Never give this to an agent that talks to the public."
                      : "Everything above, plus your whole schedule, hours, services, customers, team and calendar settings. It also reaches every team member's and client's calendar you can open. For your own assistant. Never give this to an agent that talks to the public."}
                  </span>
                </span>
              </label>
            </fieldset>
            <button type="submit" className="btn btn-secondary btn-auto" disabled={busy || !name.trim()}>
              {busy ? "Making…" : "Make a key"}
            </button>
          </form>
          <p className="muted small">"Sign out of all devices" doesn't turn keys off. To stop a key, revoke it here.</p>

          {!keysOnly && (
            <Setting
              title="Let your agent say the customer's name"
              help={'A caller gives their phone number or email to find their appointment. On: your agent can say "I see a drain cleaning for Sarah Miller, Tuesday at 2." Off: it says "I see a drain cleaning, Tuesday at 2."'}
            >
              <Switch
                checked={form.mcp_lookup_names}
                label="Let your agent say the customer's name"
                onChange={(on) => setForm((f) => ({ ...f, mcp_lookup_names: on }))}
              />
            </Setting>
          )}
        </section>
      )}

      {made && (
        <Dialog kind="modal" title="Your new key" onClose={() => setMade(null)}>
          <p className="lede">Copy it now. It is shown only this once: we keep a fingerprint of it, not the key itself.</p>
          <CopyLink url={made} label="Your new key" button="Copy key" />
          <button type="button" className="btn btn-primary" onClick={() => setMade(null)}>
            Done
          </button>
        </Dialog>
      )}
      {revoking && (
        <Dialog kind="modal" title={`Revoke "${revoking.name}"?`} onClose={() => setRevoking(null)}>
          <p className="lede">Any agent using this key stops working at once. This can't be undone.</p>
          <div className="two">
            <button type="button" className="btn btn-secondary" onClick={() => setRevoking(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void revoke(revoking)}>
              Revoke
            </button>
          </div>
        </Dialog>
      )}

      {disconnecting && (
        <Dialog kind="modal" title="Disconnect this app?" onClose={() => setDisconnecting(null)}>
          <p className="lede">
            <span className="oauth-host">{siteName(disconnecting)}</span> loses access to your calendar at once. To use it again, connect it
            again from the app.
          </p>
          <div className="two">
            <button type="button" className="btn btn-secondary" onClick={() => setDisconnecting(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void disconnect(disconnecting)}>
              Disconnect
            </button>
          </div>
        </Dialog>
      )}

      {!keysOnly && (
        <SaveBar
          dirty={dirty}
          saving={saving}
          error={saveError}
          blocked={blocked}
          onSave={save}
          onDiscard={() => {
            setForm(saved);
            setSaveError("");
          }}
        />
      )}
    </>
  );
}
