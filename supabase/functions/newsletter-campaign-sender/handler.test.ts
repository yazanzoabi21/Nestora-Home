import {
  classify,
  type Job,
  type Mailer,
  type OutgoingEmail,
  type WorkerDependencies,
  workerHandler,
} from "./handler.ts";
import { contentLanguage, renderNewsletter, safeLink } from "./render.ts";

const assert = (condition: unknown, message: string): void => {
  if (!condition) throw new Error(message);
};

const SECRET = "s".repeat(40);
const ORIGIN = "https://nestorahomelb.com";
const PROJECT = "https://example.supabase.co";
const CAMPAIGN = "0b6c2f0e-6a7a-4a8e-9c55-1d2a3b4c5d6e";

const job = (email: string, overrides: Partial<Job> = {}): Job => ({
  campaignId: CAMPAIGN,
  email,
  locale: "en",
  leaseToken: crypto.randomUUID(),
  unsubscribeToken: crypto.randomUUID(),
  subject: "Winter <sale>",
  message: "Hello <b>friend</b>\n\nSecond paragraph",
  ctaLabel: "Shop now",
  ctaUrl: "/shop/new-arrivals",
  imageUrl:
    `${PROJECT}/storage/v1/object/public/product-images/newsletter/a.png`,
  ...overrides,
});

interface Harness {
  deps: WorkerDependencies;
  sent: OutgoingEmail[];
  finished: Record<string, unknown>[];
  closed: () => number;
}

function harness(
  jobs: Job[],
  fail: Record<string, unknown> = {},
  enabled = true,
): Harness {
  const sent: OutgoingEmail[] = [];
  const finished: Record<string, unknown>[] = [];
  let closed = 0;
  const mailer: Mailer = {
    send(message) {
      const error = fail[message.to];
      if (error) return Promise.reject(error);
      sent.push(message);
      return Promise.resolve();
    },
    close() {
      closed++;
    },
  };
  return {
    sent,
    finished,
    closed: () => closed,
    deps: {
      enabled: () => enabled,
      secret: () => SECRET,
      siteOrigin: () => ORIGIN,
      projectUrl: () => PROJECT,
      rpc(name, args) {
        if (name === "claim_newsletter_emails") return Promise.resolve(jobs);
        if (name === "finish_newsletter_email") {
          finished.push(args);
          return Promise.resolve(true);
        }
        return Promise.reject(new Error("unexpected rpc"));
      },
      mailer: () => mailer,
    },
  };
}

const post = (secret = SECRET) =>
  new Request("https://worker.test/", {
    method: "POST",
    headers: { "x-newsletter-secret": secret },
  });

Deno.test("rejects callers without the worker secret and respects the kill switch", async () => {
  const h = harness([job("a@test.invalid")]);
  assert(
    (await workerHandler(h.deps)(post("wrong"))).status === 401,
    "wrong secret",
  );
  assert(
    (await workerHandler(h.deps)(new Request("https://worker.test/")))
      .status === 405,
    "GET",
  );
  const off = harness([job("a@test.invalid")], {}, false);
  assert((await workerHandler(off.deps)(post())).status === 503, "disabled");
  assert(h.sent.length === 0 && off.sent.length === 0, "nothing sent");
});

Deno.test("sends one separate email per recipient and records every result", async () => {
  const h = harness([job("a@test.invalid"), job("b@test.invalid")]);
  const response = await workerHandler(h.deps)(post());
  assert(response.status === 200, "ok");
  assert(h.sent.length === 2, "two emails");
  assert(
    h.sent.every((message) => !message.to.includes(",")),
    "single recipient each",
  );
  assert(
    h.sent[0].to === "a@test.invalid" && h.sent[1].to === "b@test.invalid",
    "addressed individually",
  );
  assert(
    h.finished.every((row) => row["p_outcome"] === "sent"),
    "all recorded as sent",
  );
  assert(h.closed() === 1, "SMTP connection closed");
});

