import { siteOrigin } from "../order-email-worker/render.ts";
import { workerHandler } from "./handler.ts";
import { createMailer } from "./smtp.ts";

const required = (name: string): string => {
  const value = Deno.env.get(name);
  if (!value) throw new Error("SERVER_CONFIGURATION");
  return value;
};

// Invoked only by public.newsletter_dispatch_worker() (pg_cron/pg_net) with the shared secret.
// It accepts no recipients or content from the caller: everything comes from the database queue.
Deno.serve(workerHandler({
  enabled: () =>
    Deno.env.get("NEWSLETTER_EMAIL_ENABLED") === "true" &&
    Boolean(Deno.env.get("SMTP_PASSWORD")) &&
    Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")),
  secret: () => Deno.env.get("NEWSLETTER_WORKER_SECRET"),
  siteOrigin: () =>
    siteOrigin(
      Deno.env.get("NEWSLETTER_SITE_URL") ??
        Deno.env.get("ORDER_EMAIL_SITE_URL") ?? "https://nestorahomelb.com/",
    ),
  projectUrl: () => required("SUPABASE_URL"),
  async rpc(name, args) {
    const key = required("SUPABASE_SERVICE_ROLE_KEY");
    const response = await fetch(
      new URL(`/rest/v1/rpc/${name}`, required("SUPABASE_URL")),
      {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw new Error("DATABASE_OPERATION_FAILED");
    return await response.json();
  },
  mailer: createMailer,
}));
