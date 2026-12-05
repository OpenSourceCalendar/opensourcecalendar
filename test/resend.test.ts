import { describe, it, expect, vi } from "vitest";
import { resendMailer, withMailer } from "../src/worker/email/resend";
import type { OutgoingEmail } from "../src/worker/email/outbox";
import type { Bindings } from "../src/worker/types";

const message: OutgoingEmail = {
  to: "customer@example.test",
  from: { email: "bookings@example.test", name: 'Demo "Plumbing"' },
  replyTo: "owner@example.test",
  subject: "You're booked",
  text: "See you then",
  html: "<p>See you then</p>",
  headers: { "Auto-Submitted": "auto-generated" },
  attachments: [{ filename: "appointment.ics", content: "QkVHSU4=", type: "text/calendar", disposition: "attachment" }],
};

const reply = (status: number, body: unknown = { id: "1" }) =>
  vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));

describe("Resend mailer", () => {
  it("posts the email to Resend with the key as a bearer token", async () => {
    const fetcher = reply(200);
    await resendMailer("re_test", fetcher).send(message);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer re_test");
    expect(JSON.parse(String(init?.body))).toEqual({
      from: '"Demo Plumbing" <bookings@example.test>',
      to: ["customer@example.test"],
      reply_to: "owner@example.test",
      subject: "You're booked",
      text: "See you then",
      html: "<p>See you then</p>",
      headers: { "Auto-Submitted": "auto-generated" },
      attachments: [{ filename: "appointment.ics", content: "QkVHSU4=", content_type: "text/calendar" }],
    });
  });

  it("a refused email is a permanent failure; a busy or broken service is retried", async () => {
    await expect(resendMailer("re_test", reply(422, { message: "bad" })).send(message)).rejects.toMatchObject({ code: "E_VALIDATION_ERROR" });
    await expect(resendMailer("re_test", reply(403, { message: "domain" })).send(message)).rejects.toMatchObject({ code: "E_VALIDATION_ERROR" });
    await expect(resendMailer("re_test", reply(429)).send(message)).rejects.toMatchObject({ code: "resend_429" });
    await expect(resendMailer("re_test", reply(500)).send(message)).rejects.toMatchObject({ code: "resend_500" });
  });

  it("never puts the key in the error", async () => {
    const err = await resendMailer("re_secret", reply(401, { message: "API key is invalid" })).send(message).catch((e) => e);
    expect(String(err)).not.toContain("re_secret");
  });
});

describe("withMailer", () => {
  const cloudflare = { send: vi.fn() };
  it("keeps Cloudflare Email Sending when no Resend key is set", () => {
    const env = { EMAIL: cloudflare } as unknown as Bindings;
    expect(withMailer(env)).toBe(env);
    expect(withMailer({ EMAIL: cloudflare, RESEND_API_KEY: "  " } as unknown as Bindings).EMAIL).toBe(cloudflare);
  });
  it("sends through Resend when RESEND_API_KEY is set, and keeps every other setting", () => {
    const env = { EMAIL: cloudflare, RESEND_API_KEY: "re_test", EMAIL_FROM: "a@example.test" } as unknown as Bindings;
    const out = withMailer(env);
    expect(out.EMAIL).not.toBe(cloudflare);
    expect(out.EMAIL_FROM).toBe("a@example.test");
  });
});
