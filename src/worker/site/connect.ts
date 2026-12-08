import { GITHUB_URL, page, SITE_NAME, SITE_ORIGIN } from "./layout";

export const CONNECT_UPDATED = "December 8, 2026";

// Only Claude is named: it is the one app connected on production so far. Add others once each is tested.
export function connectPage(login?: string, signup?: string) {
  const band = `<div class="wrap doc-head"><h1>Connect your AI assistant</h1></div>`;
  const body = `<article class="wrap"><div class="doc">
<p>Add ${SITE_NAME} to Claude or another AI app that takes MCP connectors, and run your calendar by chat: see your schedule, book and move appointments, change your hours.</p>

<h2>The address</h2>
<p><code>${SITE_ORIGIN}/mcp</code></p>

<h2>How to connect</h2>
<ol>
<li>In your AI app, open the connectors settings and add a custom connector.</li>
<li>Paste the address above.</li>
<li>Sign in to ${SITE_NAME}, or create a free account on the same screen.</li>
<li>Choose what the app can do and click Allow.</li>
</ol>

<h2>What you choose</h2>
<ul>
<li><strong>Full access:</strong> bookings, hours, services, customers, your team and calendar settings.</li>
<li><strong>Bookings only:</strong> find, make, move and cancel bookings.</li>
</ul>

<h2>What it can never do</h2>
<p>Delete customers or services, change billing or passwords, or make keys.</p>

<h2>Disconnect any time</h2>
<p>Settings, then Connected apps, in your calendar.</p>

<h2>Voice agents and other tools</h2>
<p>A voice agent can’t click Allow, so it uses a key instead. The full guide is in the <a href="${GITHUB_URL}/blob/main/docs/mcp.md">docs</a>.</p>

<h2>Your customers’ AI can book too</h2>
<p>Each business has its own public booking address that a customer’s AI assistant can use to find a time and book. You switch it on or off in Settings.</p>
</div></article>`;
  return page({
    title: `Connect your AI assistant | ${SITE_NAME}`,
    description: `Add ${SITE_NAME} to Claude or another AI app and run your booking calendar by chat.`,
    path: "/connect-ai",
    band,
    body,
    login,
    signup,
  });
}
