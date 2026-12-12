// Typed helpers for the owner API (/api/admin/*). Every failure is thrown as an ApiError.

import { ApiError, type Branding, type Field } from "../api";
import { clearToken, getClientId, getMemberId, getToken } from "./session";

/** Booking rules; mirrors RulesSchema on the server. */
export interface Rules {
  buffer_min: 0 | 15 | 30;
  max_per_day: number | null;
  min_notice_min: number;
  max_days_ahead: number;
  change_cutoff_hours: number;
  slot_step_min: number;
  /** Always sent whole: the server replaces it, it doesn't merge it. */
  required_fields: Record<Field, boolean>;
  cancel_reason_required: boolean;
  /** Google all-day events block the whole day. */
  block_all_day_google: boolean;
  powered_by: boolean;
  /** null = not chosen: it follows the plan (access.mcp_public_default). */
  mcp_public: boolean | null;
  mcp_public_hourly: number;
  mcp_lookup_names: boolean;
}

/** Email settings; mirrors NotificationsSchema on the server. */
export interface Notifications {
  owner_email: string;
  customer_confirmation: boolean;
  customer_change: boolean;
  customer_cancel: boolean;
  owner_new: boolean;
  owner_change: boolean;
  owner_cancel: boolean;
  reminder: boolean;
  reminder_mode: "smart" | "hours_before";
  reminder_hours_before: number;
  confirmation_message: string;
}

export interface AdminCalendar {
  id: string;
  slug: string;
  time_zone: string;
  rules: Rules;
  branding: Branding;
  notifications: Notifications;
  /** False when this install has no sending address set up, so nothing is emailed. */
  email_enabled: boolean;
  /** The public demo: everything can be looked at, nothing changed. */
  demo?: boolean;
  access?: { paused: boolean; reminders: boolean; google_busy: boolean; footer_hidden: boolean; free: boolean; team_off_until?: string | null; mcp_public_default?: boolean };
  /** Teams: a member's calendar (member true), or how many members this calendar has. */
  team?: { member: boolean; member_name: string; team_name: string; members: number };
}

/** A key an AI agent signs in with. The key itself is only ever shown once, when it is made. */
export interface McpKey { id: string; name: string; scope: "booking" | "full"; created_at: string; last_used_at: string | null }
/** An AI app this sign-in allowed. `site` is the host it sends people back to, or "local" (an app on this computer). */
export interface OAuthGrant { id: string; site: string; name: string; scope: "bookings" | "calendar"; created_at: string | null; last_used_at: string | null }

export interface AccountInfo {
  /** Null for the self-hosted owner, who signs in with the install's OWNER_PASSWORD and has no email here. */
  email: string | null;
  role: "account" | "client";
  has_password: boolean;
  /** The self-hosted owner only: the password is the OWNER_PASSWORD secret, not set on the Account page. */
  owner_password?: boolean;
  /** Client sign-ins only. */
  business_name?: string;
  login_path?: string;
  /** Client sign-ins only: a member of the account's own team (not a White-label client or a client's team). */
  own_team?: boolean;
}
export interface ClientSignIn {
  status: "not_invited" | "invited" | "signed_in";
  email: string | null;
  last_login_at: string | null;
}

let onUnauthorized = () => {};
/** Called when any request comes back 401, after the token is cleared. */
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/** `own`: about the sign-in itself (connected apps), never the business or team member open in this tab: no X-Client / X-Member. */
async function request<T>(path: string, init?: { method?: string; json?: unknown; body?: Blob; auth?: boolean; own?: boolean }): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.json !== undefined) headers["Content-Type"] = "application/json";
  const auth = init?.auth !== false;
  const sent = getToken();
  if (auth) {
    headers.Authorization = `Session ${sent ?? ""}`;
  }
  if (auth && !init?.own) {
    // White-label: which client business this call is about (this tab's choice). The server only reads it for hosted accounts.
    const client = getClientId();
    if (client) headers["X-Client"] = client;
    // Teams: which member's calendar this call is about (inside that business).
    const member = getMemberId();
    if (member) headers["X-Member"] = member;
  }
  let res: Response;
  try {
    res = await fetch(`/api/admin${path}`, {
      method: init?.method ?? "GET",
      headers,
      body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
    });
  } catch {
    throw new ApiError(0, "network");
  }
  if (res.status === 401 && auth) {
    // A late 401 for an old token must not sign out a newer one (a fresh link or login).
    if (getToken() === sent) {
      clearToken();
      onUnauthorized();
    }
    throw new ApiError(401, "unauthorized");
  }
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    // Zod issues name the bad field in path[0]; keep them so a form can point at it.
    const issues = Array.isArray(body?.issues) ? (body.issues as { path?: unknown[] }[]) : [];
    throw new ApiError(res.status, String(body?.error ?? "unknown"), issues.map((i) => String(i.path?.[0] ?? "")).filter(Boolean));
  }
  if (!body) throw new ApiError(0, "network");
  return body as T;
}

