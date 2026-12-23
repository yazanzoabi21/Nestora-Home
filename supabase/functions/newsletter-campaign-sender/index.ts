import { siteOrigin } from "../order-email-worker/render.ts";
import { CallerRejected, senderHandler } from "./handler.ts";
import { createMailer } from "./smtp.ts";

const projectUrl = (): string => {
  const url = Deno.env.get("SUPABASE_URL");
  if (!url) throw new Error("SERVER_CONFIGURATION");
  return url;
};

async function postRpc(
  name: string,
  args: Record<string, unknown>,
  apikey: string,
  token: string,
): Promise<Response> {
  return await fetch(new URL(`/rest/v1/rpc/${name}`, projectUrl()), {
    method: "POST",
    headers: {
      apikey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000),
  });
}

Deno.serve(senderHandler({
  enabled: () =>
    Deno.env.get("NEWSLETTER_EMAIL_ENABLED") === "true" &&
    Boolean(Deno.env.get("SMTP_PASSWORD")) &&
    Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")),
  allowedOrigins: () =>
    (Deno.env.get("NEWSLETTER_ALLOWED_ORIGINS") ?? "https://nestorahomelb.com")
      .split(",").map((value) => value.trim()).filter(Boolean),
  siteOrigin: () =>
    siteOrigin(
      Deno.env.get("NEWSLETTER_SITE_URL") ??
        Deno.env.get("ORDER_EMAIL_SITE_URL") ?? "https://nestorahomelb.com/",
    ),
  projectUrl,
  async userRpc(name, args, caller) {
    const apikey = caller.apikey ?? Deno.env.get("SUPABASE_ANON_KEY");
    if (!apikey) throw new CallerRejected("MISSING_API_KEY");
    const response = await postRpc(name, args, apikey, caller.jwt);
    if (response.ok) return await response.json();
    const detail = await response.json().catch(() => null) as
      | { message?: unknown }
      | null;
    const message = typeof detail?.message === "string" ? detail.message : "";
    if (message === "Campaign not found.") return null;
    if (
      response.status === 401 || response.status === 403 ||
      message === "Admin access is required."
    ) throw new CallerRejected("ADMIN_REQUIRED");
    throw new Error("DATABASE_OPERATION_FAILED");
  },
  async serviceRpc(name, args) {
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!key) throw new Error("SERVER_CONFIGURATION");
    const response = await postRpc(name, args, key, key);
    if (!response.ok) throw new Error("DATABASE_OPERATION_FAILED");
    return await response.json();
  },
  mailer: createMailer,
}));
