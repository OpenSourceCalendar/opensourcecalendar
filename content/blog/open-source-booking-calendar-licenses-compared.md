---
slug: open-source-booking-calendar-licenses-compared
title: Open-Source Booking Calendar Licenses Compared (2026)
seo_title: Open-Source Booking Calendar Licenses Compared (2026)
excerpt: Apache 2.0, MIT, MPL, GPL and AGPL give you very different rights. Here is which license each open-source booking calendar uses, what happened to Cal.com, and which ones an agency can rebrand and keep private.
category: Licensing
published: 2026-12-06T02:00:00Z
updated: 2026-12-06
---

"Open source" means you can read the code. The license decides what you can do with it: change it, rebrand it, host it for clients, or build a product on top of it.

Open-source booking calendars use five different licenses, and one of the best-known projects changed its license twice. This is what each one allows. It is a summary, not legal advice.

## Which license each calendar uses

| Calendar | License | If you change it and host it for clients |
| :--- | :--- | :--- |
| **[Open Source Calendar](https://github.com/OpenSourceCalendar/opensourcecalendar)** | **Apache 2.0** | Your changes stay yours. Nothing to publish. |
| [Cal.diy](https://github.com/calcom/cal.diy) (Cal.com's community edition) | MIT | Your changes stay yours. Its README recommends it for personal use only. |
| [Thunderbird Appointment](https://github.com/thunderbird/appointment) | MPL-2.0 | Nothing to publish while it runs on your own servers. |
| [Easy!Appointments](https://github.com/alextselegidis/easyappointments) | GPL-3.0 | Nothing to publish while it runs on your own servers. |
| [LibreBooking](https://github.com/LibreBooking/librebooking) | GPL-3.0 | Nothing to publish while it runs on your own servers. |
| [Tymeslot](https://github.com/Tymeslot/tymeslot) | AGPL-3.0 | You must offer your changed source code to everyone who uses it. |
| [Nextcloud Calendar](https://github.com/nextcloud/calendar) | AGPL-3.0 | You must offer your changed source code to everyone who uses it. |
| [Rallly](https://github.com/lukevella/rallly) (group polls) | AGPL-3.0 | You must offer your changed source code to everyone who uses it. |

Running any of these unchanged, for your own business, is allowed by every license here.

## The five licenses, shortest to strictest

**[MIT](https://opensource.org/license/mit).** Do anything you like. Keep the copyright notice in the code.

**[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0).** The same freedom as MIT, with two additions. Everyone who contributes code also grants you a license to any patents that cover it. And the license says in writing that the project's name and logo are not part of the deal.

**[MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/FAQ/).** If you give someone a copy, the files you changed stay open. New files you add can stay private.

**[GPL-3.0](https://www.gnu.org/licenses/gpl-3.0.html).** If you give someone a copy, the whole program and all your changes go with it under the GPL. Running a changed copy on your own server is not "giving someone a copy", so nothing has to be published.

**[AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html).** The GPL with that gap closed. Section 13 says that if you change the program and people use it over a network, you must offer them the source code of your version.

## Why agencies care about the AGPL

An agency rarely runs a booking calendar as it comes. It changes the look, adds a feature a client asked for, connects it to its own tools, and hosts the result for many clients.

With an AGPL calendar, every one of those clients, and every customer who books through them, is entitled to the source code of the agency's version. The custom work can't be kept private. That is why some companies refuse AGPL software outright: [Google's policy](https://opensource.google/documentation/reference/using/agpl-policy) bans it from company use altogether.

With GPL-3.0 the agency is fine as long as the calendar stays on the agency's servers. Installing a changed copy on a client's own server counts as giving them a copy, and the source goes with it.

With Apache 2.0 or MIT there is nothing to work out. Change it, rebrand it, host it or hand it over, and your changes stay yours.

## What happened to Cal.com

Cal.com is the reason many people ask about licenses in the first place.

- **Early 2021.** It launches as Calendso under MIT.
- **September 2021.** It [moves to AGPL-3.0](https://cal.com/blog/changing-to-agplv3-and-introducing-enterprise-edition) and adds an Enterprise Edition folder under a commercial license.
- **March 1, 2026.** Version 6.2.0, the last release under that arrangement.
- **April 14, 2026.** Cal.com [moves its product to a private repository](https://cal.com/blog/cal-com-goes-closed-source-why), saying AI tools make open code too easy to scan for security holes. The public repository becomes Cal.diy under MIT, with Teams, Organizations, Insights, Workflows and single sign-on removed.

Cal.diy's MIT license lets you do almost anything with it. Its [README](https://github.com/calcom/cal.diy) says it is "strictly recommended for personal, non-production use" and sends commercial users to the closed Cal.com.

Copies of version 6.2.0 are still online. The AGPL applies to them, the Enterprise Edition folders inside them were never open source, and Cal.com's own development now happens in private.

## Can a license be taken back?

No. A version released under Apache 2.0, MIT, GPL or AGPL stays under that license for good. What a project can change is the license of the versions that come next, and only if it owns all the code. That is what a contributor license agreement (CLA) is for: contributors hand the project the right to relicense their work later.

Open Source Calendar changed its own license in December 2026, from AGPL-3.0 to Apache 2.0, to remove the restrictions described above.

## The license doesn't cover the name

None of these licenses hands you the project's brand. Apache 2.0 says so in section 6. Tymeslot publishes a separate [trademark policy](https://github.com/Tymeslot/tymeslot/blob/main/TRADEMARK.md): fork the code freely, but give your version its own name and logo.

For a white-label product this costs nothing, because your own name is the point. You can build on Open Source Calendar and sell the result under your brand. You can't call it "Open Source Calendar".

## Questions people ask

### Which open-source booking calendar can I legally white-label?

Every license in this comparison lets you rebrand the software. The difference is what you owe afterwards. Under Apache 2.0 (Open Source Calendar) and MIT (Cal.diy) you owe nothing and your version can stay private. Under GPL-3.0 you must pass on the source when you give someone a copy. Under AGPL-3.0 you must offer the source of your changed version to everyone who uses it.

### Is Cal.com still open source in 2026?

No. Cal.com moved its product to a private repository on April 14, 2026. The public code is now Cal.diy, an MIT-licensed community edition without the team and enterprise features, recommended by its own README for personal, non-production use.

### What license was Cal.com before it went closed source?

AGPL-3.0, with an Enterprise Edition folder under a commercial license, from September 2021 until April 2026. Before that, as Calendso, it was MIT.

### What is the difference between AGPL-3.0 and Apache 2.0 for a self-hosted booking calendar?

If you run the calendar unchanged for your own business, very little. If you change it and other people use it, the AGPL requires you to offer them your source code and Apache 2.0 doesn't.

### Do I have to show a "powered by" badge?

No license here requires a visible badge. They require keeping the copyright and license notices in the code.

### What license does Open Source Calendar use?

[Apache 2.0](https://github.com/OpenSourceCalendar/opensourcecalendar/blob/main/LICENSE). You can use it, change it, host it and sell it, in open or closed projects, as long as you keep the license and copyright notices.