export interface Contact {
  first_name: string;
  last_name: string;
  phone: string | null;
  email: string | null;
}

export interface Customer extends Contact {
  id: string;
  notes: string;
  external_ref: string | null;
  created_at: string;
  /** Set when someone used a manage link to ask for this customer's data to be deleted. */
  delete_requested_at: string | null;
  delete_request_appointment_id: string | null;
}

/** Empty optional fields are left out (adding) or sent as null (editing): the server refuses "". */
export interface CustomerInput {
  first_name: string;
  last_name?: string;
  phone?: string | null;
  email?: string | null;
  notes?: string;
}

export interface CustomerHistory {
  appointments: AdminAppointment[];
  /** `booked` means "not cancelled": it includes done and no-show. */
  counts: { booked: number; completed: number; cancelled: number };
  first_booked: string | null;
}

export type Status = "booked" | "confirmed" | "done" | "no_show" | "cancelled";

export interface AdminAppointment {
  id: string;
  service_id: string;
  service_name: string;
  customer: Customer;
  /** What was typed when this appointment was booked. */
  contact: Contact;
  start: string;
  end: string;
  status: Status;
  source: string;
  note: string;
  cancel_reason: string | null;
  /** The Google Meet link for this booking, once Google has made it. */
  join_url?: string | null;
  /** Teams: the person this booking is with. */
  with_name?: string | null;
  /** In the owner's team view: the member whose calendar this booking is in (absent for the calendar's own). */
  member_id?: string;
}

export type LocationType = "phone" | "video" | "their_place" | "business" | "other";

/** What the owner can set on a service. */
export interface ServiceInput {
  name: string;
  description: string;
  duration_min: number;
  price_cents: number | null;
  color: string;
  location_type: LocationType;
  location_text: string;
  hidden: boolean;
  is_call_default: boolean;
  /** Video call services: make a Google Meet link for each booking (needs Google Calendar connected). */
  google_meet: boolean;
  /** Teams: booked with whichever team member is free. */
  round_robin: boolean;
  /** Round robin: the customer may choose who they see. */
  pick_person: boolean;
}

export interface AdminService extends ServiceInput {
  id: string;
  currency: string;
  /** On a member's calendar: a copy of one of the team's services, changed on the team's calendar only. */
  team_service?: boolean;
}

export interface Reminder {
  id: string;
  at: string;
  title: string;
  done: boolean;
}

/** A busy time copied from the owner's Google Calendar. Times only. */
export interface GoogleBusy {
  start: string;
  end: string;
}

export interface TimeBlock {
  id: string;
  start_at: string;
  end_at: string;
  note: string;
}

export interface Break {
  start_min: number;
  end_min: number;
}

export interface WeeklyDay {
  weekday: number;
  open: boolean;
  start_min: number;
  end_min: number;
  breaks: Break[];
}

/** Different hours (or closed) on one date. */
export interface Override {
  on_date: string;
  closed: boolean;
  start_min: number | null;
  end_min: number | null;
  breaks: Break[];
}

export interface BlockedDates {
  id: string;
  start_date: string;
  end_date: string;
  label: string;
}

export interface Availability {
  weekly: WeeklyDay[];
  overrides: Override[];
  blocked_dates: BlockedDates[];
}

export interface DashboardData {
  today: number;
  this_week: number;
  this_month: number;
  customers: number;
  today_appointments: AdminAppointment[];
  recent_customers: Customer[];
}

export interface Created {
  appointment: AdminAppointment;
  manage_path: string;
}

export interface NewAppointment {
  service_id: string;
  start: string;
  customer_id?: string;
  customer?: { first_name: string; last_name?: string; phone?: string; email?: string };
  note: string;
  source: string;
  allow_outside_hours: boolean;
}

const range = (from: string, to: string) => new URLSearchParams({ from, to }).toString();
const enc = encodeURIComponent;

export const STATUS_LABEL: Record<Status, string> = {
  booked: "Booked",
  confirmed: "Confirmed",
  done: "Done",
  no_show: "No-show",
  cancelled: "Cancelled",
};

