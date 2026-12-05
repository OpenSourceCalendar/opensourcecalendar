---
name: self-host
description: Set up a self-hosted Open Source Calendar on the person's own Cloudflare account, start to finish. Use when someone asks to install, set up, self-host or deploy this booking calendar.
---

# Set up a self-hosted Open Source Calendar

You are setting up this booking calendar for someone on their own Cloudflare account. At the end they have a
working booking page and can sign in to manage it. Run the commands yourself, from the repository's top folder.
Ask the person only for the things marked **The person does this**.

## Rules

- Never print, echo, `cat` or open a secret, a password or anything in `.secrets/`. Never ask for one in the chat.
- Never type the person's Cloudflare password, and never click **Allow** for them.
- If a command fails, stop, say what happened in plain words and what to do. Don't work around it.
  The table at the end covers the usual cases.
- Every step is safe to run twice. Check what is already done and skip it.
- Edit only `wrangler.toml`. Don't edit any other file in the repository. (`npm ci`, the build and the secrets
  script create `node_modules/`, `dist/` and `.secrets/`; that is expected.)
- Never run a command that needs a typed answer; the steps below avoid them. If a command sits waiting for an
  answer anyway, stop it and run it again with the environment variable `CI` set to `1`.
- Run one command at a time, not joined with `&&`. On Windows use `npx.cmd` and `npm.cmd` in place of `npx` and `npm`.
- `npx wrangler whoami` shows the person's email and account id. That's expected; don't repeat them back.

## 0. Ask one question

"Have you set up a Cloudflare Worker before, or should I explain each step as we go?"

- Explain: say in one plain sentence what each step does before you run it, and what happened after.
- Done it before: one short line per step.

The steps are the same either way.

## 1. Check the folder and Node.js

- `package.json` has `"name": "booking-calendar"`, and `wrangler.toml` contains `database_id`. If not, you are in
  the wrong folder: stop.
- `node -v` must be **22.12 or newer**. If it is older or missing, send the person to https://nodejs.org to
  install the current LTS version, and stop until that's done.
- `npm ci`
- Tell the person once: "I'll change one settings file, `wrangler.toml`, with your own database id. To update
  later, ask me to update it."

## 2. Sign in to Cloudflare

- No Cloudflare account yet? **The person does this:** sign up (free) at https://dash.cloudflare.com/sign-up, and
  click the link in the email Cloudflare sends to confirm their address. Cloudflare won't deploy for an unconfirmed
  address.
- Run `npx wrangler whoami`. If it shows an account, skip the login.
- Otherwise run `npx wrangler login` with a long timeout (5 minutes) or in the background: it waits for the person.
  **The person does this:** in the browser page that opens, click **Allow**. If no page opens, give them the
  address the command printed. Then `npx wrangler whoami` again.
- If `whoami` lists more than one account, ask which one to use. Add this line near the top of `wrangler.toml`,
  under `name = ...`: `account_id = "<that account's id>"`. An account id is not a secret.

## 3. Image store (R2)

- `npx wrangler r2 bucket list`
- If it fails because R2 isn't enabled: **The person does this:** open https://dash.cloudflare.com → **R2** and
  turn it on. Tell them plainly: Cloudflare usually asks for a payment card here, even though a small business
  stays inside the free allowance. Then run the list again.
- If the list doesn't show `booking-calendar-images`: `npx wrangler r2 bucket create booking-calendar-images`

## 4. Database (D1)

- `npx wrangler d1 list --json`
- No database named `booking-calendar`: `npx wrangler d1 create booking-calendar`, then run the list again
  to read its `uuid`. Don't pass `--update-config`.
- A `booking-calendar` database is already there and `wrangler.toml` still says `REPLACE_WITH_YOUR_DATABASE_ID`:
  you didn't make it in this run. Ask the person whether to use it before going on.
- Put the `uuid` in `wrangler.toml` in place of `REPLACE_WITH_YOUR_DATABASE_ID`. Check the file has exactly one
  `[[d1_databases]]` block and the placeholder is gone.
- If you are reusing a database, tell the person whether it already holds data:
  `npx wrangler d1 execute DB --remote --json -c wrangler.toml --command "select count(*) as tables from sqlite_master where type='table' and name not like '_cf_%'"`
  (0 means empty).

## 5. Create the tables

`npx wrangler d1 migrations apply DB --remote -c wrangler.toml`

