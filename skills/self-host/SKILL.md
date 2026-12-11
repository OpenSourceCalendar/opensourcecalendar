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
- `npx wrangler whoami` shows the person's email and account id. That's expected.
- Ignore these; they are normal: the "update available" notice on every wrangler command (don't update wrangler);
  the "vulnerabilities" and "deprecated" lines after `npm ci` (never run `npm audit fix`); the settings snippets
  that `r2 bucket create` and `d1 create` print (never paste them: `wrangler.toml` already has the right blocks).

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
  address. If they use more than one browser window or Cloudflare account, the email link must be opened in the
  window where the new account is signed in (copy the link and paste it there).
- Run `npx wrangler whoami`. If it shows an account, tell the person which email it is and ask "Is this the
  Cloudflare account you want to use?" If yes, skip the login.
- Otherwise sign in. Wrangler's login only waits **about 2 minutes**, so get the person ready first:
  1. Tell them: "A Cloudflare page will open in your browser. Make sure it shows the account you want, then click
     **Allow**. Tell me when you're at your browser and ready." Wait for their answer.
  2. Run `npx wrangler login` in the background (it waits for the click). It prints
     "Opening a link in your default browser:" and a long address whether or not a page opened.
  3. **The person does this:** click **Allow** on that page. It must be a browser on this same computer. If no page
     opened, or it opened in a window signed in to a different account, give them the printed address, complete
     and unchanged, to paste into the right window. Send it straight away: the 2 minutes are already running.
  4. Run `npx wrangler whoami`. Tell the person the email it shows and ask them to confirm it's the right account.
     (The email and the account table are at the top of the output; a long list of permissions follows.)
- If the login fails ("Consent denied", "Timed out waiting for authorization code", "doesn't match the one sent",
  or the browser says "Wrangler login failed"): make sure no earlier `wrangler login` is still running (stop it if
  so), ask the person to close any leftover Cloudflare approval tabs, and start again from 1. Every attempt has a
  new address; old ones stop working. Ignore wrangler's suggestion to use an API token.
- If `whoami` lists more than one account, ask which one to use. Add this line near the top of `wrangler.toml`,
  under `name = ...`: `account_id = "<that account's id>"`. An account id is not a secret.

## 3. Image store (R2)

- `npx wrangler r2 bucket list` (if it prints only "Listing buckets...", R2 is on and there are no buckets yet).
- If it fails because R2 isn't enabled: **The person does this:** open https://dash.cloudflare.com → **R2** and
  turn it on. Tell them plainly: Cloudflare usually asks for a payment card here, even though a small business
  stays inside the free allowance. Then run the list again.
- If the list doesn't show `booking-calendar-images`: `npx wrangler r2 bucket create booking-calendar-images`

## 4. Database (D1)

- `npx wrangler d1 list --json`
- No database named `booking-calendar`: `npx wrangler d1 create booking-calendar`. Don't pass `--update-config`.
  It prints the new `database_id` (the list shows the same value as `uuid`). Copy only the id, not the block it
  prints.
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

- `npm run deploy` (this builds the app, applies any new database changes, then deploys it). The output is long; the result is in the last lines.
- If it fails with "You need to register a workers.dev subdomain" (new accounts): **The person does this:**
  open https://dash.cloudflare.com → **Workers & Pages** once. That creates the subdomain, even though the page
  just shows a list and asks nothing. Then run the deploy again. ("Uploaded open-source-calendar" before the error
  is normal.)
- A yellow warning about `preview_urls` on a successful deploy is harmless.
- The output shows the address, like `https://open-source-calendar.<something>.workers.dev`. Call it ADDRESS.
- Check it answers: `node -e "fetch('ADDRESS/health').then(r=>r.text()).then(console.log).catch(e=>console.log('not yet:',e.cause?.code||e.message))"`
  It should print `{"ok":true}`. On a new account the first tries fail with a certificate (SSL/TLS) error for
  about a minute; that is normal. Try again every 15 seconds for up to 5 minutes.

Nobody can sign in yet, and that is safe: sign-in stays off until the password exists (next step).

## 7. Secrets and the sign-in password

Ask: "Shall I make a strong sign-in password and save it in a file for you (recommended), or do you want to choose
your own?"

- **Make one:** `node scripts/self-host-secrets.mjs`
  It sets `MANAGE_SECRET`, `SESSION_SECRET` and `OWNER_PASSWORD`, shows no values, and prints where it saved the
  password (`.secrets/owner-password.txt`). Tell the person that path. Tell them to copy the password into their
  password manager and then delete the file. Do not open the file yourself. It is in a hidden folder, so give them
  a command to open it, to run in their own terminal window (not through you), with the full path the script
  printed: `open -e "<path>"` (Mac), `notepad "<path>"` (Windows), `cat "<path>"` (Linux). The file has no line
  break at the end, so with `cat` their prompt appears right after the 24 characters.
- **Their own:** `node scripts/self-host-secrets.mjs --own-password`, then **the person does this** in their own
  terminal window (not through you), from this folder: `npx wrangler secret put OWNER_PASSWORD`, and types a long
  password when asked.

The script's output must include a line starting `Set:` or `Already there`. If it prints neither, stop: nothing
was set. It never replaces a secret that already exists, so running it again is safe. Secrets work at once; no
second deploy is needed.

## 8. First calendar

**The person does this:** open `ADDRESS/admin`, sign in, and fill in **Set up your calendar**. Tell them the
password box wants the new password from step 7, not their Cloudflare password.

- **Business name**: shown at the top of the booking page.
- **Booking link**: the last part of the booking page's address, e.g. `smith-plumbing`.
- **Time zone**: the business's own time zone.
- **Your email (optional)**: where notices about new bookings will go once email is set up. Until then nothing
  is sent.

The new calendar starts with standard hours (Monday to Friday, 9:00 to 17:00) and one service (a 30-minute phone
"Consultation"). Point them to **Services** (what people can book and how long it takes) and **Hours** (when they
work) to change both to fit their business. When they say it's done, ask which **Booking link** they chose (you need
it for the next step) and whether they changed the service and hours; otherwise customers book a 30-minute
consultation on weekdays. The person always signs in themselves. You may fill in the form after that, only if they ask and you have a
browser tool.