/** Where a booking came from, in words. A source not listed here is shown as it is stored. */
export const SOURCE_LABEL: Record<string, string> = {
  booking_page: "Booking page",
  mcp_public: "AI assistant",
  mcp: "Your AI agent",
  mcp_owner: "Your AI agent",
};

export const fullName = (c: Contact) => `${c.first_name} ${c.last_name}`.trim();

/** Plain-language text for a failed owner action. */
export function adminErrorText(e: unknown): string {
  const code = e instanceof ApiError ? e.error : "";
  switch (code) {
    case "demo":
      return "This is a demo, so changes are switched off.";
    case "team_service":
      return "This is a team service. Change it on the team's calendar.";
    case "team_setting":
      return "This is set on the team's calendar.";
    case "has_upcoming":
      return "They still have bookings to come. Move or cancel those first.";
    case "member_limit":
      return "Your team is full.";
    case "plan_required":
      return "That isn't included in this plan.";
    case "team_off":
      return "This team is switched off, so new bookings can't be added here.";
    case "slot_taken":
      return "That time is taken.";
    case "person_busy":
      return "That person already has something then. Move it to another time first, or pick someone else.";
    case "changed_meanwhile":
      return "This booking has just changed. Close it and open it again.";
    case "customer_erased":
      return "This customer's details were erased, or they asked for that. Deal with that first.";
    case "slot_unavailable":
      return "That time is outside your open hours or booking rules.";
    case "not_active":
      return "Reopen it first.";
    case "invalid_input":
      return "Something in the form isn't right. Check the phone number and email.";
    case "customer_exists":
      return "Another customer already has that phone or email.";
    case "slug_taken":
      return "That link is taken. Try another.";
    case "too_large":
      return "That file is too big.";
    case "unsupported_image":
      return "Use a PNG, JPEG or WebP image.";
    case "google_unavailable":
      return "Couldn't reach Google. Try again in a minute.";
    case "not_connected":
      return "Google Calendar isn't connected anymore. Reload the page.";
    case "already_subscribed":
      return "You already have a plan. Use Manage billing to change it.";
    case "too_many_attempts":
      return "Too many tries. Please wait an hour and try again.";
    case "stripe_unavailable":
      return "Couldn't reach the payment service. Try again in a minute.";
    case "client_limit":
      return "You've reached your client limit. Contact us to add more.";
    case "white_label_required":
      return "Adding clients is part of White-label.";
    case "plan_required":
      return "Google Calendar sync isn't on for this business's plan.";
    case "password_too_short":
      return "Use at least 15 characters. A short sentence works well.";
    case "password_too_long":
      return "Use 256 characters or fewer.";
    case "password_weak":
      return "This password is too common or too easy to guess. Try a longer one, like a short sentence.";
    case "reauth_required":
      return "For safety, sign out and sign in again (an emailed link works) or enter your current password.";
    case "wrong_password":
      return "That current password isn't right.";
    case "too_many_tries":
      return "Too many tries. Wait 15 minutes, or sign in again with an emailed link.";
    case "email_in_use":
      return "This email already has an account here. Use a different email for this client's sign-in.";
    case "signed_in":
      return "Remove sign-in first to invite a different email.";
    case "too_many_invites":
      return "Too many invites this hour. Try again later.";
    case "not_available":
      return "Client sign-ins aren't available on this install.";
    case "too_many_keys":
      return "You have the most keys allowed. Revoke one first.";
    case "forbidden":
      return "That isn't available for this account.";
    case "network":
      return "We couldn't reach the server. Check your connection and try again.";
    case "unauthorized":
      return "Your session ended.";
    default:
      return "Something went wrong. Please try again.";
  }
}

