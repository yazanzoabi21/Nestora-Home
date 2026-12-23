import nodemailer from "nodemailer";
import { BUSINESS_MAILBOX, mailbox } from "../order-email-worker/model.ts";
import type { Mailer, OutgoingEmail } from "./handler.ts";

/** One pooled SMTP connection per batch, closed by the caller when the batch ends. */
export function createMailer(): Mailer {
  const username = Deno.env.get("SMTP_USERNAME"),
    password = Deno.env.get("SMTP_PASSWORD");
  if (username !== BUSINESS_MAILBOX || !password) {
    throw Object.assign(new Error("SMTP_CONFIGURATION"), { code: "EAUTH" });
  }
  const client = nodemailer.createTransport({
    host: "smtp.hostinger.com",
    port: 465,
    secure: true,
    pool: true,
    maxConnections: 1,
    auth: { user: username, pass: password },
    tls: {
      servername: "smtp.hostinger.com",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    dnsTimeout: 10000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });

  return {
    async send(message: OutgoingEmail): Promise<void> {
      // Reject header injection and multi-recipient envelopes before touching SMTP.
      if (!mailbox(message.to) || /[\r\n]/.test(message.subject)) {
        throw Object.assign(new Error("INVALID_ENVELOPE"), {
          code: "EENVELOPE",
        });
      }
      const info = await client.sendMail({
        from: { name: "Nestora Home", address: BUSINESS_MAILBOX },
        to: message.to,
        replyTo: BUSINESS_MAILBOX,
        subject: message.subject,
        text: message.text,
        html: message.html,
        messageId: message.messageId,
        envelope: { from: BUSINESS_MAILBOX, to: [message.to] },
        list: {
          unsubscribe: [
            message.unsubscribeUrl,
            `mailto:${BUSINESS_MAILBOX}?subject=unsubscribe`,
          ],
        },
        headers: { "X-Auto-Response-Suppress": "All" },
      });
      if (info.accepted.length !== 1 || info.rejected.length !== 0) {
        throw Object.assign(new Error("SMTP_REJECTED"), { code: "EENVELOPE" });
      }
    },
    close(): void {
      client.close();
    },
  };
}
