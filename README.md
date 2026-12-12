<p align="center">
  <img src="public/logo-512.png" width="96" height="96" alt="Open Source Calendar logo">
</p>

<h1 align="center">Open Source Calendar</h1>

<p align="center">
  <strong>Free, open-source appointment booking software you can host yourself.</strong><br>
  Customers book, reschedule and cancel online. You get email reminders, two-way Google Calendar sync and no double bookings.<br>
  A self-hosted alternative to Calendly, Acuity and Easy!Appointments, running on Cloudflare Workers.
</p>

<p align="center">
  <a href="https://opensourcecalendar.com">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/self-host-with-ai.md">Set up with AI</a> ·
  <a href="docs/google-calendar-setup.md">Google Calendar setup</a> ·
  <a href="docs/webhooks.md">Webhooks</a> ·
  <a href="docs/mcp.md">MCP</a>
</p>

---

<p align="center">
  <img src="public/screenshots/schedule.png" width="720" alt="The owner's week schedule, with appointments laid out by day and time">
</p>
<p align="center">
  <img src="public/screenshots/booking-phone.png" height="440" alt="The booking page on a phone, with a day and time picked">
  &nbsp;&nbsp;
  <img src="public/screenshots/dashboard.png" width="520" alt="The owner's dashboard: today's appointments, totals and recent customers">
</p>
<p align="center"><sub>Screens from a demo business. All names and numbers are made up.</sub></p>

## What it is

Open Source Calendar is an **online booking system** for any business that takes appointments: plumbers, salons, clinics, tutors, consultants, and the agencies that run their websites. Each business gets a booking page where customers pick a service and a time. The owner manages the schedule, services, hours and customers from a simple dashboard.

It runs entirely on **Cloudflare** (Workers, D1, R2 and Email Sending), so there is no server to maintain, and a small business can usually run it within Cloudflare's free tier.

Don't want to host it yourself? Use the hosted version at **[opensourcecalendar.com](https://opensourcecalendar.com)**: a free plan, plus Pro, Teams and White-label plans with a 30-day trial.

## Features

- **Online booking page** that works well on phones, with your logo, colors and a choice of page styles.
- **No double bookings.** Every booking is checked against open times when it is saved.
- **Self-service changes.** Each confirmation email has a private link to reschedule or cancel.
- **Email confirmations and reminders** with a calendar (.ics) file, shown in the customer's own time zone.
- **Two-way Google Calendar sync.** Bookings appear in the owner's Google Calendar, and busy Google events block those times.
- **Services, hours, breaks, days off and time blocks**, with buffers and booking-window rules.
- **Teams and clients:** share bookings between your team with round robin, and run separate booking pages for client businesses. Team members and clients can each have a sign-in of their own.
- **Customer records** with notes, text-message consent records and "delete my data" requests.
- **Share anywhere:** a link, a QR code, or embedded on your own website.
- **MCP server built in:** AI assistants and phone agents can find times, book, move and cancel appointments. Connect Claude or ChatGPT by signing in and clicking Allow, or give an agent a key. See [docs/mcp.md](docs/mcp.md).
- **Built for developers:** a REST API, API keys per app and signed webhooks, so it can power the booking feature in your own product.
- **Bot protection** with Cloudflare Turnstile and limits that stop the booking form being used to spam people.

## Screenshots

**What your customers see** (on a phone): pick a service, add their details, get a confirmation, and change or cancel later.

<p align="center">
  <img src="public/screenshots/customer-service.png" width="190" alt="Choosing a service">
  <img src="public/screenshots/customer-details.png" width="190" alt="Entering name and phone">
  <img src="public/screenshots/customer-confirmed.png" width="190" alt="The booking confirmation">
  <img src="public/screenshots/customer-manage.png" width="190" alt="The page to reschedule or cancel">
</p>

**What you see:** services, customers, branding with a live preview, and your link and embed code.

| Services | Customers |
| --- | --- |
| <img src="public/screenshots/owner-services.png" alt="The services list"> | <img src="public/screenshots/owner-customers.png" alt="The customer list"> |
| **Branding** | **Share & promote** |
| <img src="public/screenshots/owner-branding.png" alt="Branding settings with a live preview"> | <img src="public/screenshots/owner-share.png" alt="Booking link and website embed code"> |

## Quick start

### One click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/OpenSourceCalendar/opensourcecalendar)

The button copies this repository into your own GitHub or GitLab account, creates the database and the image store on your Cloudflare account, and puts your calendar online. Nothing to install.

1. Click the button and sign in to Cloudflare (a free account works) and to GitHub or GitLab.
2. Fill in the three boxes it shows: two long random values and the password you will sign in with. Each box says what to type. Leave **Protect with Cloudflare Access** off, or your customers can't open the booking page.
3. Start the deploy. A few minutes later your calendar is at `https://<your-worker>.workers.dev`.
4. Open `/admin` there, sign in with your password, and follow **Set up your calendar**. Your booking page is then at `/book/<your-name>`.