export const adminApi = {
  dashboard: () => request<DashboardData>("/dashboard"),
  services: () => request<{ services: AdminService[] }>("/services"),
  createService: (input: ServiceInput) => request<AdminService>("/services", { method: "POST", json: input }),
  updateService: (id: string, patch: Partial<ServiceInput>) =>
    request<AdminService>(`/services/${enc(id)}`, { method: "PATCH", json: patch }),
  deleteService: (id: string) => request<void>(`/services/${enc(id)}`, { method: "DELETE" }),
  orderServices: (ids: string[]) => request<void>("/services/order", { method: "PUT", json: { ids } }),
  availability: () => request<Availability>("/availability"),
  saveWeekly: (days: WeeklyDay[]) => request<Availability>("/availability/weekly", { method: "PUT", json: { days } }),
  putOverride: (date: string, input: { closed: boolean; start_min?: number; end_min?: number; breaks?: Break[] }) =>
    request<Override>(`/availability/overrides/${enc(date)}`, { method: "PUT", json: input }),
  deleteOverride: (date: string) => request<void>(`/availability/overrides/${enc(date)}`, { method: "DELETE" }),
  blockDates: (input: { start_date: string; end_date: string; label: string }) =>
    request<BlockedDates>("/availability/blocked", { method: "POST", json: input }),
  unblockDates: (id: string) => request<void>(`/availability/blocked/${enc(id)}`, { method: "DELETE" }),
  appointments: (from: string, to: string, serviceId?: string, team = false) =>
    request<{ appointments: AdminAppointment[] }>(
      `/appointments?${new URLSearchParams({ from, to, ...(serviceId && { service_id: serviceId }), ...(team && { team: "1" }) })}`,
    ),
  appointment: (id: string) => request<AdminAppointment & { manage_token: string }>(`/appointments/${enc(id)}`),
  createAppointment: (input: NewAppointment) => request<Created>("/appointments", { method: "POST", json: input }),
  updateAppointment: (
    id: string,
    patch: { start?: string; status?: Status; note?: string; allow_outside_hours?: boolean },
  ) => request<AdminAppointment>(`/appointments/${enc(id)}`, { method: "PATCH", json: patch }),
  /** Team: the other people this booking can be handed to (none when it can't be). */
  reassignOptions: (id: string) => request<{ people: { id: string; name: string }[] }>(`/appointments/${enc(id)}/reassign`),
  reassign: (id: string, to: string) => request<{ to: { id: string; name: string } }>(`/appointments/${enc(id)}/reassign`, { method: "POST", json: { to } }),
  cancelAppointment: (id: string, reason: string) =>
    request<AdminAppointment>(`/appointments/${enc(id)}/cancel`, { method: "POST", json: reason ? { reason } : {} }),
  reminders: (from: string, to: string) => request<{ reminders: Reminder[] }>(`/reminders?${range(from, to)}`),
  googleBusy: (from: string, to: string) => request<{ busy: GoogleBusy[] }>(`/google/busy?${range(from, to)}`),
  timeBlocks: (from: string, to: string) =>
    request<{ time_blocks: TimeBlock[] }>(`/availability/time-blocks?${range(from, to)}`),
  createTimeBlock: (input: { start_at: string; end_at: string; note: string }) =>
    request<TimeBlock>("/availability/time-blocks", { method: "POST", json: input }),
  deleteTimeBlock: (id: string) => request<void>(`/availability/time-blocks/${enc(id)}`, { method: "DELETE" }),
  customers: (q: string) => request<{ customers: Customer[] }>(`/customers?${new URLSearchParams({ q })}`),
  customer: (id: string) => request<Customer>(`/customers/${enc(id)}`),
  customerHistory: (id: string) => request<CustomerHistory>(`/customers/${enc(id)}/appointments`),
  createCustomer: (input: CustomerInput) =>
    request<{ customer: Customer; created: boolean }>("/customers", { method: "POST", json: input }),
  updateCustomer: (id: string, patch: Partial<CustomerInput>) =>
    request<Customer>(`/customers/${enc(id)}`, { method: "PATCH", json: patch }),
  deleteCustomer: (id: string) => request<void>(`/customers/${enc(id)}`, { method: "DELETE" }),
  dismissDeleteRequest: (id: string) =>
    request<Customer>(`/customers/${enc(id)}/dismiss-delete-request`, { method: "POST" }),
  /** The file itself is the request body. The server judges the type by its contents. */
  uploadImage: (kind: "logo" | "hero", file: Blob) =>
    request<{ key: string; url: string }>(`/images/${kind}`, { method: "PUT", body: file }),
  removeImage: (kind: "logo" | "hero") => request<void>(`/images/${kind}`, { method: "DELETE" }),
  slots: (serviceId: string, date: string) =>
    request<{ slots: string[] }>(`/slots?${new URLSearchParams({ service_id: serviceId, date })}`),

  /** The self-hosted owner's password login (OWNER_PASSWORD). 404 means this install has none. */
  login: (password: string) =>
    request<{ token: string }>("/login", { method: "POST", json: { password }, auth: false }),
  /** The public demo: opens it for anyone. */
  openDemo: async () => {
    const res = await fetch("/api/demo/session", { method: "POST" });
    if (!res.ok) throw new ApiError(res.status, "demo_closed");
    return (await res.json()) as { token: string };
  },
  calendar: () => request<AdminCalendar>("/calendar"),
  account: () => request<AccountInfo>("/account"),
  createCalendar: (input: { slug: string; time_zone: string }) =>
    request<AdminCalendar>("/calendar", { method: "POST", json: input }),
  updateCalendar: (patch: { slug?: string; time_zone?: string; rules?: Partial<Rules>; branding?: Partial<Branding>; notifications?: Partial<Notifications>; member_name?: string }) =>
    request<AdminCalendar>("/calendar", { method: "PATCH", json: patch }),
  google: () => request<GoogleStatus>("/google"),
  connectGoogle: () => request<{ url: string }>("/google/connect", { method: "POST" }),
  googleCalendars: () => request<{ calendars: GoogleCalendarChoice[] }>("/google/calendars"),
  setGoogleCalendar: (id: string) => request<GoogleStatus>("/google/calendar", { method: "PUT", json: { id } }),
  syncGoogle: () => request<GoogleStatus>("/google/sync", { method: "POST" }),
  disconnectGoogle: () => request<void>("/google", { method: "DELETE" }),
  billing: () => request<BillingInfo>("/billing"),
  checkout: (plan: "pro" | "teams" | "white_label", interval: "month" | "year") =>
    request<{ url: string }>("/billing/checkout", { method: "POST", json: { plan, interval } }),
  billingPortal: () => request<{ url: string }>("/billing/portal", { method: "POST" }),
  team: () => request<Team>("/team"),
  updateTeam: (patch: { owner_name?: string; owner_in_rotation?: boolean; owner_share?: Share; team_word?: string }) => request<Team>("/team", { method: "PATCH", json: patch }),
  addMember: (input: { name: string; email: string }) => request<TeamMember>("/team/members", { method: "POST", json: input }),
  updateMember: (id: string, patch: { name?: string; email?: string; paused?: boolean; share?: Share }) =>
    request<TeamMember>(`/team/members/${enc(id)}`, { method: "PATCH", json: patch }),
  removeMember: (id: string) => request<void>(`/team/members/${enc(id)}`, { method: "DELETE" }),
  inviteMember: (id: string, email: string) => request<{ signin: TeamMember["signin"] }>(`/team/members/${enc(id)}/invite`, { method: "POST", json: { email } }),
  removeMemberSignIn: (id: string) => request<void>(`/team/members/${enc(id)}/sign-in`, { method: "DELETE" }),
  mcpKeys: () => request<{ keys: McpKey[] }>("/mcp-keys"),
  createMcpKey: (name: string, scope: McpKey["scope"]) => request<{ id: string; key: string }>("/mcp-keys", { method: "POST", json: { name, scope } }),
  revokeMcpKey: (id: string) => request<void>(`/mcp-keys/${enc(id)}`, { method: "DELETE" }),
  oauthGrants: () => request<{ grants: OAuthGrant[] }>("/oauth-grants", { own: true }),
  disconnectGrant: (id: string) => request<void>(`/oauth-grants/${enc(id)}`, { method: "DELETE", own: true }),
  clients: () => request<ClientList>("/clients"),
  addClient: (input: { business_name: string; slug: string; time_zone: string; owner_email: string }) =>
    request<AdminCalendar>("/clients", { method: "POST", json: input }),
  setPassword: (input: { password: string; current_password?: string }) =>
    request<{ token: string; expires_at: string }>("/password", { method: "POST", json: input }),
  signOutEverywhere: () => request<{ token: string; expires_at: string }>("/sign-out-everywhere", { method: "POST" }),
  inviteClient: (id: string, email: string) =>
    request<{ signin: ClientSignIn }>(`/clients/${enc(id)}/invite`, { method: "POST", json: { email } }),
  removeSignIn: (id: string) => request<void>(`/clients/${enc(id)}/sign-in`, { method: "DELETE" }),
};

