// What a person sees when they open an MCP address in a browser. AI apps never ask for a web page, so they never get it.
import type { Context } from "hono";
import type { AppEnv } from "../types";

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** A browser opening the address: a plain GET that asks for a web page and carries no key. */
export const fromBrowser = (c: Context<AppEnv>) =>
  c.req.method === "GET" && (c.req.header("Accept") ?? "").includes("text/html") && !c.req.header("Authorization");

/** Names only the business (a White-label client's customers may land here), never us. `booking`: where to book by hand. */
export function browserPage(c: Context<AppEnv>, opts: { business: string; color: string; signIn: boolean; booking?: string }) {
  const url = new URL(c.req.url);
  const address = escapeHtml(url.origin + url.pathname);
  const title = opts.business ? `${escapeHtml(opts.business)}: address for AI apps` : "Address for AI apps";
  return c.html(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:${opts.color};color:#0f172a;font:17px/1.55 system-ui,sans-serif}main{width:100%;max-width:560px;background:#fff;border-radius:24px;padding:28px}h1{margin:0 0 8px;font-size:28px;line-height:1.2}p{margin:0 0 14px;color:#475569}code{display:block;padding:12px;border-radius:12px;background:#f1f5f9;color:#0f172a;font-size:14px;overflow-wrap:anywhere}button,a.btn{display:inline-block;min-height:46px;margin:12px 8px 0 0;padding:10px 18px;border-radius:12px;border:2px solid #0f172a;background:#0f172a;color:#fff;font:700 16px system-ui,sans-serif;text-decoration:none;cursor:pointer}a.btn{background:#fff;color:#0f172a}:focus-visible{outline:3px solid #f59e0b;outline-offset:3px}</style></head>
<body><main>${opts.business ? `<p><strong>${escapeHtml(opts.business)}</strong></p>` : ""}<h1>This address is for AI apps</h1>
<p>Copy it and add it as a connector in any AI chat that takes MCP. ${opts.signIn ? "The app will ask you to sign in and click Allow." : "No sign-in needed."}</p>
<code id="address">${address}</code><button type="button" id="copy">Copy</button>${opts.booking ? `<a class="btn" href="${escapeHtml(opts.booking)}">Open the booking page</a>` : ""}</main>
${COPY_SCRIPT}</body></html>`);
}

/** Copies #address; if the browser refuses, selects it to be copied by hand. */
export const COPY_SCRIPT = `<script>document.getElementById("copy").addEventListener("click",async function(){var a=document.getElementById("address");try{await navigator.clipboard.writeText(a.textContent);this.textContent="Copied"}catch(e){getSelection().selectAllChildren(a);this.textContent="Selected: now copy it"}})</script>`;
