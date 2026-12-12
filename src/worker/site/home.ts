import { GITHUB_URL, page, SITE_NAME, SITE_ORIGIN } from "./layout";

const DEPLOY_URL = `https://deploy.workers.cloudflare.com/?url=${GITHUB_URL}`;
const DEMO_URL = "https://demo.opensourcecalendar.com";
const DOCKER_URL = `${GITHUB_URL}/blob/main/docs/self-host-docker.md`;

const GITHUB_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.5-1.1-1.1-1.4-1.1-1.4-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.4 1.1 3 .8.1-.6.3-1.1.6-1.3-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.7 1a9.4 9.4 0 0 1 5 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.3 4.7-4.6 5 .4.3.7.9.7 1.9V21c0 .3.2.6.7.5A10 10 0 0 0 12 2z"/></svg>`;
const TICK = `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="#0f766e" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const FEATURES: [string, string][] = [
  ["No double bookings", "Two people can never take the same time. Every booking is checked the moment it is saved."],
  ["Two-way Google Calendar", "Your Google events block those times, and new bookings appear in your Google Calendar."],
  ["Google Meet links", "Turn it on for a service and every booking gets its own Google Meet link, in the emails and on the calendar event."],
  ["Made for teams", "Share bookings across your team in turn, or let customers pick their person. Everyone gets their own sign-in and calendar."],
  ["Reminders that arrive", "Confirmation and reminder emails with a calendar file, shown in your customer’s own time zone."],
  ["Customers change it themselves", "Every email has a link to reschedule or cancel. No phone tag."],
  ["Your brand, your look", "Your logo and color, with a choice of page styles that match the buttons."],
  ["On your website", "Share a link or QR code, or put the booking page right on your own site."],
  ["On your phone", "Add your calendar to your home screen and open the PWA app, on iPhone or Android."],
  ["Privacy built in", "Customers can ask for their details to be deleted from their booking link."],
  ["Ready for AI assistants", "Add it to Claude, ChatGPT or another AI app, sign in and click Allow. Then set up and run your calendar by chat. Phone agents connect with a key. Built in on every plan, over MCP. <a href=\"/connect-ai\">How to connect</a>"],
  ["For developers", "A full API and signed webhooks to connect your own apps. Two MCP servers as well: an open one for customers’ AI assistants, and one with keys for your own agents, booking-only or full access."],
  ["Text reminders", "Coming soon as an add-on, on registered business numbers."],
];

/** Things the owner can say to Claude, each one tried with Claude in the MCP tests (staging and live, 2026-12-07/08). */
const CHAT: [string, string][] = [
  ["Add a 30-minute service called Estimate", "Added Estimate, 30 minutes."],
  ["Close us on Friday", "Friday is blocked. No one can book that day."],
  ["Book John for tomorrow at 10", "Booked John for 10:00 AM tomorrow, and emailed him."],
  ["What’s my booking link?", "Here it is: share it anywhere."],
];

const STEPS: [string, string][] = [
  ["Add your services and hours", "What people can book, how long it takes, and when you work."],
  ["Share your link", "Send it, print the QR code, or embed it on your website."],
  ["Get booked", "Customers pick a time; you and they get the emails, and it lands in your calendar."],
];

type Plan = { name: string; price: string; per: string; yearly: string; now: boolean; items: string[]; cta: string; href: string; hi: boolean };
const PLANS: Plan[] = [
  { name: "Self-hosted", price: "$0", per: "forever", yearly: "On Cloudflare or your own server", now: true, items: ["Every feature", "Unlimited calendars", "Your servers, your data"], cta: "Get it on GitHub", href: GITHUB_URL, hi: false },
  { name: "Free", price: "$0", per: "hosted", yearly: "", now: false, items: ["1 calendar", "No card needed", "All page styles", "Email confirmations", "“Powered by” footer"], cta: "Join the waitlist", href: "#waitlist", hi: false },
  { name: "Pro", price: "$10", per: "/ month", yearly: "or $100 a year", now: false, items: ["One calendar, for one person", "Google Calendar sync", "Reminder emails", "No footer"], cta: "Join the waitlist", href: "#waitlist", hi: true },
  { name: "Teams", price: "$20", per: "/ month", yearly: "or $200 a year", now: false, items: ["Up to 10 people, one price", "Round robin and pick a person", "A sign-in for each person", "Everything in Pro"], cta: "Join the waitlist", href: "#waitlist", hi: false },
  { name: "White-label", price: "$50", per: "/ month", yearly: "or $500 a year", now: false, items: ["Unlimited client businesses", "Your brand only", "An address per client", "Manage every client from one login", "Clients can have their own sign-in"], cta: "Join the waitlist", href: "#waitlist", hi: false },
];

const AGENCY = [
  "Unlimited client businesses for one price",
  "Your logo and colors; no mention of us",
  "A booking address for every client, or their own domain",
  "We can design custom pages for your clients",
];

const FAQ: [string, string][] = [
  ["Is it really free?", "Yes. The code is open source and free to run on your own Cloudflare account or server. You only pay if you want us to host it."],
  ["Where can I run it myself?", "On your own Cloudflare account, with one click and no server to look after, or on your own server with Docker. A small business usually fits in Cloudflare’s free tier."],
  ["How does the free trial work?", "Pro, Teams and White-label start with 30 days free. You add a card to begin, and you won’t be charged if you cancel before the trial ends; your account then moves to the Free plan and keeps its bookings. The Free plan itself needs no card."],
  ["Does it work with Google Calendar?", "Yes. Your Google events block times on your booking page, and bookings are added to your Google Calendar."],
  ["Can I put it on my own website?", "Yes. Share the link, print the QR code, or paste the embed code into your site."],
  ["Can I run it from an AI chat?", "Yes, from any AI chat that takes MCP connectors, such as Claude. Add it as a connector, sign in or create a free account, and click Allow. Then ask it to add a service, change your hours, or book, move and cancel appointments. It works on every plan, Free included."],
  ["Does it work for a team?", "Yes. Teams is $20 a month for up to 10 people. Bookings can go to each person in turn, or customers can pick who they see, and everyone gets their own sign-in and calendar."],
  ["Can my agency resell it?", "Yes. The White-label plan removes our name and lets you run unlimited client businesses under your brand."],
];

const GALLERY: { title: string; phone: boolean; shots: [string, string, string][] }[] = [
  { title: "What your customers see", phone: true, shots: [
    ["customer-service", "Pick a service", "Step 1 of booking: a list of services with their length and price"],
    ["customer-person", "Pick a person", "Choosing which plumber to book, or anyone who is available"],
    ["customer-details", "Add their details", "The last booking step: name and phone, with the chosen time shown above"],
    ["customer-confirmed", "Booked", "The confirmation screen, with buttons to add the visit to Google or Apple calendar"],
    ["customer-manage", "Change or cancel", "The customer’s own page to pick a new time or cancel"],
  ] },
  { title: "What you see", phone: false, shots: [
    ["owner-team", "Team", "The team page: each person with their bookings to come and their share of new ones"],
    ["owner-clients", "Clients", "The clients page: a booking page for each client business"],
    ["owner-services", "Services", "The services list: each service with its length and price"],
    ["owner-branding", "Branding", "Branding settings with a live preview of the booking page"],
    ["owner-share", "Share & promote", "Your booking link, a website button and embed code"],
    ["owner-settings", "AI settings", "Settings for AI assistants: the address to connect and the limits"],
    ["owner-customers", "Customers", "The customer list, searchable by name, phone or email"],
  ] },
];

export type WaitlistState = "joined" | "bad" | null;

const WAIT_MSG: Record<Exclude<WaitlistState, null>, string> = {
  joined: "You’re on the list. We’ll send one email when hosting opens.",
  bad: "That email address doesn’t look right. Please check it and try again.",
};

/** `signup` set = open sign-up: hosted buttons go to sign-up instead of the waitlist, and there is no waitlist form. */
/** What the product is, for search engines and AI tools: the app, its prices and its source code. */
const HOME_LD = [
  { "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: SITE_ORIGIN },
  {
    "@context": "https://schema.org", "@type": "SoftwareApplication", name: SITE_NAME, url: SITE_ORIGIN,
    applicationCategory: "BusinessApplication", operatingSystem: "Web",
    description: "Open-source appointment booking software. Customers book, reschedule and cancel online; two-way Google Calendar sync, Google Meet links, email reminders, team scheduling with round robin, a REST API, webhooks and an MCP server so AI assistants such as Claude can set up the calendar and book, move and cancel appointments. Self-host free on Cloudflare or on your own server with Docker, or use the hosted service.",
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    image: `${SITE_ORIGIN}/og.png`,
    sameAs: [GITHUB_URL],
    offers: [
      { "@type": "Offer", name: "Self-hosted", price: "0", priceCurrency: "USD" },
      { "@type": "Offer", name: "Free", price: "0", priceCurrency: "USD" },
      { "@type": "Offer", name: "Pro", price: "10", priceCurrency: "USD" },
      { "@type": "Offer", name: "Teams", price: "20", priceCurrency: "USD" },
      { "@type": "Offer", name: "White-label", price: "50", priceCurrency: "USD" },
    ],
  },
  { "@context": "https://schema.org", "@type": "SoftwareSourceCode", name: SITE_NAME, codeRepository: GITHUB_URL, programmingLanguage: "TypeScript", license: "https://www.apache.org/licenses/LICENSE-2.0" },
];

export function homePage(wait: WaitlistState, login?: string, signup?: string, paid = false) {
  // Open sign-up: Free is available now; the paid plans only when this install can bill (`paid`).
  const plansNow = PLANS.map((p) => (!signup || p.href !== "#waitlist" ? p
    : p.name === "Free" ? { ...p, now: true, cta: "Get started free", href: signup }
    : paid ? { ...p, now: true, cta: "Start 30-day trial", href: signup } : p));
  const band = `<div class="wrap hero">