/** The account's plan, as GET /billing reports it. `enabled: false` when billing is off (self-hosted, or not a hosted account). */
export type BillingInfo =
  /** `failed`: GET /billing didn't answer; the screens look as they do without billing, but nothing is unlocked. */
  | { enabled: false; failed?: true }
  | {
      enabled: true;
      plan: "free" | "pro" | "teams" | "white_label";
      status: string;
      interval: "month" | "year" | null;
      paid: boolean;
      trial_available: boolean;
      trial_days: number;
      /** The Teams plan can be bought here (its prices are set up). */
      teams_for_sale: boolean;
      trial_end: string | null;
      current_period_end: string | null;
      cancel_at_period_end: boolean;
      grace_until: string | null;
      has_customer: boolean;
      bookings_this_month: number;
      monthly_limit: number | null;
    };

/** True when billing is on and the account is on Free, so paid features show a note instead. */
export const onFree = (b: BillingInfo | null): boolean => b?.enabled === true && !b.paid;

/** White-label is on (paid, a trial, or a grace month): no footer on any of the account's calendars. */
export const onWhiteLabel = (b: BillingInfo | null): boolean => b?.enabled === true && b.paid && (b.plan === "white_label" || !!b.grace_until);

/**
 * Clients with no plan: billing is off (a self-hosted copy) and this is an account's own sign-in. Never a client's or
 * team member's sign-in (role "client"), never a host-app session (no account).
 */
