import { mailbox, UUID } from "../order-email-worker/model.ts";
import { type RenderedEmail, renderNewsletter } from "./render.ts";

/** One claimed delivery, as returned by public.claim_newsletter_emails(). */
export interface Job {
  campaignId: string;
  email: string;
  locale: "en" | "ar";
  leaseToken: string;
  unsubscribeToken: string;
  subject: string;
  message: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
}

export type Outcome = "sent" | "retry" | "failed";

export interface OutgoingEmail extends RenderedEmail {
  to: string;
  messageId: string;
  unsubscribeUrl: string;
}

export interface Mailer {
  /** Resolves only when the mail server accepted exactly this one recipient. */
  send(message: OutgoingEmail): Promise<void>;
  close(): void;
}

export interface WorkerDependencies {
  enabled(): boolean;
  secret(): string | undefined;
  siteOrigin(): string;
  projectUrl(): string;
  /** Calls a service-role-only database function. */
  rpc(name: string, args: Record<string, unknown>): Promise<unknown>;
  mailer(): Mailer;
}

const text = (value: unknown, limit: number): string => {
  if (typeof value !== "string" || value.length > limit) {
    throw new Error("INVALID_JOB");
  }
  return value;
};
const optional = (value: unknown, limit: number): string | null =>
  value === null || value === undefined || value === ""
    ? null
    : text(value, limit);

export function parseJobs(value: unknown): Job[] {
  if (!Array.isArray(value) || value.length > 50) {
    throw new Error("INVALID_JOBS");
  }
  return value.map((row): Job => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("INVALID_JOB");
    }
    const record = row as Record<string, unknown>;
    const job: Job = {
      campaignId: text(record["campaignId"], 36),
      email: text(record["email"], 254),
      locale: record["locale"] === "ar" ? "ar" : "en",
      leaseToken: text(record["leaseToken"], 36),
      unsubscribeToken: text(record["unsubscribeToken"], 36),
      subject: text(record["subject"], 150),
      message: text(record["message"], 5000),
      ctaLabel: optional(record["ctaLabel"], 40),
      ctaUrl: optional(record["ctaUrl"], 2000),
      imageUrl: optional(record["imageUrl"], 2000),
    };
    if (
      ![job.campaignId, job.leaseToken, job.unsubscribeToken].every((id) =>
        UUID.test(id)
      )
    ) {
      throw new Error("INVALID_JOB");
    }
    return job;
  });
}

/** Errors raised before a message could have been accepted: safe to retry later. */
const NOT_SENT_CODES = new Set([
  "ECONNECTION",
  "EDNS",
  "ETLS",
  "EAUTH",
  "ESMTP_CONFIGURATION",
]);

/**
 * 'retry' only when the server definitely did not accept the message (4xx reply or no
 * connection). Anything ambiguous is 'failed', so nobody can receive a campaign twice.
 */
export function classify(
  error: unknown,
): { outcome: Outcome; code: string; connection: boolean } {
  const responseCode = (error as { responseCode?: unknown })?.responseCode;
  const code = (error as { code?: unknown })?.code;
  if (typeof responseCode === "number") {
    return {
      outcome: responseCode >= 400 && responseCode < 500 ? "retry" : "failed",
      code: `SMTP_${responseCode}`,
      connection: false,
    };
  }
  if (typeof code === "string" && NOT_SENT_CODES.has(code)) {
    return { outcome: "retry", code, connection: true };
  }
  return {
    outcome: "failed",
    code: typeof code === "string" && /^[A-Z_]{2,40}$/.test(code)
      ? code
      : "SEND_FAILED",
    connection: false,
  };
}

async function sameSecret(actual: string, expected: string): Promise<boolean> {
  const hash = async (value: string) =>
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    );
  const [a, b] = await Promise.all([hash(actual), hash(expected)]);
  return a.reduce(
    (difference, byte, index) => difference | (byte ^ b[index]),
    0,
  ) === 0;
}

export function workerHandler(
  deps: WorkerDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const reply = (status: number, value: Record<string, unknown>) =>
      Response.json(value, {
        status,
        headers: { "Cache-Control": "no-store" },
      });

    if (request.method !== "POST") {
      return reply(405, { error: "POST_REQUIRED" });
    }
    const secret = deps.secret();
    if (
      !secret || secret.length < 32 ||
      !(await sameSecret(
        request.headers.get("x-newsletter-secret") ?? "",
        secret,
      ))
    ) {
      return reply(401, { error: "UNAUTHORIZED" });
    }
    if (!deps.enabled()) {
      return reply(503, { error: "NEWSLETTER_SENDING_DISABLED" });
    }

    let stage = "configuration";
    let mailer: Mailer | null = null;
    try {
      // Validate configuration before claiming, so a setup problem never strands claimed jobs.
      const site = deps.siteOrigin();
      const project = deps.projectUrl();
      mailer = deps.mailer();

      stage = "claim";
      const jobs = parseJobs(
        await deps.rpc("claim_newsletter_emails", { p_limit: null }),
      );
      if (!jobs.length) return reply(200, { processed: 0, sent: 0 });

      const finish = async (
        job: Job,
        outcome: Outcome,
        code: string | null,
      ) => {
        await deps.rpc("finish_newsletter_email", {
          p_campaign_id: job.campaignId,
          p_email: job.email,
          p_lease_token: job.leaseToken,
          p_outcome: outcome,
          p_error_code: code,
        });
      };

      stage = "send";
      let sent = 0;
      let unavailable: string | null = null;
      for (const job of jobs) {
        // After a connection failure nothing in this batch was sent; release it for later.
        if (unavailable) {
          await finish(job, "retry", unavailable);
          continue;
        }
        if (!mailbox(job.email)) {
          await finish(job, "failed", "INVALID_RECIPIENT");
          continue;
        }
        const unsubscribeUrl = `${site}/shop/unsubscribe?token=${
          encodeURIComponent(job.unsubscribeToken)
        }`;
        let outcome: Outcome = "sent";
        let code: string | null = null;
        try {
          // One message per recipient: nobody ever sees another recipient's address.
          await mailer.send({
            ...renderNewsletter(job, {
              origin: site,
              projectUrl: project,
              unsubscribeUrl,
            }),
            to: job.email,
            messageId:
              `<nestora-newsletter-${crypto.randomUUID()}@nestorahomelb.com>`,
            unsubscribeUrl,
          });
          sent++;
        } catch (error) {
          const result = classify(error);
          outcome = result.outcome;
          code = result.code;
          if (result.connection) unavailable = result.code;
          // Never log recipient addresses, SMTP replies or credentials.
          console.error("Newsletter delivery failed", {
            campaignId: job.campaignId,
            code,
          });
        }
        await finish(job, outcome, code);
      }
      return reply(200, { processed: jobs.length, sent });
    } catch {
      console.error("Newsletter worker failed", { stage });
      return reply(502, { error: "NEWSLETTER_WORKER_FAILED", stage });
    } finally {
      mailer?.close();
    }
  };
}