<div class="hero-text">
<span class="pill">Open source · Apache 2.0 · Cloudflare or Docker</span>
<h1>The booking app you can own for free.</h1>
<p class="lead">Let customers book, change and cancel on their own. Create your account, set it up and run your day, all from any AI chat that takes MCP. Free to host yourself, or we’ll host it for you from $10 a month.</p>
<div class="actions">${signup ? `<a class="btn btn-light" href="${signup}">Start free, hosted</a>` : `<a class="btn btn-light" href="#waitlist">Join the hosted waitlist</a>`}<a class="btn btn-ghost" href="${DEMO_URL}">Try the demo (no sign-in)</a><a class="btn btn-ghost" href="${GITHUB_URL}">${GITHUB_ICON}Get it free on GitHub</a></div>
<span class="small">${signup ? "" : "Hosted plans launch soon. "}The Free plan needs no card; paid plans start with a 30-day free trial.</span>
</div>
<div class="phone"><img src="/screenshots/booking-phone.png" width="780" height="2106" alt="A booking page on a phone: the customer has picked drain cleaning with Maya on Thursday, December 17 at 9:00 AM"></div>
</div>`;

  const features = FEATURES.map(([t, p], i) => `<div class="card"><span class="num">${String(i + 1).padStart(2, "0")}</span><h3>${t}</h3><p>${p}</p></div>`).join("");
  const chat = CHAT.map(([you, reply]) => `<div><i>You:</i> ${you}</div><div><em>✓ ${reply}</em></div>`).join("");
  const steps = STEPS.map(([t, p], i) => `<li><b>${i + 1}</b><span><strong>${t}</strong>${p}</span></li>`).join("");
  const plans = plansNow.map((p) => `<div class="plan${p.hi ? " hi" : ""}">