Deno.test("one failure does not stop the rest; transient replies are retried", async () => {
  const h = harness(
    [job("a@test.invalid"), job("b@test.invalid"), job("c@test.invalid")],
    {
      "a@test.invalid": Object.assign(new Error("mailbox full"), {
        responseCode: 452,
      }),
      "b@test.invalid": Object.assign(new Error("no such user"), {
        responseCode: 550,
      }),
    },
  );
  await workerHandler(h.deps)(post());
  assert(
    h.sent.map((m) => m.to).join() === "c@test.invalid",
    "third still sent",
  );
  assert(
    h.finished.map((row) =>
      `${row["p_email"]}:${row["p_outcome"]}:${row["p_error_code"]}`
    ).join() ===
      "a@test.invalid:retry:SMTP_452,b@test.invalid:failed:SMTP_550,c@test.invalid:sent:null",
    JSON.stringify(h.finished),
  );
});

Deno.test("a lost connection releases the rest of the batch without sending it", async () => {
  const h = harness(
    [job("a@test.invalid"), job("b@test.invalid")],
    {
      "a@test.invalid": Object.assign(new Error("down"), {
        code: "ECONNECTION",
      }),
    },
  );
  await workerHandler(h.deps)(post());
  assert(h.sent.length === 0, "nothing sent");
  assert(
    h.finished.every((row) => row["p_outcome"] === "retry"),
    "both released for retry",
  );
});

Deno.test("ambiguous errors are never retried", () => {
  assert(
    classify(Object.assign(new Error(), { code: "ETIMEDOUT" })).outcome ===
      "failed",
    "timeout",
  );
  assert(classify(new Error("?")).outcome === "failed", "unknown");
  assert(
    classify(Object.assign(new Error(), { code: "EAUTH" })).outcome === "retry",
    "auth before send",
  );
});

Deno.test("rejects malformed queue rows without sending", async () => {
  const h = harness([{ ...job("a@test.invalid"), leaseToken: "x" }]);
  const response = await workerHandler(h.deps)(post());
  assert(response.status === 502 && h.sent.length === 0, "invalid job");
});

Deno.test("template escapes admin text, keeps safe links and adds the unsubscribe link", () => {
  const unsubscribeUrl = `${ORIGIN}/shop/unsubscribe?token=abc`;
  const email = renderNewsletter(job("a@test.invalid"), {
    origin: ORIGIN,
    projectUrl: PROJECT,
    unsubscribeUrl,
  });
  assert(
    !email.html.includes("<b>friend</b>") &&
      email.html.includes("&lt;b&gt;friend&lt;/b&gt;"),
    "escaped",
  );
  assert(email.html.includes("Winter &lt;sale&gt;"), "subject escaped");
  assert(
    email.html.includes(`href="${ORIGIN}/shop/new-arrivals"`),
    "site path resolved",
  );
  assert(
    email.html.includes(unsubscribeUrl) && email.text.includes(unsubscribeUrl),
    "unsubscribe link",
  );
  assert(email.html.includes('dir="ltr"') && email.language === "en", "ltr");
  assert(
    email.html.includes("product-images/newsletter/a.png"),
    "storage image kept",
  );

  const foreign = renderNewsletter(
    job("a@test.invalid", {
      imageUrl: "https://evil.example/x.png",
      ctaUrl: "javascript:alert(1)",
    }),
    { origin: ORIGIN, projectUrl: PROJECT, unsubscribeUrl },
  );
  assert(
    !foreign.html.includes("evil.example") &&
      !foreign.html.includes("javascript:"),
    "unsafe dropped",
  );
  assert(
    safeLink("http://x.test", ORIGIN) === null &&
      safeLink("//x.test", ORIGIN) === null,
    "safeLink",
  );
});

Deno.test("Arabic content is rendered right-to-left with Arabic labels", () => {
  const email = renderNewsletter(
    job("a@test.invalid", { subject: "تشكيلة جديدة", message: "مرحباً بكم" }),
    {
      origin: ORIGIN,
      projectUrl: PROJECT,
      unsubscribeUrl: `${ORIGIN}/shop/unsubscribe?token=abc`,
    },
  );
  assert(
    email.html.includes('dir="rtl"') && email.html.includes('lang="ar"'),
    "rtl",
  );
  assert(email.html.includes("إلغاء الاشتراك"), "arabic unsubscribe label");
  assert(contentLanguage("Sale", "مرحباً") === "en", "first letter decides");
});
