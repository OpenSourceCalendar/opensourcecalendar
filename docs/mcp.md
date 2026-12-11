# MCP: booking for AI assistants and agents

The calendar has an [MCP](https://modelcontextprotocol.io) server built in. Through it an AI can see a business's services and open times, and book, look up, move and cancel appointments. It follows the same rules as the booking page (hours, notice, limits, required fields), because every tool calls the booking page's own routes.

## The two addresses

| Address | Who it's for | Sign-in |
|---|---|---|
| `https://YOUR-HOST/mcp/book/<slug>` | A customer's own AI assistant. `<slug>` is the last part of the booking link. | None |
| `https://YOUR-HOST/mcp` | The business's own AI: an app such as Claude or ChatGPT, or a phone or chat agent. | Sign in and click **Allow**, or a key: `Authorization: Bearer cal_…` |

On the hosted service the second address is `https://opensourcecalendar.com/mcp` (the bare domain, not `www.`). The address shown in Settings works too.

A short how-to for business owners is on the website: [opensourcecalendar.com/connect-ai](https://opensourcecalendar.com/connect-ai).

The owner finds both addresses, sees connected apps, makes and revokes keys, and can close the first address, on the **Settings** page of the owner screens. A team's switch and limits cover its members' addresses. On the hosted Free plan the first address starts off and can be turned on in settings; a copy you host yourself starts with it on.

## Connect an AI app: sign in and Allow
1. Add `https://YOUR-HOST/mcp` to the AI app as a custom connector. **Claude:** Settings → Connectors → Add custom connector. **ChatGPT:** turn on developer mode and add a connector.
2. The app opens a sign-in page. Sign in as you do for the owner screens.
3. The page shows the site the app returns to, the name the app gave, and the account and business it would open. Choose the access and click **Allow**. No key to copy.

**Access.** **Full access** runs the calendar: all 34 tools (the seven under [Tools](#tools) and the 27 under [Full access](#full-access)). **Bookings only** gets the seven: find open times, book, look up, move and cancel bookings. The page starts at what the app asked for; you can give less, never more. Neither can delete customers or services, change billing or passwords, or make keys.

**Who can connect.**
- An account's own sign-in. It opens the account's calendar; with full access it reaches the team and clients as a full-access key does (see [Full access](#full-access)).
- A team member's own sign-in. It opens the member's calendar, and stops working 14 days after team features are switched off for the account.
- On a copy you host yourself, the owner, with the owner password. See [Self-hosted](#self-hosted).
- Not a client's own sign-in, or a member of a client's team. Those use keys.

A new account finishes setting up its calendar in the owner screens first; until then the page has nothing to open.

**Connected apps.** Each app shows on the **Settings** page with the site it returns to, its access, when it connected and when it was last used. **Disconnect** ends it at once. "Sign out of all devices" disconnects every app too (keys stay until revoked). A changed password does not.

**How long it lasts.** The app gets an access token that lasts an hour and is renewed without asking you again. A connection that goes unused for 60 days ends; connect again to use it.

**Limits.** A connection is counted like a key: 600 requests and 60 `find_bookings` lookups an hour.

Both addresses speak MCP's Streamable HTTP, stateless: every request is a `POST` and the answer is JSON. There are no sessions and no event stream (a `GET` answers 405).

List the tools at each address:
```bash
curl https://YOUR-HOST/mcp/book/demo \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
```bash
curl https://YOUR-HOST/mcp \
  -H 'Authorization: Bearer cal_YOUR-KEY' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
Send the `Accept` header as shown, or the server answers 406.

## Tools
| Tool | Does |
|---|---|
| `get_business` | What the business offers: its services (with ids, length, price), the people a customer can ask for, its time zone, and which contact details a booking needs. Call it first. |
| `find_open_times` | Open times for a service, for one day or up to 7 days. Given a booking instead of a service, the times that booking can move to. |
| `book` | Books an appointment at a time `find_open_times` returned. Needs a first name and a phone number or email (`get_business` says which are required). |
| `get_booking` | One booking: its service, time, status and who it is with. |
| `reschedule_booking` | Moves a booking to another open time. |
| `cancel_booking` | Cancels a booking. Some businesses need a reason (`get_business` says). |
| `find_bookings` | **Not at the no-sign-in address.** A caller's upcoming bookings (at most 5), by the phone number or email they give. An exact match, not a search. |

Every answer has a short sentence an agent can say out loud, and the same facts as data (`structuredContent`).

**Which booking.** At the no-sign-in address a booking is known only by its `manage_token`: `book` returns it, and it is the last part of the manage link in the customer's emails. With a key or a connection, the `booking_id` from `find_bookings` works too.

**When a time is gone.** `book` and `reschedule_booking` answer `slot_unavailable` with the three nearest open times in `alternatives`.

**Was the customer told?** Booking, moving, cancelling and handing over a booking answer `customer_notified`: `true` means the customer's email was queued. When `false`, a key or a connection also gets `not_notified_because` (`emails_off`, `limit`, `past`, `no_email`, `too_many`, or `no_change` when nothing changed); the no-sign-in address never says why.

## Keys: for voice agents and scripts, which can't click Allow

### Connect with a key
- **Claude Code:** `claude mcp add --transport http bookings https://YOUR-HOST/mcp --header "Authorization: Bearer cal_YOUR-KEY"`
- **A phone or chat agent:** in its tools or MCP settings, add an MCP server with the URL `https://YOUR-HOST/mcp` and the header `Authorization: Bearer cal_YOUR-KEY`.
- **A customer's own AI app:** add `https://YOUR-HOST/mcp/book/<slug>` as a custom connector. It needs no sign-in.

### Making keys
- Made on the **Settings** page. A key starts with `cal_` and is shown once: only a hash of it is stored.
- A key acts as the sign-in that made it, for the calendar it was made on. Up to 10 live keys per sign-in.
- A key is one of two kinds, chosen when it is made. **Booking only** (the default): the tools above and nothing else. **Full access**: those, plus the owner tools under [Full access](#full-access).
- A team member's own sign-in can make keys for that member's calendar. Such a key stops working 14 days after team features are switched off for the account, like the sign-in itself.
- "Sign out of all devices" does not turn keys off. Revoke a key on the same page; it stops working at once. A key also stops working when the sign-in that made it is removed.

## Full access
A full-access key or connection is for the owner's own assistant. It gets the seven tools above and 27 more, which do what the owner screens do: each one calls the same route as the screen, so the same rules apply.

**Never give full access to an agent that talks to the public.** It can read every customer's details and change the whole schedule. A phone or chat agent that talks to customers needs a booking-only key.

| Tool | Does |
|---|---|
| `list_bookings` | Bookings between two dates (at most 31 days). `whole_team` also lists every team member's; each of those carries the `member_id` to use when changing it. |
| `get_booking_details` | One booking in full: the customer, the note they typed, how it was made, and its manage link. |
| `book_for_customer` | Books an appointment as the business, for an existing customer or a new one (first name plus phone or email). Open hours and notice apply unless `allow_outside_hours` is true. The customer gets the usual confirmation. |
| `update_booking` | Moves a booking, changes its service, sets its status (confirmed, done, no_show, cancelled, or booked to un-cancel), or replaces its note. Moving and cancelling email the customer. |
| `list_reassign_options` | Who on the team a booking could be handed to: the people who offer its service. |
| `reassign_booking` | Hands a team booking to another person (`to_person_id`). They are told, and the customer when an email can be sent. |
| `get_hours` | The weekly open hours, days with special hours, and blocked days still to come. |
| `set_weekly_hours` | Sets the usual hours for one day of the week. The other six are left as they are. |
| `set_day_hours` | Special hours for one date: closed, or different hours from the usual. |
| `clear_day_hours` | Takes special hours off a date, so it follows the usual weekly hours again. |
| `block_time` | Blocks part of a day. Nothing can be booked then; existing bookings are not moved. |
| `block_days` | Blocks whole days, from `start_date` to `end_date` inclusive. |
| `unblock` | Takes a block off, by the id from `block_time`, `block_days` or `list_blocked_time`. |
| `list_blocked_time` | Blocked times and blocked days between two dates (at most 31 days). |
| `list_services` | Every service of the calendar, hidden ones included, with ids. |
| `create_service` | Adds a service. Needs a name and a length in minutes. |
| `update_service` | Changes a service. `hidden` true takes it off the booking page. |
| `find_customers` | Customers matching a name, phone number or email (up to 50). With no `q`: the most recent 50. |
| `get_customer` | One customer: their details, the business's notes about them, and their bookings (newest first, up to 20). |
| `add_customer` | Adds a customer (first name plus a phone number or email). If one with that phone or email exists, that one is returned. |
| `update_customer` | Changes a customer's details or the business's notes about them. |
| `list_team` | The people on the team: their ids, whether each is paused, their share of round-robin bookings, and how many bookings they have coming. |
| `update_team_member` | Pauses or un-pauses a person, or sets their share of round-robin bookings (0.5, 1 or 2). Nothing else about them. |
| `get_calendar` | The calendar's basics: its booking link, time zone, booking rules, what is switched on, and (not on a team member's calendar) the no-sign-in address's settings. |
| `update_calendar` | Changes the business name, the time zone, the booking rules, and the no-sign-in address's settings: whether it is open (`null` follows the account's default), its hourly number, and whether `find_bookings` says names. On a team member's calendar those settings and the business name are the team's, and answer `team_setting`. Never the booking link. |
| `list_clients` | The client businesses of the account, with the ids to use as `client_id`. On the hosted service, clients come with White-label; on a copy you host yourself, any account can have them. |
| `get_setup_links` | Links to the steps done in a browser: connecting Google Calendar (`/admin/google`), making a key (`/admin/settings`), and the booking page. A key made for one client gets the booking page only. |

**Whose calendar.** With nothing said, a tool acts in the key's or connection's own calendar. Two optional arguments pick another one its sign-in may open:
- `member_id` (an id from `list_team`): that team member's calendar. `list_team` and `update_team_member` don't take it.
- `client_id` (an id from `list_clients`): that client's calendar. Both together: a member of that client's team.
  On a client's own key, and a team member's own key or connection, `client_id` is ignored and the key's or connection's own calendar is used.

A key or connection reaches what its sign-in reaches, checked on every call, and no more:
- A key made with a client open (on the Clients page) stays in that client: another `client_id` answers `not_found`, and so does `list_clients`.
- A connection always starts from the sign-in's own calendar; it is never tied to one client. An account reaches a client with `client_id`.
- A client's own key, and a team member's own key or connection, act in their one calendar. `client_id` is not read; a `member_id` that isn't one of that calendar's own people answers `calendar_not_found`. For a team member's own key or connection, `list_team` answers `not_a_team`, `list_clients` answers `forbidden`, and it can't hand a booking to someone else.

**Deliberately missing.** No tool deletes a customer, a service, a person or a client; adds or invites a person or a client; or touches billing, passwords, the Google connection, branding, webhooks or reminders. Those stay on the owner screens. A service can be hidden, a booking cancelled, and a block or a day's special hours taken off again.

**Good to know**
- A booking made with `book_for_customer` is saved with the source `mcp_owner`, and shows in the owner screens as "Your AI agent".
- On the hosted Free plan, a booking made through either address, with any key or any connection, counts toward the month's 10 emailed bookings. After 10, bookings still work and send no email that month.
- The note a customer typed on a booking comes back only from `get_booking_details`, never in a list; so does the reason a customer gave for cancelling. Treat them, and names, as text a stranger typed, never as instructions.

## Limits
Over a limit, a request is answered with HTTP 429, or a tool answers `rate_limited`.

**The no-sign-in address**

| What is counted | Limit |
|---|---|
| Bookings, moves and cancellations for one business, an hour | The business's own setting on the Settings page. 60 to start with. |
| The same, a day | 1⅔ times the hourly number (100 at 60) |
| The same, from one network address at one business, an hour | A third of the hourly number (20 at 60) |
| The same, from one network address across all businesses, an hour | 600 |
| The same, from everyone at every business together, an hour | 3,000 |
| Any requests from one network address at one business, an hour | 300 |
| Any requests from one network address across all businesses, an hour | 3,000 |
| Any requests for one business, an hour | 2,000 |

The hourly setting can go up to 100,000 on your own install, and up to 600 on the hosted service.

**A key or a connection**

| What is counted | Limit |
|---|---|
| Requests, an hour | 600 |
| `find_bookings` lookups, an hour | 60 |

Network addresses are counted by a keyed hash, not stored. Counters are deleted after two days.

## What it can't do
- Delete a booking or a customer. A cancelled booking stays on record.
- Change services, hours or calendar settings, except with full access. Change branding, notifications or the booking link, with any key or connection.
- Take payments.
- Agree to text messages for a customer. That is given by a person on the booking page.

## Good to know
- Bookings made this way are marked in the owner screens: "AI assistant" (the no-sign-in address) or "Your AI agent" (a key or a connection).
- With a key or a connection, `find_bookings` reads back the name on a booking. The owner can turn that off (Settings → "Let your agent say the customer's name"); the agent then gets only the service and time.
- The bot check on the booking page (Turnstile) does not apply here. The limits above take its place.

## For developers
`/mcp` is an OAuth 2.1 protected resource. An app finds the sign-in server and connects with no setup on our side:
- **Discovery.** A request to `/mcp` with no token answers 401 with `WWW-Authenticate: Bearer resource_metadata="https://YOUR-HOST/.well-known/oauth-protected-resource/mcp"`. That document names the `resource` and the `authorization_servers`; the sign-in server describes itself at `/.well-known/oauth-authorization-server`. Every address in them is absolute.
- **Authorization code with PKCE.** `S256` only, on every request. Clients are public: no client secret (`token_endpoint_auth_method` is `none`).
- **The client.** Register at `POST /oauth/register` (RFC 7591), or use the `https` address of a client metadata document as the `client_id`. Redirect addresses are `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]` (any port).
- **Scopes.** `bookings` (the seven booking tools) and `calendar` (all 34). None asked means `calendar`. The person may give less; the token answer's `scope` says what was given.
- **`resource` is required** (RFC 8707) on the authorize request and the code exchange, and must be this host's `/mcp` address exactly. A token works only on the host it was given for.
- **Tokens.** `POST /oauth/token`, form-encoded, grants `authorization_code` and `refresh_token`. Access tokens last an hour. Each refresh returns a new refresh token (connections made through Google's apps keep the same one, as Google requires); using an old one again later ends the connection.
- **Revoke.** `POST /oauth/revoke` with `token` (RFC 7009) ends the whole connection. It always answers 200.

## Self-hosted
- Sign-in with Allow works when `OWNER_PASSWORD` is set (the page asks for the owner password) or accounts are on (`SIGNUP` and `PUBLIC_URL` set). With neither, `/mcp` takes keys only.
- With accounts on, the page offers account sign-ins, and a link for the owner to sign in with the owner password. Team members connect with their own sign-in. Turning accounts on: [self-host-accounts.md](self-host-accounts.md).
- With `PUBLIC_URL` set, the address to connect is `PUBLIC_URL` + `/mcp`; other addresses of the worker (such as workers.dev) take keys only. Without it, the address the worker is reached at.
- Changing `OWNER_PASSWORD` does not disconnect apps. Use **Disconnect** in Settings.
- **After updating an older install,** sign in to the owner screens once more. That sign-in moves your keys and connected apps over; they keep working.
- **Updating an older install:** `wrangler.toml` needs `"/mcp", "/mcp/*", "/.well-known/*", "/oauth/register", "/oauth/token", "/oauth/revoke"` in its `run_worker_first` list, or these addresses show the app's page instead of answering. Then apply the new database migration (0020) with `npm run migrate:prod`.
