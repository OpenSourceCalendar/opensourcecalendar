export type Bindings = Env & { SETUP_TOKEN?: string; MANAGE_SECRET?: string; TURNSTILE_SITE_KEY?: string; TURNSTILE_SECRET?: string; SESSION_SECRET?: string; OWNER_PASSWORD?: string;
  /** Address emails are sent from, on a domain onboarded to Cloudflare Email Sending. Unset = no email. */
  EMAIL_FROM?: string;
  /** Optional: a Resend (resend.com) API key. When set, every email is sent through Resend instead of Cloudflare
   * Email Sending, and EMAIL_FROM must be on a domain verified in Resend. */
  RESEND_API_KEY?: string;
  /** Base for links in emails, e.g. https://book.example.com. Unset = the address the booking came from. */
  PUBLIC_URL?: string;
  /** "on" shows the Open Source Calendar website (home, privacy, terms, waitlist). Off by default, so a self-hosted copy gets a plain front page. */
  MARKETING_SITE?: string;
  /** "on" makes this copy a public demo: look-only owner screens, made-up customers, reset every night (demo/). Never on a copy with real data. */
  DEMO?: string;
  /** "on" (opensourcecalendar.com production only) pings IndexNow about new blog posts once an hour. */
  INDEXNOW?: string;
  /** "invite" turns on hosted sign-up and log-in (invite-only) when PUBLIC_URL is also set. Unset = off (self-hosted copies). */
  SIGNUP?: string;
  /** 32 random bytes, base64. Mixed into every password hash; kept apart from D1 so a copy of the database can't be
   * cracked on its own. Unset = password sign-in off. Changing it makes every stored password stop working. */
  PASSWORD_PEPPER?: string;
  /** Google OAuth client (Google Cloud → OAuth client ID, type "Web application"). Unset = Google sync off. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** 32 random bytes, base64. Encrypts stored Google tokens. Changing it disconnects every calendar. */
  GOOGLE_TOKEN_KEY?: string;
  /** Stripe billing for hosted accounts. All six (key, webhook secret, four prices) + hosted sign-up = billing on. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO_MONTH?: string;
  STRIPE_PRICE_PRO_YEAR?: string;
  STRIPE_PRICE_TEAMS_MONTH?: string;
  STRIPE_PRICE_TEAMS_YEAR?: string;
  STRIPE_PRICE_WL_MONTH?: string;
  STRIPE_PRICE_WL_YEAR?: string;
  /** Where operator notices (disputes, duplicate subscriptions) go. */
  OPERATOR_EMAIL?: string;
  /** Optional: the app stores' domain checks, answered as plain text at /.well-known/openai-apps-challenge and
   * /.well-known/google-connected-apps. Unset = 404. */
  OPENAI_APPS_CHALLENGE?: string;
  GOOGLE_CONNECTED_APPS?: string;
  /** Set in-process only, by the MCP doors, on the copy of the environment they hand to the booking routes: the
   * `source` a booking made through them is saved with ("mcp_public" or "mcp"); "mcp_owner" for the owner API's routes.
   * Set at all: the routes add whether the customer was told to their answer. Never a real setting. */
  MCP_SOURCE?: string;
};

export type AppRow = { id: string; name: string };

export type CalendarRow = {
  id: string;
  app_id: string;
  external_user_id: string;
  /** The hosted account that owns this calendar; null for host apps and standalone installs. */
  account_user_id: string | null;
  slug: string;
  time_zone: string;
  rules: string;
  branding: string;
  notifications: string;
  created_at: number;
  /** A team member's calendar: the team's calendar it belongs to. Null for every other calendar. */
  team_calendar_id: string | null;
  /** The person's name shown to customers; "" when not set. */
  member_name: string;
  member_status: "active" | "paused" | "removed";
  last_assigned_at: number | null;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    app: AppRow;
    userId: string;
    calendar: CalendarRow;
    /** Set when the request opened a team member's calendar (X-Member): the team's calendar it was reached through. */
    teamCalendar: CalendarRow | null;
    /** A White-label client's own sign-in: the one calendar it may open. Null for everyone else. */
    clientCalendarId: string | null;
    /** When this session's token was issued (0 = unknown), for "signed in recently" checks. */
    sessionIssuedAt: number;
    /** The hosted account's session_version this token carries (0 otherwise); version bumps are conditional on it. */
    sessionVersion: number;
  };
};
