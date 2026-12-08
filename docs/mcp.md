# MCP: booking for AI assistants and agents

The calendar has an [MCP](https://modelcontextprotocol.io) server built in. Through it an AI can see a business's services and open times, and book, look up, move and cancel appointments. It follows the same rules as the booking page (hours, notice, limits, required fields), because every tool calls the booking page's own routes.

## The two addresses

| Address | Who it's for | Sign-in |
|---|---|---|
| `https://YOUR-HOST/mcp/book/<slug>` | A customer's own AI assistant. `<slug>` is the last part of the booking link. | None |
| `https://YOUR-HOST/mcp` | The business's own agent (a phone or chat agent). | A key: `Authorization: Bearer cal_…` |

The owner finds both addresses, makes and revokes keys, and can close the first address, on the **Settings** page of the owner screens. A team's switch and limits cover its members' addresses. On the hosted Free plan the first address starts off and can be turned on in settings; a copy you host yourself starts with it on.

Both speak MCP's Streamable HTTP, stateless: every request is a `POST` and the answer is JSON. There are no sessions and no event stream (a `GET` answers 405).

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
| `find_bookings` | **Key only.** A caller's upcoming bookings (at most 5), by the phone number or email they give. An exact match, not a search. |

Every answer has a short sentence an agent can say out loud, and the same facts as data (`structuredContent`).

**Which booking.** At the no-sign-in address a booking is known only by its `manage_token`: `book` returns it, and it is the last part of the manage link in the customer's emails. With a key, the `booking_id` from `find_bookings` works too.

**When a time is gone.** `book` and `reschedule_booking` answer `slot_unavailable` with the three nearest open times in `alternatives`.

## Connect
- **Claude Code:** `claude mcp add --transport http bookings https://YOUR-HOST/mcp --header "Authorization: Bearer cal_YOUR-KEY"`
- **A phone or chat agent:** in its tools or MCP settings, add an MCP server with the URL `https://YOUR-HOST/mcp` and the header `Authorization: Bearer cal_YOUR-KEY`.
- **An app that takes a custom connector by URL:** add `https://YOUR-HOST/mcp/book/<slug>`. It needs no sign-in.

## Keys
- Made on the **Settings** page. A key starts with `cal_` and is shown once: only a hash of it is stored.
- A key acts as the sign-in that made it, for the calendar it was made on. Up to 10 live keys per sign-in.
- A key is one of two kinds, chosen when it is made. **Booking only** (the default): the tools above and nothing else. **Full access**: those, plus the owner tools under [Full-access keys](#full-access-keys).
- A team member's own sign-in can make keys for that member's calendar. Such a key stops working 14 days after team features are switched off for the account, like the sign-in itself.
- "Sign out of all devices" does not turn keys off. Revoke a key on the same page; it stops working at once. A key also stops working when the sign-in that made it is removed.

## Full-access keys
A full-access key is for the owner's own assistant. It gets the seven tools above and 25 more, which do what the owner screens do: each one calls the same route as the screen, so the same rules apply.

**Never give a full-access key to an agent that talks to the public.** It can read every customer's details and change the whole schedule. A phone or chat agent that talks to customers needs a booking-only key.

| Tool | Does |
|---|---|
| `list_bookings` | Bookings between two dates (at most 31 days). `whole_team` also lists every team member's; each of those carries the `member_id` to use when changing it. |
| `get_booking_details` | One booking in full: the customer, the note they typed, how it was made, and its manage link. |
| `book_for_customer` | Books an appointment as the business, for an existing customer or a new one (first name plus phone or email). Open hours and notice apply unless `allow_outside_hours` is true. The customer gets the usual confirmation. |
| `update_booking` | Moves a booking, changes its service, sets its status (confirmed, done, no_show, cancelled, or booked to un-cancel), or replaces its note. Moving and cancelling email the customer. |
| `list_reassign_options` | Who on the team a booking could be handed to: the people who offer its service. |
| `reassign_booking` | Hands a team booking to another person (`to_person_id`). They and the customer are told. |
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
| `get_calendar` | The calendar's basics: its booking link, time zone, booking rules, and what is switched on. |
| `list_clients` | White-label: the client businesses of the account, with the ids to use as `client_id`. |

**Whose calendar.** With nothing said, a tool acts in the key's own calendar. Two optional arguments pick another one the key's sign-in may open:
- `member_id` (an id from `list_team`): that team member's calendar. `list_team` and `update_team_member` don't take it.
- `client_id` (an id from `list_clients`): that White-label client's calendar. Both together: a member of that client's team.
  On a client's own key, a team member's own key, and a self-hosted copy, `client_id` is ignored and the key's own calendar is used.

A key reaches what the sign-in that made it reaches, checked on every call, and no more:
- A key made with a client open (on the Clients page) stays in that client: another `client_id` answers `not_found`, and so does `list_clients`.
- A client's own key, and a team member's own key, act in their one calendar. `client_id` is not read; a `member_id` that isn't one of that calendar's own people answers `calendar_not_found`. For a team member's own key, `list_team` answers `not_a_team`, `list_clients` answers `forbidden`, and it can't hand a booking to someone else.

**Deliberately missing.** No tool deletes a customer, a service, a person or a client; adds or invites a person or a client; or touches billing, passwords, the Google connection, branding, webhooks or reminders. Those stay on the owner screens. A service can be hidden, a booking cancelled, and a block or a day's special hours taken off again.

**Good to know**
- A booking made with `book_for_customer` is saved with the source `mcp_owner`, and shows in the owner screens as "Your AI agent".
- On the hosted Free plan, a booking made through either address or with any key counts toward the month's 10 emailed bookings. After 10, bookings still work and send no email that month.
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

**A key**

| What is counted | Limit |
|---|---|
| Requests, an hour | 600 |
| `find_bookings` lookups, an hour | 60 |

Network addresses are counted by a keyed hash, not stored. Counters are deleted after two days.

## What it can't do
- Delete a booking or a customer. A cancelled booking stays on record.
- Change services or hours, except with a full-access key. Change branding or settings, with any key.
- Take payments.
- Agree to text messages for a customer. That is given by a person on the booking page.

## Good to know
- Bookings made this way are marked in the owner screens: "AI assistant" (the no-sign-in address) or "Your AI agent" (a key).
- With a key, `find_bookings` reads back the name on a booking. The owner can turn that off (Settings → "Let your agent say the customer's name"); the agent then gets only the service and time.
- The bot check on the booking page (Turnstile) does not apply here. The limits above take its place.
- **Updating an older install:** `wrangler.toml` needs `"/mcp", "/mcp/*"` in its `run_worker_first` list, or these addresses show the app's page instead of answering.