<div class="plan-head"><h3>${p.name}</h3>${p.now ? "" : `<span class="badge">Coming soon</span>`}</div>
<div class="price"><b>${p.price}</b><span>${p.per}</span></div>
<span class="per-year">${p.yearly}</span>
<ul class="ticks">${p.items.map((i) => `<li>${TICK}${i}</li>`).join("")}</ul>
<a class="btn ${p.hi ? "btn-brand" : "btn-plain"}" href="${p.href}">${p.cta}</a>
</div>`).join("");
  const faq = FAQ.map(([q, a]) => `<div class="card"><h3>${q}</h3><p>${a}</p></div>`).join("");
  const gallery = GALLERY.map((g) => `<h3 class="gal-title">${g.title}</h3>
<div class="gallery${g.phone ? " phones" : ""}">${g.shots.map(([file, cap, alt]) => `<a href="/screenshots/${file}.png" data-shot><img src="/screenshots/${file}.png" width="${g.phone ? 780 : 2880}" height="${g.phone ? 1688 : 1800}" loading="lazy" alt="${alt}"><span>${cap}</span></a>`).join("")}</div>`).join("\n");
  const msg = wait ? `<p class="msg" role="status">${WAIT_MSG[wait]}</p>` : "";

  const body = `<div class="sections">
