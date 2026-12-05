---
slug: real-cost-self-hosting-open-source-booking-calendar
title: The Real Cost of Self-Hosting an Open-Source Booking Calendar (2026)
seo_title: Real Cost of Self-Hosting an Open-Source Booking Calendar
excerpt: Free software still needs somewhere to run. Here is what seven open-source booking calendars cost to host each month, and how Open Source Calendar runs on Cloudflare's free plan.
category: Self-hosting
published: 2026-12-05T08:00:00Z
updated: 2026-12-05
---

"Free and open source" tells you what the software costs. It doesn't tell you what it costs to keep running.

Most open-source booking calendars need a cloud server that is switched on all day and a database running beside it. That is usually about $5 to $48 a month, before backups and your own time. Open Source Calendar is built for Cloudflare instead of a server, so the hosting can be $0 a month, with a couple of catches we spell out below.

## What each one costs to host

Prices are for an always-on cloud server at mainstream providers in December 2026. They leave out your domain name and, for every calendar except ours, the email service you need for confirmations.

| Calendar | Built with | What it needs to run | Typical hosting cost |
| :--- | :--- | :--- | :--- |
| **Open Source Calendar** | Hono + React on Cloudflare Workers, D1 database | A Cloudflare account. No server. | **$0 a month** on the free plan, $5 a month on Workers Paid |
| [Cal.diy](https://github.com/calcom/cal.diy) (Cal.com's community edition) | Next.js, Prisma, PostgreSQL | A cloud server. People who run it say 2 CPUs and 4 GB of memory, with 8 GB recommended. | About $20 to $48 a month |
| [Easy!Appointments](https://github.com/alextselegidis/easyappointments) | PHP 8.2+, MySQL | A cloud server with Apache or Nginx | About $5 to $12 a month |
| [LibreBooking](https://github.com/LibreBooking/librebooking) | PHP 8.4+, MySQL or MariaDB | A cloud server | About $5 to $12 a month |
| [Tymeslot](https://github.com/Tymeslot/tymeslot) | Elixir, PostgreSQL, in one Docker container | A server that runs Docker, 500 MB of memory at least, 1 GB recommended | About $5 to $12 a month |
| [Nextcloud Calendar](https://docs.nextcloud.com/server/latest/user_manual/en/groupware/calendar.html) | PHP, MySQL or PostgreSQL, inside Nextcloud | A full Nextcloud server | $0 extra if you already run Nextcloud, about $12 to $24 a month if you don't |
| [Thunderbird Appointment](https://github.com/thunderbird/appointment) | Python, Vue, PostgreSQL, Redis, with Docker | A server that runs Docker | About $5 to $12 a month |

[Rallly](https://github.com/lukevella/rallly) often shows up in these lists too. It is a good tool, but it is for group polls ("which day suits everyone?"), not for customers booking an appointment with you.

### Where the server prices come from

| Server size | DigitalOcean | Akamai (Linode) | Hetzner |
| :--- | :--- | :--- | :--- |
| 1 GB of memory | $6 | $5 | about €5.49 |
| 4 GB of memory | $24 | $24 | about €16.99 |
| 8 GB of memory | $48 | $48 | about €30.49 |

## Why the others need a server

It comes down to how they are built, not what they charge.

A calendar like Easy!Appointments or LibreBooking is a PHP program with a MySQL database. Both have to be running for a customer to see your open times, so you rent a server that stays on at 3 a.m. when nobody is booking anything.

Cal.diy is the heaviest of the group. It is the community edition of Cal.com, MIT licensed, with the team, organization, workflow and single sign-on features removed. Its own README says it is "strictly recommended for personal, non-production use" and doesn't list hardware requirements. People who host it commonly report needing 2 CPUs and 4 GB of memory, and recommend 8 GB so that updates can build without running out. At cloud prices that is $20 to $48 a month.

Open Source Calendar has no server to rent. The pages are files on Cloudflare's network, the code runs on Cloudflare Workers only when someone makes a request, and the data sits in Cloudflare D1. When nobody is using your calendar, nothing is running and nothing is billed.

## What "$0 a month" really includes

Cloudflare's free plan is permanent. It is not a trial. It includes:

- 100,000 requests a day
- 5 million database rows read a day, and 100,000 written
- 5 GB of database storage
- 10 GB of file storage for logos and photos

That is far more than a solo business or a small shop will use for bookings.

Now the catches.

**Cloudflare asks for a card.** Logos and photos are stored in Cloudflare R2. Turning R2 on takes you through a checkout, and in our own setup runs on brand-new free accounts it asked for a payment card, even though the free amount is more than a booking calendar needs.

**Emails to customers need one more step.** On the free plan, Cloudflare's email service only delivers to addresses you have verified in your own account. That covers notices to you, but not confirmations and reminders to your customers. You have two ways around it:

- Use [Resend](https://resend.com). Its free plan allows 100 emails a day and 3,000 a month. Verify your domain there, add your Resend key to the calendar's settings, and every email goes through Resend. Hosting stays at $0.
- Move to Cloudflare's Workers Paid plan, $5 a month, which includes 3,000 emails a month to anyone.

**You need a domain name for email.** Either way, email has to come from a domain you own, which is about $10 to $15 a year. The other calendars need a domain and an email service too.

So the fair summary is: $0 a month to take bookings, $0 a month with customer emails if you use Resend's free plan, and $5 a month if you would rather keep everything at Cloudflare.

## The costs that aren't on the invoice

The monthly bill is only part of running a server. You also take on:

1. **Setup and security.** Installing the server, a firewall, a web server and certificates that renew.
2. **Backups.** Scheduling database backups and checking that they restore.
3. **Updates.** Operating system patches, PHP or Node upgrades, and rebuilding the app when a new version comes out.
4. **Downtime.** A booking link is how customers reach you. If the server runs out of memory during an update, they see an error instead of your calendar.

On Cloudflare there is no operating system to patch and no web server to configure. Updating is one deploy command.

## When another calendar is the better choice

- **You already run Nextcloud.** Its calendar has appointment booking built in, and it costs you nothing extra.
- **You are booking rooms or equipment.** LibreBooking is made for shared resources such as meeting rooms, labs and gear.
- **You want a long-established PHP app and already have a server.** Easy!Appointments has been around for years and is still actively developed.
- **You take payments at booking today.** Tymeslot includes optional paid bookings through Stripe.
- **You want Cal.com's interface for personal use and have the server for it.** Cal.diy gives you that.

If what you want is a booking page for a business, with reminders, Google Calendar sync and nothing to maintain, that is the job Open Source Calendar was built for. It is Apache 2.0 licensed, and the code is on [GitHub](https://github.com/OpenSourceCalendar/opensourcecalendar). If you would rather not host anything, there is a free hosted plan at [opensourcecalendar.com](https://opensourcecalendar.com).

## Questions people ask

### What is the cheapest open-source booking calendar to self-host?

Open Source Calendar can be hosted for $0 a month because it runs on Cloudflare's free plan instead of a rented server. The others in this comparison need an always-on server, which starts at about $5 a month and reaches $48 for the heaviest one.

### Can I self-host Cal.com for free?

The community edition, Cal.diy, is free to download, but it needs a server. People who host it report needing 2 CPUs and 4 GB of memory, with 8 GB recommended, which is about $20 to $48 a month in the cloud. It costs nothing only if you already own a machine that stays on.

### Is Cloudflare's free plan a trial that runs out?

No. It is a permanent free plan with daily limits. You pay $5 a month only if you choose Workers Paid for higher limits or for Cloudflare's email to any address.

### Do I need a credit card to host Open Source Calendar for free?

In practice, yes. Cloudflare asked for a card when we turned on R2 file storage on a new free account. Staying inside the free amounts costs nothing.

### Will my customers get confirmation emails on the free plan?

Yes, if you connect Resend's free plan, or pay Cloudflare $5 a month. With Cloudflare's free plan alone, emails only go to addresses you have verified in your own account.

### What is Open Source Calendar built with?

Hono for the server code, React and Vite for the pages, Cloudflare Workers to run it, Cloudflare D1 for the database and Cloudflare R2 for images.
