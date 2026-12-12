import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { AdminCalendar, BillingInfo, GoogleStatus } from "./api";
import { Banners } from "./Banners";
import { Icon, type IconName } from "./Icon";
import { GetAppBar, useGetApp } from "./Install";
import { canSignOut } from "./session";

export const NAV: { path: string; label: string; icon: IconName }[] = [
  { path: "/admin", label: "Dashboard", icon: "dashboard" },
  { path: "/admin/schedule", label: "Schedule", icon: "schedule" },
  { path: "/admin/services", label: "Services", icon: "services" },
  { path: "/admin/availability", label: "Availability", icon: "availability" },
  { path: "/admin/customers", label: "Customers", icon: "customers" },
  { path: "/admin/notifications", label: "Notifications", icon: "bell" },
  { path: "/admin/google", label: "Google Calendar", icon: "google" },
  { path: "/admin/branding", label: "Branding", icon: "branding" },
  { path: "/admin/share", label: "Share & Promote", icon: "share" },
  { path: "/admin/settings", label: "Settings", icon: "share" },
];
/** Only shown when billing is on (hosted accounts). */
export const PLAN_NAV: (typeof NAV)[number] = { path: "/admin/plan", label: "Plan", icon: "card" };
/** White-label: the agency's clients. */
export const CLIENTS_NAV: (typeof NAV)[number] = { path: "/admin/clients", label: "Clients", icon: "customers" };
export const TEAM_NAV: (typeof NAV)[number] = { path: "/admin/team", label: "Team", icon: "customers" };
/** A team member's calendar takes its look, its booking link and its AI settings from the team's. */
export const NOT_FOR_MEMBERS = new Set(["/admin/branding", "/admin/share", "/admin/settings"]);

