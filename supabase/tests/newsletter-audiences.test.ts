// Runs the real newsletter migrations in an in-memory Postgres (PGlite) on top of minimal
// stubs of the existing tables they reference. No network, mail server or real data is used.
//   deno test --allow-read --allow-env supabase/tests/newsletter-audiences.test.ts
import { PGlite } from "npm:@electric-sql/pglite@0.3.14";

const MIGRATIONS = [
  "20261126133005_newsletter_subscriptions.sql",
  "20261223120000_newsletter_campaigns.sql",
  "20261223150000_newsletter_audiences.sql",
  "20261223170000_newsletter_signup_requires_login.sql",
];

const ADMIN = "00000000-0000-4000-8000-000000000001";
const CUSTOMER = "00000000-0000-4000-8000-000000000002";
const ACCOUNT_ONLY = "00000000-0000-4000-8000-000000000003";

const STUBS = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable
  as $$ select coalesce(nullif(current_setting('test.jwt', true), ''), '{}')::jsonb $$;
create table public.roles (id serial primary key, name text not null);
create table public.profiles (
  id uuid primary key, email text, full_name text, role_id integer references public.roles(id),
  is_active boolean not null default true
);
create table public.orders (id uuid primary key default gen_random_uuid(), user_id uuid, status text);
create table public.order_shipping_addresses (order_id uuid unique references public.orders(id), email text);
create table public.discounts (
  id uuid primary key, code text, discount_type text, discount_value numeric,
  minimum_order_amount numeric, end_date timestamptz, is_active boolean
);
create table public.products (
  id uuid primary key, name text, slug text, image_url text, price numeric, sale_price numeric, is_active boolean
);
grant usage on schema public, auth to anon, authenticated, service_role;
grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
insert into public.roles (name) values ('admin'), ('customer');
insert into auth.users values ('${ADMIN}'), ('${CUSTOMER}'), ('${ACCOUNT_ONLY}');
insert into public.profiles (id, email, full_name, role_id) values
  ('${ADMIN}', 'owner@test.invalid', 'Owner', 1),
  ('${CUSTOMER}', 'customer@test.invalid', 'Customer', 2),
  ('${ACCOUNT_ONLY}', '  Account.Only@Test.Invalid ', 'Account only', 2);
`;

function assertEquals<T>(actual: T, expected: T, message = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\nexpected ${e}\nactual   ${a}`);
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if (pattern.test(String((error as Error).message))) return;
    throw error;
  }
  throw new Error(`Expected rejection matching ${pattern}`);
}

async function setup(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(STUBS);
  const root = new URL("../migrations/", import.meta.url);
  for (const file of MIGRATIONS) {
    await db.exec(await Deno.readTextFile(new URL(file, root)));
  }
  return db;
}

async function asAdmin<T>(db: PGlite, sql: string, params: unknown[] = []): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.exec(`set local role authenticated; select set_config('test.uid', '${ADMIN}', true);`);
    const result = await tx.query<{ value: T }>(sql, params);
    return result.rows[0]?.value as T;
  });
}

async function addOrder(db: PGlite, email: string | null, status = "delivered", userId: string | null = null) {
  const { rows } = await db.query<{ id: string }>(
    "insert into public.orders (user_id, status) values ($1, $2) returning id",
    [userId, status],
  );
  await db.query(
    "insert into public.order_shipping_addresses (order_id, email) values ($1, $2)",
    [rows[0].id, email],
  );
}

async function addSubscriber(db: PGlite, email: string, status: "active" | "unsubscribed", locale = "en") {
  await db.query(
    `insert into public.newsletter_subscriptions (email, locale, status, unsubscribed_at)
     values ($1, $2, $3, case when $3 = 'unsubscribed' then now() end)`,
    [email, locale, status],
  );
}

async function audience(db: PGlite, name: string): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>(
    "select email from public.newsletter_audience_recipients($1) order by email",
    [name],
  );
  return rows.map((row) => row.email);
}

/**
 * Fixture:
 *  active.ordered@     subscriber, guest order typed as "  ACTIVE.Ordered@Test.invalid "
 *  active.never@       subscriber, no orders
 *  active.cancelled@   subscriber whose only order is cancelled  -> never ordered
 *  active.mixed@       subscriber with one cancelled and one pending order -> ordered
 *  gone@               UNSUBSCRIBED, with several orders           -> never emailed
 *  guest@              two guest orders, different capitalisation  -> ordered, not subscribed, once
 *  account.only@       account order with no checkout email (profile email fallback)
 *  cancelled.guest@    only a "Cancelled" (capitalised) guest order -> excluded
 *  orders with an empty or invalid email are skipped.
 */