## 9. Finish

First check the booking page exists:
`node -e "fetch('ADDRESS/api/public/<booking link>').then(r=>console.log(r.status))"` should print 200. A 404 means the link name is
different from what the person told you; ask again.

Tell the person:

- Their booking page is `ADDRESS/book/<booking link>`. Suggest they make one test booking, if they haven't already. (`ADDRESS` on its own
  shows a plain page telling customers to use the booking link; that is normal.)
- Customers can book now, but **no emails are sent yet**. Confirmation and reminder emails need a domain of their
  own on Cloudflare: see "Optional extras" in `README.md`.
- Google Calendar sync has its own guide: `docs/google-calendar-setup.md`.

- If they haven't yet: put the password in a password manager and delete `.secrets/owner-password.txt`.
- The Cloudflare dashboard can show "No URLs enabled" for the worker until its page is refreshed. The address
  above is the real one.

- Team members and clients can each have a sign-in of their own. That needs a domain and email, and the Workers
  Paid plan ($5 a month) is recommended: see `docs/self-host-accounts.md`. Without it, the owner password does everything else.

Offer to help with email, Google Calendar or sign-ins for their team or clients next.

## If something fails

| What you see | What to do |
|---|---|
| `node -v` is below 22.12 | The person installs the current LTS from nodejs.org. Stop until then. |
| "Not logged in" / authentication error | Step 2 again. |
| Login: "Consent denied", "Timed out waiting for authorization code", "doesn't match the one sent", or "port is already in use" | Stop any `wrangler login` still running, then step 2 again with the person ready first. |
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

Tell the person that after updating an older copy, `ADDRESS/admin` asks for their password once more. That is
expected: they sign in with the same password, and that sign-in moves their calendars, keys and connected AI apps
over. Nothing is lost. The update needs nothing new in `run_worker_first`.

If your `wrangler.toml` predates the MCP or its sign-in, make sure `run_worker_first` lists `"/mcp", "/mcp/*"`,
`"/.well-known/*"`, `"/oauth/register"`, `"/oauth/token"` and `"/oauth/revoke"`, or those addresses will show the app's
page instead of answering.
