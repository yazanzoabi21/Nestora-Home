import {
  CallerRejected,
  type Mailer,
  type OutgoingEmail,
  type SenderDependencies,
  senderHandler,
} from "./handler.ts";
import { type CampaignPayload, renderCampaign, safeLink } from "./render.ts";

const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};

const CAMPAIGN_ID = "0b6c2f0e-6a7a-4a8e-9c55-1d2a3b4c5d6e";
const ORIGIN = "https://nestorahomelb.com";
const PROJECT = "https://example.supabase.co";

const payload: CampaignPayload = {
  id: CAMPAIGN_ID,
  kind: "discount",
  status: "draft",
  subject: "Winter sale",
  headline: "Up to <b>30%</b> off",
  message: "Hello\n\nSecond paragraph",
  imageUrl: "https://evil.example.com/x.png",
  ctaLabel: "Shop",
  ctaUrl: "/shop/products",
  discount: {
    code: "WINTER30",
    type: "percentage",
    value: 30,
    minimumOrderAmount: null,
    endDate: null,
  },
  products: [{
    id: "p1",
    name: "Lamp",
    slug: "lamp",
    imageUrl: `${PROJECT}/storage/v1/object/public/product-images/lamp.png`,
    price: 50,
    salePrice: 40,
  }],
};

function deps(overrides: Partial<SenderDependencies> = {}) {
  const sent: OutgoingEmail[] = [];
  const calls: string[] = [];
  const mailer: Mailer = {
    send: (message) => {
      if (message.to === "bad@example.com") {
        return Promise.reject(Object.assign(new Error("x"), { code: "EENVELOPE" }));
      }
      sent.push(message);
      return Promise.resolve();
    },
    close: () => {},
  };
  const value: SenderDependencies = {
    enabled: () => true,
    allowedOrigins: () => [ORIGIN],
    siteOrigin: () => ORIGIN,
    projectUrl: () => PROJECT,
    userRpc: (name) => {
      calls.push(name);
      return Promise.resolve(
        name === "admin_newsletter_campaign_payload" ? payload : "sending",
      );
    },
    serviceRpc: (name, args) => {
      calls.push(name);
      if (name === "claim_newsletter_deliveries") {
        return Promise.resolve([
          { email: "a@example.com", unsubscribe_token: "tok-a" },
          { email: "bad@example.com", unsubscribe_token: "tok-b" },
        ]);
      }
      const results = args["p_results"] as { ok: boolean }[];
      return Promise.resolve({
        status: "sent",
        recipientCount: 2,
        sentCount: results.filter((r) => r.ok).length,
        failedCount: results.filter((r) => !r.ok).length,
        remaining: 0,
      });
    },
    mailer: () => mailer,
    ...overrides,
  };
  return { value, sent, calls };
}

const request = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://fn.local", {
    method: "POST",
    headers: {
      origin: ORIGIN,
      authorization: "Bearer user-jwt",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });

Deno.test("renders escaped content, safe links and unsubscribe link", () => {
  const email = renderCampaign(payload, {
    origin: ORIGIN,
    projectUrl: PROJECT,
    unsubscribeUrl: `${ORIGIN}/shop/unsubscribe?token=abc`,
  });
  assert(email.html.includes("Up to &lt;b&gt;30%&lt;/b&gt; off"), "escapes headline");
  assert(!email.html.includes("evil.example.com"), "drops untrusted images");
  assert(email.html.includes(`${ORIGIN}/shop/products/lamp`), "links products");
  assert(email.html.includes("WINTER30") && email.html.includes("30% OFF"), "shows discount");
  assert(email.html.includes("unsubscribe?token=abc"), "has unsubscribe link");
  assert(email.text.includes("Unsubscribe:"), "text part has unsubscribe");
  assert(safeLink("javascript:alert(1)", ORIGIN) === null, "rejects javascript links");
  assert(safeLink("//evil.com", ORIGIN) === null, "rejects protocol-relative links");
});

Deno.test("rejects disallowed origins, missing auth and when disabled", async () => {
  const { value } = deps();
  const handler = senderHandler(value);
  assert((await handler(request({}, { origin: "https://evil.com" }))).status === 403, "origin");
  assert((await handler(request({ campaignId: CAMPAIGN_ID, mode: "batch" }, { authorization: "" }))).status === 401, "auth");
  assert((await handler(request({ campaignId: "nope", mode: "batch" }))).status === 400, "uuid");
  const disabled = senderHandler(deps({ enabled: () => false }).value);
  assert((await disabled(request({ campaignId: CAMPAIGN_ID, mode: "batch" }))).status === 503, "disabled");
});

Deno.test("non-admin callers are refused before anything is sent", async () => {
  const { value, sent, calls } = deps({
    userRpc: () => Promise.reject(new CallerRejected("no")),
  });
  const response = await senderHandler(value)(request({ campaignId: CAMPAIGN_ID, mode: "batch" }));
  assert(response.status === 403, "403");
  assert(sent.length === 0 && !calls.includes("claim_newsletter_deliveries"), "nothing claimed or sent");
});

Deno.test("test mode only sends to the store mailbox", async () => {
  const { value, sent, calls } = deps();
  const response = await senderHandler(value)(request({ campaignId: CAMPAIGN_ID, mode: "test" }));
  assert(response.status === 200, "200");
  assert(sent.length === 1 && sent[0].to === "info@nestorahomelb.com", "store mailbox");
  assert(sent[0].subject.startsWith("[TEST] "), "test prefix");
  assert(!calls.includes("admin_start_newsletter_campaign"), "does not start campaign");
});

Deno.test("batch mode sends to claimed recipients and records each outcome", async () => {
  const { value, sent } = deps();
  const response = await senderHandler(value)(request({ campaignId: CAMPAIGN_ID, mode: "batch" }));
  const body = await response.json();
  assert(response.status === 200, "200");
  assert(sent.length === 1 && sent[0].to === "a@example.com", "one accepted");
  assert(sent[0].unsubscribeUrl.endsWith("token=tok-a"), "per-recipient token");
  assert(body.sentCount === 1 && body.failedCount === 1, "outcomes recorded");
});
