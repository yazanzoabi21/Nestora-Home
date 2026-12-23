import { BUSINESS_MAILBOX, UUID } from "../order-email-worker/model.ts";
import {
  type CampaignPayload,
  type RenderedEmail,
  renderCampaign,
} from "./render.ts";

export const BATCH_SIZE = 20;

export interface Recipient {
  email: string;
  unsubscribe_token: string;
}

export interface Progress {
  status: "draft" | "sending" | "sent";
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  remaining: number;
}

export interface OutgoingEmail extends RenderedEmail {
  to: string;
  messageId: string;
  unsubscribeUrl: string;
}

export interface Mailer {
  send(message: OutgoingEmail): Promise<void>;
  close(): void;
}

export interface SenderDependencies {
  enabled(): boolean;
  allowedOrigins(): string[];
  siteOrigin(): string;
  projectUrl(): string;
  /** Calls a database function as the signed-in caller, so admin checks run in the database. */
  userRpc(
    name: string,
    args: Record<string, unknown>,
    caller: Caller,
  ): Promise<unknown>;
  /** Calls a service-role-only database function. */
  serviceRpc(name: string, args: Record<string, unknown>): Promise<unknown>;
  mailer(): Mailer;
}

export interface Caller {
  jwt: string;
  apikey: string | null;
}

/** Thrown by userRpc when the database refuses the caller (not signed in or not an admin). */
export class CallerRejected extends Error {}

function isPayload(value: unknown): value is CampaignPayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record["id"] === "string" &&
    typeof record["subject"] === "string" &&
    typeof record["headline"] === "string" &&
    typeof record["message"] === "string" &&
    Array.isArray(record["products"]);
}

function isRecipients(value: unknown): value is Recipient[] {
  return Array.isArray(value) && value.every((row) =>
    row && typeof row === "object" &&
    typeof (row as Record<string, unknown>)["email"] === "string" &&
    typeof (row as Record<string, unknown>)["unsubscribe_token"] === "string"
  );
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && /^[A-Z_]{2,40}$/.test(code)) return code;
  const response = (error as { responseCode?: unknown })?.responseCode;
  if (typeof response === "number") return `SMTP_${response}`;
  return "SEND_FAILED";
}

export function senderHandler(
  deps: SenderDependencies,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const origin = request.headers.get("origin");
    const allowed = deps.allowedOrigins();
    const headers: Record<string, string> = {
      "Vary": "Origin",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Headers":
        "content-type,apikey,authorization,x-client-info",
      "Access-Control-Allow-Methods": "POST,OPTIONS",
    };
    if (origin && allowed.includes(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
    }
    const reply = (status: number, value: Record<string, unknown>) =>
      Response.json(value, { status, headers });

    if (origin && !allowed.includes(origin)) {
      return reply(403, { error: "FORBIDDEN" });
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return reply(405, { error: "POST_REQUIRED" });
    }
    if (!deps.enabled()) {
      return reply(503, { error: "NEWSLETTER_SENDING_DISABLED" });
    }

    const jwt = /^Bearer\s+(\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!jwt) return reply(401, { error: "UNAUTHORIZED" });
    const caller: Caller = { jwt, apikey: request.headers.get("apikey") };

    let body: unknown;
    try {
      const raw = await request.text();
      if (raw.length > 1024) return reply(413, { error: "INVALID_REQUEST" });
      body = JSON.parse(raw);
    } catch {
      return reply(400, { error: "INVALID_REQUEST" });
    }
    const campaignId = (body as Record<string, unknown>)?.["campaignId"];
    const mode = (body as Record<string, unknown>)?.["mode"];
    if (
      typeof campaignId !== "string" || !UUID.test(campaignId) ||
      (mode !== "test" && mode !== "batch")
    ) {
      return reply(400, { error: "INVALID_REQUEST" });
    }

    let payload: CampaignPayload;
    try {
      const value = await deps.userRpc(
        "admin_newsletter_campaign_payload",
        { p_campaign_id: campaignId },
        caller,
      );
      if (!isPayload(value)) return reply(404, { error: "CAMPAIGN_NOT_FOUND" });
      payload = value;
    } catch (error) {
      if (error instanceof CallerRejected) {
        return reply(403, { error: "ADMIN_REQUIRED" });
      }
      return reply(502, { error: "DATABASE_OPERATION_FAILED" });
    }

    const site = deps.siteOrigin();
    const unsubscribeBase = `${site}/shop/unsubscribe`;
    const render = (unsubscribeUrl: string, test = false) =>
      renderCampaign(payload, {
        origin: site,
        projectUrl: deps.projectUrl(),
        unsubscribeUrl,
        test,
      });

    if (mode === "test") {
      const mailer = deps.mailer();
      try {
        await mailer.send({
          ...render(unsubscribeBase, true),
          to: BUSINESS_MAILBOX,
          messageId: `<nestora-newsletter-${crypto.randomUUID()}@nestorahomelb.com>`,
          unsubscribeUrl: unsubscribeBase,
        });
        return reply(200, { ok: true, recipient: BUSINESS_MAILBOX });
      } catch (error) {
        return reply(502, { error: "SEND_FAILED", code: errorCode(error) });
      } finally {
        mailer.close();
      }
    }

    try {
      await deps.userRpc(
        "admin_start_newsletter_campaign",
        { p_campaign_id: campaignId },
        caller,
      );
      const recipients = await deps.serviceRpc("claim_newsletter_deliveries", {
        p_campaign_id: campaignId,
        p_limit: BATCH_SIZE,
      });
      if (!isRecipients(recipients)) throw new Error("INVALID_RECIPIENTS");

      const results: { email: string; ok: boolean; error_code?: string }[] = [];
      if (recipients.length) {
        const mailer = deps.mailer();
        try {
          for (const recipient of recipients) {
            const unsubscribeUrl = `${unsubscribeBase}?token=${
              encodeURIComponent(recipient.unsubscribe_token)
            }`;
            try {
              await mailer.send({
                ...render(unsubscribeUrl),
                to: recipient.email,
                messageId: `<nestora-newsletter-${crypto.randomUUID()}@nestorahomelb.com>`,
                unsubscribeUrl,
              });
              results.push({ email: recipient.email, ok: true });
            } catch (error) {
              results.push({
                email: recipient.email,
                ok: false,
                error_code: errorCode(error),
              });
            }
          }
        } finally {
          mailer.close();
        }
      }

      const progress = await deps.serviceRpc("record_newsletter_deliveries", {
        p_campaign_id: campaignId,
        p_results: results,
      }) as Progress;
      return reply(200, { ...progress });
    } catch (error) {
      if (error instanceof CallerRejected) {
        return reply(403, { error: "ADMIN_REQUIRED" });
      }
      return reply(502, { error: "DATABASE_OPERATION_FAILED" });
    }
  };
}
