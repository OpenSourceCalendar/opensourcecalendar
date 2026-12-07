# MCP: booking for AI assistants and agents

The calendar has an [MCP](https://modelcontextprotocol.io) server built in. Through it an AI can see a business's services and open times, and book, look up, move and cancel appointments. It follows the same rules as the booking page (hours, notice, limits, required fields), because every tool calls the booking page's own routes.

## The two addresses

| Address | Who it's for | Sign-in |
|---|---|---|
| `https://YOUR-HOST/mcp/book/<slug>` | A customer's own AI assistant. `<slug>` is the last part of the booking link. | None |
| `https://YOUR-HOST/mcp` | The business's own agent (a phone or chat agent). | A key: `Authorization: Bearer cal_…` |

The owner finds both addresses, makes and revokes keys, and can close the first address, on the **AI and MCP** page of the owner screens. A team's switch and limits cover its members' addresses. On the hosted Free plan the first address starts off and can be turned on in settings; a copy you host yourself starts with it on.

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
- Made on the **AI and MCP** page. A key starts with `cal_` and is shown once: only a hash of it is stored.
- A key acts as the sign-in that made it, for the calendar it was made on. Up to 10 live keys per sign-in.
- A key is booking-only: it can use the tools above and nothing else.
- "Sign out of all devices" does not turn keys off. Revoke a key on the same page; it stops working at once. A key also stops working when the sign-in that made it is removed.

## Limits
Over a limit, a request is answered with HTTP 429, or a tool answers `rate_limited`.

**The no-sign-in address**

| What is counted | Limit |
|---|---|
| Bookings, moves and cancellations for one business, an hour | The business's own setting on the AI and MCP page. 60 to start with. |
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
- Change services, hours, branding or settings.
- Take payments.
- Agree to text messages for a customer. That is given by a person on the booking page.

## Good to know
- Bookings made this way are marked in the owner screens: "AI assistant" (the no-sign-in address) or "Your AI agent" (a key).
- With a key, `find_bookings` reads back the name on a booking. The owner can turn that off (AI and MCP → "Say the customer's name when a booking is looked up"); the agent then gets only the service and time.
- The bot check on the booking page (Turnstile) does not apply here. The limits above take its place.
- **Updating an older install:** `wrangler.toml` needs `"/mcp", "/mcp/*"` in its `run_worker_first` list, or these addresses show the app's page instead of answering.