async function seed(db: PGlite): Promise<void> {
  await addSubscriber(db, "active.ordered@test.invalid", "active");
  await addSubscriber(db, "active.never@test.invalid", "active", "ar");
  await addSubscriber(db, "active.cancelled@test.invalid", "active");
  await addSubscriber(db, "active.mixed@test.invalid", "active");
  await addSubscriber(db, "gone@test.invalid", "unsubscribed");

  await addOrder(db, "  ACTIVE.Ordered@Test.invalid ");
  await addOrder(db, "active.cancelled@test.invalid", "cancelled");
  await addOrder(db, "Active.Mixed@test.invalid", "canceled");
  await addOrder(db, "active.mixed@test.invalid", "pending");
  await addOrder(db, "gone@test.invalid", "delivered");
  await addOrder(db, "GONE@test.invalid", "processing");
  await addOrder(db, "guest@test.invalid", "pending");
  await addOrder(db, "Guest@TEST.invalid", "delivered");
  await addOrder(db, null, "delivered", ACCOUNT_ONLY);
  await addOrder(db, "cancelled.guest@test.invalid", "Cancelled");
  await addOrder(db, "", "delivered");
  await addOrder(db, "not-an-email", "delivered");
}

Deno.test("audiences: all four are computed with normalization, cancellations and unsubscribes", async () => {
  const db = await setup();
  await seed(db);

  assertEquals(await audience(db, "all_subscribers"), [
    "active.cancelled@test.invalid",
    "active.mixed@test.invalid",
    "active.never@test.invalid",
    "active.ordered@test.invalid",
  ], "all subscribers");
  assertEquals(await audience(db, "subscribed_no_orders"), [
    "active.cancelled@test.invalid",
    "active.never@test.invalid",
  ], "subscribed, never ordered");
  assertEquals(await audience(db, "subscribed_with_orders"), [
    "active.mixed@test.invalid",
    "active.ordered@test.invalid",
  ], "subscribed and ordered");
  assertEquals(await audience(db, "ordered_not_subscribed"), [
    "account.only@test.invalid",
    "guest@test.invalid",
  ], "ordered, not subscribed");

  await rejects(audience(db, "everyone"), /Invalid audience/);
  await db.close();
});

Deno.test("audiences: the admin count equals the queued send for every audience", async () => {
  const db = await setup();
  await seed(db);
  const audiences = ["all_subscribers", "subscribed_no_orders", "subscribed_with_orders", "ordered_not_subscribed"];

  for (const [index, name] of audiences.entries()) {
    const count = await asAdmin<number>(db, "select public.admin_newsletter_audience_count($1) as value", [name]);
    const id = `10000000-0000-4000-8000-00000000000${index}`;
    const sent = await asAdmin<{ recipients: number }>(
      db,
      "select public.admin_send_newsletter_campaign($1, $2, 'Hello', 'Body') as value",
      [id, name],
    );
    assertEquals(sent.recipients, count, `${name} count`);
    const { rows } = await db.query<{ email: string }>(
      "select email from public.newsletter_campaign_deliveries where campaign_id = $1 order by email",
      [id],
    );
    assertEquals(rows.map((row) => row.email), await audience(db, name), `${name} snapshot`);
  }

  // The unsubscribed customer with orders is in no campaign at all.
  const { rows } = await db.query<{ n: number }>(
    "select count(*)::int as n from public.newsletter_campaign_deliveries where email = 'gone@test.invalid'",
  );
  assertEquals(rows[0].n, 0, "unsubscribed person never queued");
  await db.close();
});

Deno.test("send: a retried request id queues the campaign once; empty audiences are refused", async () => {
  const db = await setup();
  await seed(db);
  const id = "20000000-0000-4000-8000-000000000000";
  const first = await asAdmin<{ recipients: number; duplicate: boolean }>(
    db, "select public.admin_send_newsletter_campaign($1, 'all_subscribers', 'Hi', 'Body') as value", [id]);
  const second = await asAdmin<{ recipients: number; duplicate: boolean }>(
    db, "select public.admin_send_newsletter_campaign($1, 'all_subscribers', 'Hi', 'Body') as value", [id]);
  assertEquals([first.recipients, first.duplicate, second.recipients, second.duplicate], [4, false, 4, true]);
  const { rows } = await db.query<{ n: number }>("select count(*)::int as n from public.newsletter_campaign_deliveries");
  assertEquals(rows[0].n, 4, "no duplicate deliveries");

  await db.exec("update public.newsletter_subscriptions set status = 'unsubscribed', unsubscribed_at = now()");
  await rejects(
    asAdmin(db, "select public.admin_send_newsletter_campaign(gen_random_uuid(), 'all_subscribers', 'Hi', 'Body') as value"),
    /No recipients/,
  );
  await rejects(
    asAdmin(db, "select public.admin_send_newsletter_campaign(gen_random_uuid(), 'ordered_not_subscribed', 'Hi', 'Body', 'Shop', null) as value"),
    /Invalid campaign content/,
  );
  await rejects(
    asAdmin(db, "select public.admin_send_newsletter_campaign(gen_random_uuid(), 'ordered_not_subscribed', 'Hi', 'Body', 'Shop', 'javascript:alert(1)') as value"),
    /Invalid campaign content/,
  );
  await db.close();
});