/** Left menu on wide screens; a top bar with a slide-over menu on phones. */
export function Shell({
  calendar,
  google,
  billing,
  path,
  navigate,
  onNewEntry,
  onSignOut,
  client,
  paused,
  showClients,
  viewing,
  member,
  memberSignIn,
  accountLink,
  clientUser,
  children,
}: {
  calendar: AdminCalendar;
  /** Null while loading. */
  google: GoogleStatus | null;
  /** Null while loading. */
  billing: BillingInfo | null;
  path: string;
  navigate: (path: string) => void;
  onNewEntry: () => void;
  onSignOut: () => void;
  /** This calendar is a White-label client's (not the agency's own), or that isn't known yet: no Free-limit banner. */
  client: boolean;
  /** This calendar is a paused White-label client. */
  paused: boolean;
  /** Show the Clients menu item. */
  showClients: boolean;
  /** A client's calendar is open from the Clients page: its name and the way back. */
  viewing: { name: string; onBack: () => void; backLabel?: string } | null;
  /** A team member's calendar is open: no Team, Branding or Share pages. */
  member?: boolean;
  /** That member's own sign-in (not the owner looking in): Settings stays, for keys for their own AI agent. */
  memberSignIn?: boolean;
  /** Hosted sign-ins get an Account link (password, devices) in the menu's foot. */
  accountLink: boolean;
  /** Signed in as a White-label client: banners name the provider instead of plans. */
  clientUser: boolean;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const side = useRef<HTMLElement>(null);
  const app = useGetApp();
  // Only for someone who can sign in inside the app: not a host app's link, not the demo.
  const offerApp = app.offer && canSignOut() && !calendar.demo;
  const name = calendar.branding.business_name || "Your calendar";
  const nav = member
    ? NAV.filter((n) => !NOT_FOR_MEMBERS.has(n.path) || (memberSignIn && n.path === "/admin/settings"))
    : [...NAV, TEAM_NAV, ...(showClients ? [CLIENTS_NAV] : []), ...(billing?.enabled ? [PLAN_NAV] : [])];
  // A page under a menu item (a customer's page) keeps that item lit. The dashboard only matches itself.
  const current = nav.find((n) => n.path === path || (n.path !== "/admin" && path.startsWith(`${n.path}/`)));

  useEffect(() => {
    if (!menuOpen) return;
    side.current?.querySelector<HTMLElement>("a[aria-current], a")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  function closeMenu() {
    setMenuOpen(false);
    menuButton.current?.focus();
  }

  function go(e: MouseEvent, to: string) {
    // Let the browser handle open-in-new-tab and friends.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    setMenuOpen(false);
    navigate(to);
  }

  return (
    <div className="admin">
      <header className="admin-top">
        <button
          ref={menuButton}
          type="button"
          className="icon-btn"
          aria-label="Open menu"
          aria-expanded={menuOpen}
          aria-controls="admin-menu"
          onClick={() => setMenuOpen(true)}
        >
          <Icon name="menu" />
        </button>
        <span className="admin-top-title">{current?.label ?? name}</span>
        <button type="button" className="icon-btn admin-top-new" aria-label="New entry" onClick={onNewEntry}>
          <Icon name="plus" />
        </button>
      </header>

      {menuOpen && <button type="button" className="admin-scrim" aria-label="Close menu" tabIndex={-1} onClick={closeMenu} />}

      <aside ref={side} id="admin-menu" className={menuOpen ? "admin-side open" : "admin-side"}>
        <div className="admin-brand">
          <span className="tile" aria-hidden="true">
            {name.charAt(0).toUpperCase()}
          </span>
          <span className="admin-brand-name">{name}</span>
          <button type="button" className="icon-btn admin-side-close" aria-label="Close menu" onClick={closeMenu}>
            <Icon name="close" />
          </button>
        </div>

        <nav className="admin-nav" aria-label="Calendar">
          {nav.map((item) => (
            <a
              key={item.path}
              href={item.path}
              aria-current={item === current ? "page" : undefined}
              onClick={(e) => go(e, item.path)}
            >
              <Icon name={item.icon} />
              {item.label}
            </a>
          ))}
        </nav>

        <div className="admin-side-foot">
          {google?.configured &&
            (google.status === "active" ? (
              <p className="status-box">
                <span className="status-dot is-ok" aria-hidden="true" />
                Google Calendar connected
              </p>
            ) : (
              <a
                className={`status-box status-link${google.status === "broken" ? " is-warn" : ""}`}
                href="/admin/google"
                onClick={(e) => go(e, "/admin/google")}
              >
                <span className={`status-dot${google.status === "broken" ? " is-warn" : ""}`} aria-hidden="true" />
                {google.status === "broken" ? "Google Calendar needs reconnecting" : "Google Calendar: not connected"}
              </a>
            ))}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setMenuOpen(false);
              onNewEntry();
            }}
          >
            <Icon name="plus" />
            New Entry
          </button>
          {offerApp && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setMenuOpen(false);
                app.open();
              }}
            >
              Get the app
            </button>
          )}
          {accountLink && (
            <a
              className="link muted side-signout"
              href="/admin/account"
              aria-current={path === "/admin/account" ? "page" : undefined}
              onClick={(e) => go(e, "/admin/account")}
            >
              Account
            </a>
          )}
          {canSignOut() && (
            <button type="button" className="link muted side-signout" onClick={onSignOut}>
              Sign out
            </button>
          )}
        </div>
      </aside>

      <main className="admin-main" tabIndex={-1}>
        {calendar.demo && (
          <div className="demo-bar">
            This is a demo: look anywhere, changes are switched off. <a href="https://opensourcecalendar.com">Start your own free</a>
          </div>
        )}
        {viewing && (
          <div className="viewing-bar" role="status">
            Viewing {viewing.name} —{" "}
            <button type="button" className="link" onClick={viewing.onBack}>
              {viewing.backLabel ?? "Back to my clients"}
            </button>
          </div>
        )}
        <Banners billing={billing} client={client} paused={paused} clientUser={clientUser} teamOffUntil={viewing ? null : calendar.access?.team_off_until} navigate={navigate} />
        {offerApp && path === "/admin" && <GetAppBar onOpen={app.open} />}
        <div className="admin-main-inner">{children}</div>
        {app.dialog}
      </main>
    </div>
  );
}

export function ComingSoon({ title }: { title: string }) {
  return (
    <>
      <h1 className="admin-title">{title}</h1>
      <div className="admin-empty">
        <p className="sub">Coming in the next update</p>
        <p className="muted small">This part of your calendar isn't ready yet.</p>
      </div>
    </>
  );
}