If the deploy doesn't start:

- **It can't create the Git repository:** you may already have one called `open-source-calendar`. Type a different name in that box.
- **"Bucket was deleted":** an earlier try failed and was cleaned up. Wait a minute, open the button again in a new tab and retry.
- **You end up on a GitHub settings page:** your GitHub account is probably connected to a different Cloudflare account. Sign in to that Cloudflare account, or use GitLab.

Cloudflare usually asks for a payment card the first time an account turns on its file storage (R2), even though a small business stays inside the free allowance. To update later, bring the new code into your copy of the repository and push it; Cloudflare deploys every push:

```bash
git pull https://github.com/OpenSourceCalendar/opensourcecalendar.git main
git push
```

If git reports a conflict in `wrangler.toml`, keep your own `database_id` and names, and take everything else from the new version.

### On your own server

Rather use a VPS (Hetzner, DigitalOcean and so on)? Run it with Docker: the database is built in, and one command starts it. See [docs/self-host-docker.md](docs/self-host-docker.md).

### By hand

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and [Node.js](https://nodejs.org/) 22.12 or newer.

**Prefer to let an AI do it?** See [Set up with AI](docs/self-host-with-ai.md): an AI coding tool such as Claude Code runs these steps for you.

```bash
git clone https://github.com/OpenSourceCalendar/opensourcecalendar.git
cd opensourcecalendar
npm install
npx wrangler login
```

1. **Create the database and the image store:**
   ```bash
   npx wrangler d1 create booking-calendar
   npx wrangler r2 bucket create booking-calendar-images
   ```
   Copy the `database_id` that the first command prints into `wrangler.toml`.
2. **Deploy:** `npm run deploy`. It builds the app, creates the tables and puts it online.
3. **Set three secrets.** Each command asks you to type a value. Use a long random string for the first two, for example from `openssl rand -base64 32`:
   ```bash
   npx wrangler secret put MANAGE_SECRET    # signs customers' manage links
   npx wrangler secret put SESSION_SECRET   # signs owner sign-ins
   npx wrangler secret put OWNER_PASSWORD   # the password you sign in with
   ```
4. Open `https://<your-worker>.workers.dev/admin`, sign in with your password, and follow **Set up your calendar**. Your booking page is then at `/book/<your-name>`.

### Optional extras

- **Emails:** add your domain to [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/), then set the `EMAIL_FROM` secret (for example `bookings@yourdomain.com`). Turn on Turnstile at the same time (`TURNSTILE_SITE_KEY` in `wrangler.toml` and the `TURNSTILE_SECRET` secret).
  - On the Workers **Free** plan, Cloudflare Email Sending only delivers to addresses you have verified in your own account, so customers get no emails. Two ways to email customers: the Workers Paid plan ($5 a month, 3,000 emails included), or [Resend](https://resend.com)'s free plan (100 emails a day, 3,000 a month): verify your domain in Resend, then set the `RESEND_API_KEY` secret and keep `EMAIL_FROM` on that domain. With `RESEND_API_KEY` set, every email goes through Resend.
- **Your own domain:** add a `routes` entry with `custom_domain = true` in `wrangler.toml`, and set `PUBLIC_URL` to it.
- **Google Calendar sync:** follow [docs/google-calendar-setup.md](docs/google-calendar-setup.md) (about 10 minutes).
- **Sign-ins for your team and clients:** follow [docs/self-host-accounts.md](docs/self-host-accounts.md). Needs a domain and email. The Workers Paid plan ($5 a month) is recommended.
- **Use it inside your own app:** create an API key with the `SETUP_TOKEN` secret, then see [docs/webhooks.md](docs/webhooks.md) and the routes in `src/worker/routes/`.

Every setting is described in the comments in `wrangler.toml`.

## Tech stack

| Part | Built with |
|---|---|
| Server | Cloudflare Workers, [Hono](https://hono.dev/), TypeScript |
| Database | Cloudflare D1 (SQLite), plain SQL migrations in `migrations/` |
| Images | Cloudflare R2 |
| Email | Cloudflare Email Sending |
| Booking page and owner dashboard | React and Vite |
| Tests | Vitest running inside workerd (`npm test`) |

## Development

```bash
cp .dev.vars.example .dev.vars   # then put any text after each "=", and add the line SETUP_TOKEN=dev-setup-token
npx wrangler d1 migrations apply booking-calendar --local
npm run dev        # http://localhost:5173
npm run seed       # in a second terminal: creates a demo calendar
npm test
npm run typecheck
```

## Contributing

Issues and pull requests are welcome. Please add a test for any change to booking rules, and run `npm test` and `npm run typecheck` before opening a pull request.

## License

[Apache License 2.0](LICENSE). You can use, change, host and sell it for free, in open or closed projects, as long as you keep the licence and copyright notices.

Copyright 2026 Open Source Calendar.