<section aria-labelledby="h-chat" class="wrap split">
<div><h2 id="h-chat">Run your calendar by chat</h2><p class="muted">Connect any AI chat that takes MCP, such as Claude, say what you need, and it will dial it in. It can add services, change your hours, book, move and cancel appointments, and tell you who’s coming in. New here? Create your free account on the sign-in screen it opens, then set everything up by chat.</p><p class="muted">Your customers’ own AI assistants can book with you too, once you switch it on. <a href="/connect-ai">How to connect</a></p></div>
<div class="code" aria-label="Examples of what you can ask your AI chat">${chat}</div>
</section>

<section id="run-it" aria-labelledby="h-run" class="wrap">
<div class="intro"><h2 id="h-run">Run it your way</h2><p>It’s the same calendar each way.</p></div>
<div class="grid ways">
<div class="card"><h3>One click on Cloudflare</h3><p>It sets up the calendar on your own Cloudflare account in a few minutes. No server to look after, and a small business usually fits in the free tier.</p><a class="btn btn-plain" href="${DEPLOY_URL}">Deploy to Cloudflare</a></div>
<div class="card"><h3>Docker on your own server</h3><p>For a VPS such as Hetzner or DigitalOcean, or a computer of your own. The database is built in, and one command starts it.</p><a class="btn btn-plain" href="${DOCKER_URL}">Read the Docker guide</a></div>
<div class="card"><h3>We host it for you</h3><p>Nothing to install or update. Start on the Free plan, and upgrade when you need more.</p><a class="btn btn-brand" href="${signup ?? "#waitlist"}">${signup ? "Get started free" : "Join the waitlist"}</a></div>
</div>
</section>

<section aria-labelledby="h-shots" class="wrap">
<div class="intro"><h2 id="h-shots">Your whole schedule in one place</h2><p>See every booking at a glance, and what’s next today. These are real screens from a demo business.</p></div>
<div class="shots">
<figure><img src="/screenshots/schedule.png" width="2880" height="1800" loading="lazy" alt="The owner’s week schedule, with the whole team’s appointments laid out by day and time"><figcaption>The schedule: month, week or day.</figcaption></figure>
<figure><img src="/screenshots/dashboard.png" width="2880" height="1800" loading="lazy" alt="The owner’s dashboard: today’s appointments, this week’s totals and recent customers"><figcaption>The dashboard: today at a glance.</figcaption></figure>
</div>
${gallery}
</section>