(`-c wrangler.toml` makes wrangler read your settings file, not an older built copy.) Running it again later is fine: it only applies what is new.

## 6. Put it online

- `npm run deploy` (this builds the app, then deploys it).
- If it fails because the account has no `workers.dev` subdomain yet (new accounts): **The person does this:**
  open https://dash.cloudflare.com → **Workers & Pages** once, which creates it. Then run the deploy again.
- The output shows the address, like `https://open-source-calendar.<something>.workers.dev`. Call it ADDRESS.
- Fetch `ADDRESS/health` (with your web-fetch tool, or `node -e "fetch('ADDRESS/health').then(r=>r.text()).then(console.log)"`).
  It should return `{"ok":true}`. On a new account it can take a while: try again every 15 seconds for up to
  5 minutes.

Nobody can sign in yet, and that is safe: sign-in stays off until the password exists (next step).

## 7. Secrets and the sign-in password

Ask: "Shall I make a strong sign-in password and save it in a file for you (recommended), or do you want to choose
your own?"

- **Make one:** `node scripts/self-host-secrets.mjs`
  It sets `MANAGE_SECRET`, `SESSION_SECRET` and `OWNER_PASSWORD`, shows no values, and prints where it saved the
  password (`.secrets/owner-password.txt`). Tell the person that path. Tell them to copy the password into their
  password manager and then delete the file. Do not open the file yourself. It is in a hidden folder, so give them
  the command to open it in their own terminal window, from this folder: `open -e .secrets/owner-password.txt` (Mac),
  `notepad .secrets\owner-password.txt` (Windows), `cat .secrets/owner-password.txt` (Linux).
- **Their own:** `node scripts/self-host-secrets.mjs --own-password`, then **the person does this** in their own
  terminal window (not through you), from this folder: `npx wrangler secret put OWNER_PASSWORD`, and types a long
  password when asked.

The script's output must include a line starting `Set:` or `Already there`. If it prints neither, stop: nothing
was set. It never replaces a secret that already exists, so running it again is safe. Secrets work at once; no
second deploy is needed.

## 8. First calendar

**The person does this:** open `ADDRESS/admin`, sign in with the password, and fill in **Set up your calendar**:

- **Business name**: shown at the top of the booking page.
- **Booking link**: the last part of the booking page's address, e.g. `smith-plumbing`.
- **Time zone**: the business's own time zone.
- **Your email (optional)**: where notices about new bookings would go.

Then point them to **Services** (what people can book and how long it takes) and **Hours** (when they work).
The person always signs in themselves. You may fill in the form after that, only if they ask and you have a
browser tool.

## 9. Finish

Tell the person:

- Their booking page is `ADDRESS/book/<booking link>`. Suggest they make one test booking. (`ADDRESS` on its own
  shows a plain page telling customers to use the booking link; that is normal.)
- Customers can book now, but **no emails are sent yet**. Confirmation and reminder emails need a domain of their
  own on Cloudflare: see "Optional extras" in `README.md`.
- Google Calendar sync has its own guide: `docs/google-calendar-setup.md`.

Offer to help with either one next.

## If something fails

| What you see | What to do |
|---|---|
| `node -v` is below 22.12 | The person installs the current LTS from nodejs.org. Stop until then. |
| "Not logged in" / authentication error | Step 2 again. |
| Deploy says the email address isn't verified | The person clicks the link in Cloudflare's email (step 2). |
| "More than one account available" | Add `account_id` to `wrangler.toml` (step 2). |
| R2 "not enabled" / "please enable R2" | The person turns on R2 in the dashboard (step 3). |
| Deploy asks to register a `workers.dev` subdomain, or fails mentioning it | The person opens Workers & Pages once (step 6). |
| Deploy or migrations mention `REPLACE_WITH_YOUR_DATABASE_ID` or an invalid database id | Step 4: the id isn't in `wrangler.toml` yet. |
| `ADDRESS/health` still not ok after 5 minutes | Show the person the deploy output and stop. |
| `self-host-secrets.mjs` says the worker wasn't found | Step 6 hasn't succeeded yet. Deploy first. |

## Updating later

When the person asks to update: `git stash`, `git pull`, `git stash pop` (if it reports a conflict in
`wrangler.toml`, keep their `database_id` and `account_id` and take everything else from the new version), then
`npm ci`, `npx wrangler d1 migrations apply DB --remote -c wrangler.toml`, `npm run deploy`.
