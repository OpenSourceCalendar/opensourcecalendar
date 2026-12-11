# Sign-ins for your team and clients (self-hosted)

On a copy you host yourself, you sign in at `/admin` with your owner password. That is enough for almost
everything. This guide is for the one thing it doesn't cover: giving other people a sign-in of their own.

## What you get with the owner password alone

Every feature, with nothing to pay us:

- Your booking page, services, hours, customers, branding and Google Calendar sync. Emails once you set them up
  (see "Optional extras" in the [README](../README.md#optional-extras)).
- **Team:** add people and share bookings between them with round robin. They don't sign in; you manage their
  calendars.
- **Clients:** add client businesses, each with its own booking page and calendar. You open each one from the
  Clients page. There is no plan to buy and no limit on how many.
- **AI apps:** connect Claude or ChatGPT with your owner password, or make keys on the Settings page (see
  [mcp.md](mcp.md)).

The one thing missing: team members and clients can't sign in themselves. For that, turn on accounts.

## What accounts cost

- **The owner password set-up runs on Cloudflare's free plan.**
- **Sign-ins for other people: we recommend the Workers Paid plan ($5 a month).** Passwords are checked with
  Argon2id, which takes about 70 ms of CPU time, and Cloudflare's free plan has a limit of 10 ms a request. In our
  test on a free account (December 2026) password sign-ins worked, but Cloudflare may stop requests that go over
  the limit, so don't rely on the free plan for a busy team.
- **They also need email**, which needs a domain of your own on Cloudflare (a yearly cost from your registrar).
  On the Workers Paid plan, Cloudflare Email Sending can email anyone. On the free plan, use
  [Resend](https://resend.com)'s free plan.

## Turn accounts on

Every setting below is described in the comments in `wrangler.toml`. Secrets are set with
`npx wrangler secret put NAME`, which asks you to type or paste the value.

1. **Move to the Workers Paid plan** in the Cloudflare dashboard (recommended, see above).
2. **Use your own domain.** Add the domain to Cloudflare, then add a route in `wrangler.toml`:
   ```toml
   routes = [{ pattern = "book.example.com", custom_domain = true }]
   ```
3. **Set `PUBLIC_URL`** under `[vars]` in `wrangler.toml` to that address:
   ```toml
   PUBLIC_URL = "https://book.example.com"
   ```
   Every link in a sign-in email is built from it, and the sign-in pages move to it.
4. **Set up email.** Add your domain to
   [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/), then set the `EMAIL_FROM` secret
   (for example `bookings@example.com`). To use Resend instead, verify the domain in Resend and also set the
   `RESEND_API_KEY` secret. Turn on Turnstile at the same time: `TURNSTILE_SITE_KEY` in `wrangler.toml` and the
   `TURNSTILE_SECRET` secret.
5. **Set the `PASSWORD_PEPPER` secret.** Make a long random value, for example with `openssl rand -base64 32`.
   **Save a copy in your password manager before you set it.** Every stored password is checked with it: if it
   is lost or changed, every password stops working and people have to set new ones.
   ```bash
   npx wrangler secret put PASSWORD_PEPPER
   ```
6. **Set `SIGNUP`** under `[vars]` in `wrangler.toml`:
   ```toml
   SIGNUP = "invite"
   ```
   With `"invite"`, nobody can make an account without an invite from you.
7. **Deploy:** `npm run deploy`.

You still sign in at `/admin` with your owner password. The signed-out `/admin` page now also shows "Team member
or client? Log in here", which goes to `/login`.

If you set up Google Calendar sync ([google-calendar-setup.md](google-calendar-setup.md)), the sign-in pages also
offer Google. Add `https://book.example.com/api/account/google/callback` (your `PUBLIC_URL` plus
`/api/account/google/callback`) to the client's authorized redirect URIs in Google Cloud.

## Give a team member a sign-in

1. Open **Team** and add the person, or pick someone already there.
2. Click **Send sign-in** and enter their email address.
3. They click the link in the email and choose a password (or Google, if it is set up).
4. From then on they sign in at `/login/<their booking link>`. They see their own calendar, and nothing of yours.

A team member's sign-in can connect an AI app to their own calendar.

## Give a client a sign-in

1. Open **Clients** and click **Add client**, or pick a client already there.
2. Click **Send invite** and enter their email address.
3. They click the link in the email and choose a password (or Google, if it is set up).
4. From then on they sign in at `/login/<their booking link>`. They see their own calendar, and nothing of yours
   or of your other clients.

A client's sign-in can't connect an AI app. Make them a key from Settings instead.

## Other businesses with accounts of their own

Each account is a business of its own: its own calendar, team and clients. It can't see yours.

**By invite.** Set the `SETUP_TOKEN` secret, then ask for an invite link (one use, 14 days):

```bash
curl -X POST https://book.example.com/api/setup/invites \
  -H "Authorization: Bearer YOUR_SETUP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"note":"For Jo"}'
```

It answers with a `url` to send to the person. They open it and make their account.

**Open sign-up.** With `SIGNUP = "open"`, anyone can make an account at `/signup`, and the front page shows
"Create an account". Each new account gets its own calendar and every feature. This is what lets someone create
an account from an AI app's Allow page.

**Anyone on the internet can then make an account on your copy**, and use your Cloudflare plan and your email
sending. Turn on Turnstile before you open sign-up. Up to 100 new accounts can be made a day.

## Things to know

- **After you update an older copy, sign in once more.** Owner sign-ins made before the update stop working.
  Your next sign-in moves your calendars, keys and connected AI apps over to the new sign-in. Nothing is lost, and
  your keys and connected apps keep working throughout.
- **`wrangler.toml` needs nothing new** for these pages. `/login`, `/signup` and `/invite` are pages of the app,
  and their requests go through `/api/*`, which the worker already answers.
- **Changing `OWNER_PASSWORD`** doesn't sign out sessions already open (they end within 12 hours) or disconnect
  AI apps. **Sign out of all devices** on the Account page does both.
- **AI apps for the owner:** with accounts on, an AI app's Allow page shows the account sign-ins. Click
  "Owner? Sign in with your password" there to connect your own calendar.
- **One owner per copy** signs in with the owner password. Everyone else signs in with an account.
- **Sign-in emails and pages name the product,** "Open Source Calendar". A person's own sign-in page,
  `/login/<booking link>`, shows that calendar's business name and logo instead.
- **No billing.** Leave the Stripe settings unset. Plans, prices and trials don't apply to your copy.