export const clientsWithoutPlan = (b: BillingInfo | null, account: AccountInfo | null): boolean =>
  b?.enabled === false && !b.failed && account?.role === "account";

/** Paid White-label, a trial included (a grace month adds no clients), or billing off. Mirrors the server's POST /clients. */
/** Where a self-hosted copy's owner learns to turn accounts on, for other people's sign-ins. */
export const SELF_HOST_ACCOUNTS_DOC = "https://github.com/OpenSourceCalendar/opensourcecalendar/blob/main/docs/self-host-accounts.md";

export const canAddClients = (b: BillingInfo | null, account: AccountInfo | null): boolean =>
  clientsWithoutPlan(b, account) || (b?.enabled === true && b.paid && b.plan === "white_label" && !b.grace_until);

/** A hosted account's businesses (GET /clients): its own calendar, then its clients. */
/** A person's share of round-robin bookings: half, normal or double. */
export type Share = 0.5 | 1 | 2;

export interface TeamMember {
  id: string;
  name: string;
  share: Share;
  /** Where this member's booking emails go; "" = none. */
  email: string;
  slug: string;
  time_zone: string;
  paused: boolean;
  /** Bookings still to come. */
  upcoming: number;
  next_booking: string | null;
  google: "active" | "broken" | "not_connected";
  /** The member's own sign-in to their calendar. */
  /** `password` / `google`: the ways this person can sign in. */
  signin: { status: "not_invited" | "invited" | "signed_in"; email: string | null; last_login_at: string | null; password?: boolean; google?: boolean };
}

export interface Team {
  owner_name: string;
  /** The owner's own calendar takes round-robin bookings too. */
  owner_in_rotation: boolean;
  owner_share: Share;
  /** What customers see the team's people called ("stylist"); "" = "person". */
  team_word: string;
  /** Bookings still to come in the owner's own calendar. */
  owner: { upcoming: number; next_booking: string | null };
  members: TeamMember[];
  max_members: number;
  /** Team features are on. False on Free and Pro: the people are kept, new bookings go to the owner only. */
  team_on: boolean;
  can_add: boolean;
  /** On Teams: White-label allows a bigger team. */
  more_on_white_label?: boolean;
  /** Members can be sent their own sign-in (the hosted service, with email set up). */
  can_invite?: boolean;
}

export interface ClientList {
  calendars: {
    id: string;
    business_name: string;
    slug: string;
    time_zone: string;
    home: boolean;
    paused: boolean;
    notification_email: string;
    signin: ClientSignIn;
  }[];
  /** Most calendars allowed, the agency's own included. Null with billing off: no limit. */
  limit: number | null;
  count: number;
  /** Invites can be sent: accounts (passwords) and email are on here. */
  can_invite: boolean;
}

/** The Google Calendar connection, as the server reports it. Never holds tokens. */
export interface GoogleStatus {
  /** False when this install hasn't set Google up at all. */
  configured: boolean;
  status: "active" | "broken" | "not_connected";
  email: string | null;
  calendar: { id: string; name: string } | null;
  last_synced_at: string | null;
  /** Why it's broken: signed_out, missing_permission, calendar_missing, token_unreadable, or another short code. */
  problem: string | null;
  /** Connected, but something keeps failing: "push_failed" or "sync_failing". */
  warning: "push_failed" | "sync_failing" | null;
}

export interface GoogleCalendarChoice {
  id: string;
  name: string;
  primary: boolean;
}

/** True if a public booking page already uses this link name. */
export async function slugInUse(slug: string): Promise<boolean> {
  const res = await fetch(`/api/public/${encodeURIComponent(slug)}`);
  return res.ok;
}