Deno.test("permissions: customers and guests cannot use admin or worker functions", async () => {
  const db = await setup();
  await seed(db);
  for (const role of ["authenticated", "anon"]) {
    await rejects(
      db.transaction(async (tx) => {
        await tx.exec(`set local role ${role}; select set_config('test.uid', '${CUSTOMER}', true);`);
        await tx.query("select public.admin_newsletter_audience_count('all_subscribers')");
      }),
      /Admin access is required|permission denied/,
    );
    await rejects(
      db.transaction(async (tx) => {
        await tx.exec(`set local role ${role};`);
        await tx.query("select public.claim_newsletter_emails(10)");
      }),
      /permission denied/,
    );
    await rejects(
      db.transaction(async (tx) => {
        await tx.exec(`set local role ${role};`);
        await tx.query("select * from public.newsletter_subscriptions");
      }),
      /permission denied/,
    );
  }
  await db.close();
});

Deno.test("unsubscribe link: an order-only recipient is stored as unsubscribed and excluded everywhere", async () => {
  const db = await setup();
  await seed(db);
  const id = "30000000-0000-4000-8000-000000000000";
  await asAdmin(db, "select public.admin_send_newsletter_campaign($1, 'ordered_not_subscribed', 'Hi', 'Body') as value", [id]);
  const { rows } = await db.query<{ token: string }>(
    "select unsubscribe_token::text as token from public.newsletter_campaign_deliveries where email = 'guest@test.invalid'",
  );

  const ok = await db.transaction(async (tx) => {
    await tx.exec("set local role anon;");
    return (await tx.query<{ ok: boolean }>("select public.newsletter_unsubscribe($1) as ok", [rows[0].token])).rows[0].ok;
  });
  assertEquals(ok, true);
  const { rows: stored } = await db.query<{ status: string; source: string; subscribed_at: string | null }>(
    "select status, source, subscribed_at from public.newsletter_subscriptions where email = 'guest@test.invalid'",
  );
  assertEquals(stored, [{ status: "unsubscribed", source: "unsubscribe_link", subscribed_at: null }]);
  assertEquals(await audience(db, "ordered_not_subscribed"), ["account.only@test.invalid"]);
  assertEquals((await audience(db, "all_subscribers")).includes("guest@test.invalid"), false);

  // The pending delivery for that person is skipped, unknown tokens are refused.
  const { rows: delivery } = await db.query<{ status: string }>(
    "select status from public.newsletter_campaign_deliveries where email = 'guest@test.invalid'",
  );
  assertEquals(delivery[0].status, "skipped");
  const unknown = await db.query<{ ok: boolean }>("select public.newsletter_unsubscribe(gen_random_uuid()) as ok");
  assertEquals(unknown.rows[0].ok, false);
  await db.close();
});

Deno.test("subscribe: guests and anonymous sessions must log in first", async () => {
  const db = await setup();
  await rejects(
    db.transaction(async (tx) => {
      await tx.exec("set local role anon;");
      await tx.query("select public.subscribe_newsletter('guest@test.invalid', 'en', 'footer')");
    }),
    /permission denied/,
  );
  const anonymousSession = await db.transaction(async (tx) => {
    await tx.exec(`set local role authenticated; select set_config('test.uid', '${CUSTOMER}', true);
      select set_config('test.jwt', '{"is_anonymous": true}', true);`);
    return (await tx.query<{ result: string }>(
      "select public.subscribe_newsletter('guest@test.invalid', 'en', 'footer') as result",
    )).rows[0].result;
  });
  assertEquals(anonymousSession, "login_required");
  const { rows } = await db.query<{ n: number }>("select count(*)::int as n from public.newsletter_subscriptions");
  assertEquals(rows[0].n, 0, "nothing saved for guests");
  await db.close();
});

