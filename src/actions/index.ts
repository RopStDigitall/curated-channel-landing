import { defineAction, ActionError } from "astro:actions";
import { z } from "astro:schema";
import { Resend } from "resend";

const esc = (v: string) =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export const server = {
  contact: defineAction({
    accept: "form",
    input: z.object({
      name: z.string().min(1, "Name is required").max(100),
      email: z.string().email("Invalid email").max(200),
      phone: z.string().max(30).optional(),
      brands: z
        .array(z.enum(["Cherokee", "Woolloomooloo", "Django & Juliette", "Ziera"]))
        .max(4)
        .optional(),
      _hp: z.string().max(200).optional(), // honeypot
    }),
    handler: async ({ name, email, phone, brands, _hp }, context) => {
      if (_hp) {
        return { success: true };
      }

      const ip = context.request.headers.get("CF-Connecting-IP") ?? "unknown";
      const kv: KVNamespace | undefined = (context.locals as any).runtime?.env
        ?.CONTACT_RATE_LIMIT;

      if (kv) {
        const key = `rate:${ip}`;
        const current = parseInt((await kv.get(key)) ?? "0");
        if (current >= 3) {
          throw new ActionError({
            code: "TOO_MANY_REQUESTS",
            message: "Too many submissions. Please try again later.",
          });
        }
        await kv.put(key, String(current + 1), { expirationTtl: 600 });
      }

      // Save the lead to the Google Sheet first. A failure or a slow response
      // (5s timeout) must never block the notification email; errors are only logged.
      const sheetUrl = context.locals.runtime.env.SHEET_WEBHOOK_URL;
      const sheetSecret = context.locals.runtime.env.SHEET_WEBHOOK_SECRET;
      if (sheetUrl && sheetSecret) {
        try {
          const res = await fetch(sheetUrl, {
            method: "POST",
            signal: AbortSignal.timeout(5000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              secret: sheetSecret,
              name,
              email,
              phone: phone ?? "",
              brands: brands?.join(", ") ?? "",
            }),
          });
          const result = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
          if (!res.ok || !result?.ok) {
            console.error("Sheet write failed:", res.status, result?.error);
          }
        } catch (err) {
          console.error("Sheet write error:", err);
        }
      }

      const apiKey = context.locals.runtime.env.RESEND_API_KEY;
      if (!apiKey) {
        throw new ActionError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Missing API key",
        });
      }
      const resend = new Resend(apiKey);

      const { error } = await resend.emails.send({
        from: "Curated Channel <noreply@notifications.realcloudtracking.com>",
        to: "james@curationchannel.com",
        subject: `New contact from ${name.replace(/[\r\n]+/g, " ")}`,
        html: `
          <h2>New contact form submission</h2>
          <p><strong>Name:</strong> ${esc(name)}</p>
          <p><strong>Email:</strong> ${esc(email)}</p>
          ${phone ? `<p><strong>Phone:</strong> ${esc(phone)}</p>` : ""}
          <p><strong>Brands requested:</strong> ${brands && brands.length ? esc(brands.join(", ")) : "None selected"}</p>
        `,
        replyTo: email,
      });

      if (error) {
        console.error("Resend error:", error);
        throw new ActionError({
          code: "INTERNAL_SERVER_ERROR",
          message: error.message,
        });
      }

      return { success: true };
    },
  }),
};
