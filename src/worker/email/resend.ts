// Optional second way to send email: Resend (resend.com), for installs on Cloudflare's free plan, where Cloudflare
// Email Sending only reaches addresses verified in the account. Set the RESEND_API_KEY secret and every email goes
// through Resend instead; EMAIL_FROM must then be an address on a domain verified in Resend.

import type { Bindings } from "../types";
import type { OutgoingEmail } from "./outbox";

type Fetcher = (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Something with the same `send` as the Cloudflare EMAIL binding, backed by Resend's API. */
export const resendMailer = (apiKey: string, fetcher: Fetcher = fetch) => ({
  async send(message: OutgoingEmail): Promise<void> {
    const res = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `"${message.from.name.replace(/["\\\r\n]/g, "")}" <${message.from.email}>`,
        to: [message.to],
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.headers ? { headers: message.headers } : {}),
        ...(message.attachments
          ? { attachments: message.attachments.map((a) => ({ filename: a.filename, content: a.content, content_type: a.type })) }
          : {}),
      }),
    });
    if (res.ok) return;
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    // A refused email (bad address, unverified domain, wrong key) won't work on a second try; a busy or broken service might.
    const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
    throw Object.assign(new Error(`Resend ${res.status}: ${detail}`), { code: permanent ? "E_VALIDATION_ERROR" : `resend_${res.status}` });
  },
});

/** The settings, with EMAIL swapped for Resend when a Resend key is set. */
export function withMailer<E extends Bindings>(env: E): E {
  const key = env.RESEND_API_KEY?.trim();
  return key ? { ...env, EMAIL: resendMailer(key) as unknown as E["EMAIL"] } : env;
}