<dialog id="shot" class="lightbox" aria-label="Screenshot">
<button type="button" class="lb-close" aria-label="Close">×</button>
<img alt="">
</dialog>
<script>
(() => {
  const d = document.getElementById("shot");
  if (!d || !d.showModal) return; // no dialog support: the links just open the image
  const img = d.querySelector("img");
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[data-shot]");
    if (!a) return;
    e.preventDefault();
    img.src = a.href;
    img.alt = a.querySelector("img")?.alt || "";
    d.showModal();
  });
  // The × button and any click off the picture close it; Esc closes a dialog on its own.
  d.addEventListener("click", (e) => { if (e.target !== img) d.close(); });
})();
</script>

<section id="features" aria-labelledby="h-features" class="wrap">
<div class="intro"><h2 id="h-features">Everything you need to take bookings</h2><p>For any business that takes appointments, from one person to a whole team.</p></div>
<div class="grid">${features}</div>
</section>

<section aria-labelledby="h-how" class="wrap">
<h2 id="h-how">Up and running in an afternoon</h2>
<ol class="steps">${steps}</ol>
<p class="muted">Or skip the forms: connect your AI chat and tell it what you need.</p>
</section>

<section id="pricing" aria-labelledby="h-pricing" class="wrap">
<div class="intro"><h2 id="h-pricing">Simple prices. No per-person fees.</h2><p>${signup ? "Start free and upgrade any time." : "Hosted plans are coming soon."} Pay yearly and get two months free.</p></div>
<div class="plans">${plans}</div>
<p class="note">Add-ons: custom design $100 one-time · your own domain $50 setup.</p>
</section>

<section id="agencies" aria-labelledby="h-agencies" class="dark">
<div class="wrap split">
<div><span class="pill">White-label · $50/month</span><h2 id="h-agencies">Businesses: sell it as your own</h2><p>Give every client a booking calendar under your brand. No per-client fees, no “powered by”, one place to manage them all.</p><p><a href="${DEMO_URL}" style="color:#fff">See it in the demo</a>: one login, four client businesses. No sign-in needed.</p></div>
<ul class="dots">${AGENCY.map((a) => `<li>${a}</li>`).join("")}</ul>
</div>
</section>

<section aria-labelledby="h-open" class="wrap split">
<div><h2 id="h-open">Open source, for real</h2><p class="muted">Every line of code is public under the Apache 2.0 licence, so you can use it, change it and build on it freely. Run it on your own Cloudflare account or your own server for free, read how it works, or pay us to run it for you. Your data is never locked in.</p></div>
<div class="code" aria-label="The commands to run it with Docker"><div><i>$</i> git clone ${GITHUB_URL}</div><div><i>$</i> cd opensourcecalendar/docker</div><div><i>$</i> cp .env.example .env</div><div><i># fill in the first 4 settings in .env</i></div><div><i>$</i> docker compose up -d</div><div><em>✓ Your booking calendar is live</em></div></div>
</section>

<section aria-labelledby="h-faq" class="wrap faq">
<h2 id="h-faq">Questions</h2>
${faq}
</section>

${signup ? "" : `<section id="waitlist" aria-labelledby="h-wait" class="band wait">
<div class="wrap">
<h2 id="h-wait">Be first when hosting opens</h2>
<p>One email when it’s ready. Nothing else.</p>
${msg}
<form method="post" action="/api/waitlist">
<label for="wl-email" class="sr">Email address</label>
<input id="wl-email" name="email" type="email" required maxlength="254" autocomplete="email" placeholder="you@business.com">
<label class="hp" aria-hidden="true">Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label>
<button class="btn btn-dark" type="submit">Join the waitlist</button>
</form>
<p class="small">We only use it to tell you hosting is open. See our <a href="/privacy" style="color:#fff">privacy policy</a>.</p>
</div>
</section>`}
</div>`;

  return page({
    title: `${SITE_NAME}: free, open-source online booking for any business`,
    description: "Open-source booking for any business, solo or team. Customers book and change online, and you can run it from any AI chat. Free to self-host on Cloudflare or with Docker, or hosted from $10 a month.",
    path: "/",
    band,
    body,
    login,
    signup,
    jsonLd: HOME_LD,
  });
}
