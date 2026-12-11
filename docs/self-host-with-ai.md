# Set up Open Source Calendar with AI

You can have an AI coding tool, such as Claude Code, set up your own copy of Open Source Calendar for you. It
runs the commands and explains each step. You do a few clicks that only you should do.

Would you rather not host anything? Use the hosted version at [opensourcecalendar.com](https://opensourcecalendar.com).

## What you get

Your own booking page on your own Cloudflare account, at an address like
`https://open-source-calendar.your-name.workers.dev/book/your-business`, and a private page where you manage
services, hours, customers and your schedule.

## What you need

- A computer (Mac, Windows or Linux).
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up). After signing up, click the link in the email
  Cloudflare sends you to confirm your address, before you start.
  One thing to know: the calendar stores logos and photos in Cloudflare's file storage (R2). Cloudflare usually
  asks for a payment card when you turn R2 on, even though a small business stays inside the free allowance.
- [Node.js](https://nodejs.org/) 22.12 or newer (the "LTS" download).
- [Git](https://git-scm.com/downloads).
- An AI coding tool that can run commands on your computer, such as [Claude Code](https://claude.com/claude-code).

## What it costs

Nothing for most small businesses. Open Source Calendar is free, and Cloudflare's free plan covers a typical
single business: the app, the database and the image storage. Cloudflare may ask for a card to turn on image
storage (see above). You only pay Cloudflare if you grow past its free limits, and a domain of your own (needed for
emails) is a yearly cost of its own.

## Steps

1. Get the code. In a terminal:
   ```bash
   git clone https://github.com/OpenSourceCalendar/opensourcecalendar.git
   cd opensourcecalendar
   ```
2. Start your AI tool in that folder (for Claude Code, type `claude`).
3. Paste this:
   ```
   Read skills/self-host/SKILL.md and set up Open Source Calendar for me.
   ```

It takes about 15 minutes. The AI first asks whether you want each step explained or just done.

## What the AI will ask you to do yourself

- **Confirm your email address** with Cloudflare (click the link in the email it sends you), if the account is new.
- **Click Allow** on a Cloudflare page, so the AI's commands can work in your account. Be at your browser when the
  AI starts this step: the page only waits about two minutes. Check that it shows the Cloudflare account you mean
  to use before you click.
- **Turn on R2** in the Cloudflare dashboard, if your account hasn't used it before.
- **Open "Workers & Pages" once** in the Cloudflare dashboard, if your account is brand new. You don't have to do
  anything on that page.
- **Sign in and fill in four boxes:** your business name, the name for your booking link, your time zone and your
  email.

The AI should never ask for a password in the chat. If it does, don't give it one.

## Your password

By default the AI has a script make a strong sign-in password and save it in a file on your computer,
`.secrets/owner-password.txt` inside the folder. The password is never shown to the AI. Copy it into your password
manager, then delete the file.

This is the password for your calendar's sign-in page. It is not your Cloudflare password.

You can choose your own password instead. Tell the AI, and it will give you one command to run yourself.

## What works right away, and what needs more setup

- **Works right away:** your booking page, booking with no double bookings, your schedule, customers, services and
  hours.
- **Emails** (confirmations and reminders) need a domain of your own on Cloudflare. See "Optional extras" in the
  [README](../README.md#optional-extras).
- **Google Calendar sync** has its own guide: [Google Calendar setup](google-calendar-setup.md).
- **Sign-ins for your team and clients** need a domain and email. Cloudflare's Workers Paid plan ($5 a month) is recommended.
  See [Sign-ins for your team and clients](self-host-accounts.md). Your team and clients work without them: you
  manage their calendars with your own password.

Ask the AI to help with any of these.

## Updating later

Start your AI tool in the folder and paste:

```
Read skills/self-host/SKILL.md and update my Open Source Calendar to the newest version.
```