Deno.test("subscribe: normalizes, reports duplicates, reactivates and rate limits", async () => {
  const db = await setup();
  const subscribe = (email: string, locale = "en", ip = "198.51.100.7") =>
    db.transaction(async (tx) => {
      await tx.exec(`set local role authenticated; select set_config('test.uid', '${CUSTOMER}', true);
        select set_config('request.headers', '{"cf-connecting-ip":"${ip}"}', true);`);
      return (await tx.query<{ result: string }>(
        "select public.subscribe_newsletter($1, $2, 'footer') as result", [email, locale],
      )).rows[0].result;
    });

  assertEquals(await subscribe("  New.Reader@Test.Invalid "), "subscribed");
  assertEquals(await subscribe("new.reader@test.invalid", "en", "198.51.100.8"), "already_subscribed");
  await db.exec("update public.newsletter_subscriptions set status = 'unsubscribed', unsubscribed_at = now()");
  assertEquals(await subscribe("NEW.reader@test.invalid", "ar", "198.51.100.9"), "resubscribed");
  const { rows } = await db.query<{ email: string; status: string; locale: string; source: string }>(
    "select email, status, locale, source from public.newsletter_subscriptions",
  );
  assertEquals(rows, [{ email: "new.reader@test.invalid", status: "active", locale: "ar", source: "footer" }]);
  await rejects(subscribe("not-an-email"), /Invalid email/);

  // Five attempts per address per 10 minutes from one client, then rate limited.
  for (let index = 0; index < 5; index++) await subscribe(`burst${index}@test.invalid`, "en", "203.0.113.5");
  assertEquals(await subscribe("burst9@test.invalid", "en", "203.0.113.5"), "rate_limited");
  await db.close();
});

Deno.test("worker: budgets, lease fencing, retries and completion", async () => {
  const db = await setup();
  await seed(db);
  await db.exec("update public.newsletter_settings set max_per_hour = 3, batch_size = 10");
  const id = "40000000-0000-4000-8000-000000000000";
  await asAdmin(db, "select public.admin_send_newsletter_campaign($1, 'all_subscribers', 'Hi', 'Body') as value", [id]);

  type Job = { campaignId: string; email: string; leaseToken: string; subject: string };
  const claim = async () =>
    (await db.query<{ jobs: Job[] }>("select public.claim_newsletter_emails(null) as jobs")).rows[0].jobs;
  const finish = async (job: Job, outcome: string, token = job.leaseToken) =>
    (await db.query<{ ok: boolean }>(
      "select public.finish_newsletter_email($1, $2, $3, $4, 'X') as ok",
      [job.campaignId, job.email, token, outcome],
    )).rows[0].ok;

  const first = await claim();
  assertEquals(first.length, 3, "hourly budget caps the batch");
  assertEquals((await claim()).length, 0, "budget exhausted");
  assertEquals(await finish(first[0], "sent", crypto.randomUUID()), false, "foreign lease rejected");
  assertEquals(await finish(first[0], "sent"), true);
  assertEquals(await finish(first[0], "sent"), false, "a result is recorded once");
  await finish(first[1], "failed");
  await finish(first[2], "retry");

  // A recipient who unsubscribes while queued is skipped, not sent.
  await db.exec("update public.newsletter_settings set max_per_hour = 100");
  const remaining = (await db.query<{ email: string }>(
    "select email from public.newsletter_campaign_deliveries where status = 'pending' and attempts = 0",
  )).rows[0].email;
  await db.query("select public.newsletter_mark_unsubscribed($1, 'en', 'admin')", [remaining]);
  assertEquals((await claim()).length, 0, "retry waits for its backoff; the unsubscribed one is skipped");

  await db.exec("update public.newsletter_campaign_deliveries set next_attempt_at = now() where status = 'pending'");
  const retry = await claim();
  assertEquals(retry.map((job) => job.email), [first[2].email], "the transient failure is retried");
  await finish(retry[0], "sent");

  const counts = await asAdmin<{ campaign: Record<string, unknown> }>(
    db, "select public.admin_newsletter_campaign($1) as value", [id]);
  const { recipients, delivered, sending, failed, unsubscribed, status } = counts.campaign;
  assertEquals({ recipients, delivered, sending, failed, unsubscribed, status }, {
    recipients: 4, delivered: 2, sending: 0, failed: 1, unsubscribed: 1, status: "sent",
  });

  // The mailbox ceiling includes order emails when their ledger exists.
  await db.exec(`
    create schema nestora_order_email;
    create table nestora_order_email.reservations (created_at timestamptz not null default now());
    insert into nestora_order_email.reservations select now() from generate_series(1, 90);
  `);
  await asAdmin(db, "select public.admin_send_newsletter_campaign(gen_random_uuid(), 'ordered_not_subscribed', 'Hi', 'Body') as value");
  assertEquals((await claim()).length, 0, "shared mailbox limit reached");
  await db.close();
});
