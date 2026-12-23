-- Newsletter: subscriber status/language/source, audience-based campaigns, throttled background
-- delivery and token unsubscribe that also works for customers who never subscribed.
-- Requires 20261126133005_newsletter_subscriptions and 20261223120000_newsletter_campaigns.
--
-- * No existing row is deleted. Existing subscribers become status 'active', locale 'en',
--   source 'footer' (the only signup form so far). Existing campaign/delivery rows are kept.
-- * The browser no longer inserts into newsletter_subscriptions directly: the storefront uses
--   subscribe_newsletter(), which validates, normalizes, reactivates and rate-limits.
-- * Audiences are computed only in newsletter_audience_recipients(); the live count and the
--   send snapshot both call it, so they can never disagree.
-- * An unsubscribed address is excluded from every audience, including order-based ones.
-- * Delivery is throttled by newsletter_settings and, when present, the order-email ledger,
--   because the Hostinger mailbox quota (100/day) is shared with order emails.
-- * No email is sent by this migration. Delivery needs the worker activation script in
--   supabase/manual/newsletter/.
begin;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

-- Trimmed, lower-cased address, or null when empty/invalid.
create function public.newsletter_normalize_email(p_email text)
returns text
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when candidate is not null
      and char_length(candidate) between 3 and 254
      and candidate ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    then candidate
  end
  from (select nullif(lower(btrim(coalesce(p_email, ''))), '') as candidate) normalized;
$$;

revoke all on function public.newsletter_normalize_email(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Subscribers
-- ---------------------------------------------------------------------------

alter table public.newsletter_subscriptions
  add column locale text not null default 'en' check (locale in ('en', 'ar')),
  add column source text not null default 'footer'
    check (source in ('footer', 'unsubscribe_link', 'admin')),
  add column status text not null default 'active' check (status in ('active', 'unsubscribed')),
  add column unsubscribed_at timestamptz,
  add column updated_at timestamptz not null default now();

alter table public.newsletter_subscriptions
  add constraint newsletter_subscriptions_status_consistent
    check ((status = 'unsubscribed') = (unsubscribed_at is not null));

-- People who unsubscribe from an order-based campaign are stored as unsubscribed without ever
-- having subscribed; their subscription date stays empty.
alter table public.newsletter_subscriptions alter column subscribed_at drop not null;

create index newsletter_subscriptions_status_idx
  on public.newsletter_subscriptions (status, subscribed_at desc);

-- Signups now go through subscribe_newsletter() only.
drop policy if exists newsletter_subscriptions_insert on public.newsletter_subscriptions;
revoke all on table public.newsletter_subscriptions from public, anon, authenticated;
grant all on table public.newsletter_subscriptions to service_role;

-- ---------------------------------------------------------------------------
-- Settings (single row) and rate-limit / send ledgers
-- ---------------------------------------------------------------------------

create table public.newsletter_settings (
  id boolean primary key default true check (id),
  -- Newsletter-only budgets. Order emails keep their own 60/day budget.
  max_per_hour integer not null default 10 check (max_per_hour between 0 and 1000),
  max_per_day integer not null default 30 check (max_per_day between 0 and 10000),
  -- Ceiling for the whole mailbox (newsletter + order emails) in 24 hours, below the
  -- provider limit so manual mailbox use keeps a margin.
  mailbox_daily_limit integer not null default 90 check (mailbox_daily_limit between 0 and 100000),
  batch_size integer not null default 10 check (batch_size between 1 and 50),
  max_attempts integer not null default 3 check (max_attempts between 1 and 6),
  client_salt text not null default gen_random_uuid()::text,
  updated_at timestamptz not null default now()
);

insert into public.newsletter_settings default values;

alter table public.newsletter_settings enable row level security;
revoke all on table public.newsletter_settings from public, anon, authenticated;
grant all on table public.newsletter_settings to service_role;

create table public.newsletter_signup_attempts (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  client_hash text,
  email text not null
);

create index newsletter_signup_attempts_created_idx on public.newsletter_signup_attempts (created_at);
create index newsletter_signup_attempts_client_idx on public.newsletter_signup_attempts (client_hash, created_at);
create index newsletter_signup_attempts_email_idx on public.newsletter_signup_attempts (email, created_at);

alter table public.newsletter_signup_attempts enable row level security;
revoke all on table public.newsletter_signup_attempts from public, anon, authenticated;
grant all on table public.newsletter_signup_attempts to service_role;

-- One row per SMTP attempt (claim), used for the hourly/daily budgets.
create table public.newsletter_send_attempts (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now()
);

create index newsletter_send_attempts_created_idx on public.newsletter_send_attempts (created_at);

alter table public.newsletter_send_attempts enable row level security;
revoke all on table public.newsletter_send_attempts from public, anon, authenticated;
grant all on table public.newsletter_send_attempts to service_role;

-- ---------------------------------------------------------------------------
-- Campaigns and deliveries (tables from 20261223120000, extended in place)
-- ---------------------------------------------------------------------------

alter table public.newsletter_campaigns
  add column audience text not null default 'all_subscribers'
    check (audience in ('all_subscribers', 'subscribed_no_orders', 'subscribed_with_orders', 'ordered_not_subscribed'));

alter table public.newsletter_campaigns alter column headline drop not null;

-- Campaigns are created and read only through the admin RPCs below.
drop policy if exists newsletter_campaigns_admin_select on public.newsletter_campaigns;
drop policy if exists newsletter_campaigns_admin_insert on public.newsletter_campaigns;
drop policy if exists newsletter_campaigns_admin_update_draft on public.newsletter_campaigns;
drop policy if exists newsletter_campaigns_admin_delete_draft on public.newsletter_campaigns;
revoke all on table public.newsletter_campaigns from public, anon, authenticated;
grant all on table public.newsletter_campaigns to service_role;

-- Recipients may be customers who are not subscribers, so the subscriber foreign key goes.
-- The address is a snapshot taken when the campaign is sent.
alter table public.newsletter_campaign_deliveries
  drop constraint if exists newsletter_campaign_deliveries_email_fkey;

alter table public.newsletter_campaign_deliveries
  drop constraint if exists newsletter_campaign_deliveries_status_check;

alter table public.newsletter_campaign_deliveries
  add constraint newsletter_campaign_deliveries_status_check
    check (status in ('pending', 'sending', 'sent', 'failed', 'skipped'));

alter table public.newsletter_campaign_deliveries
  add column locale text not null default 'en' check (locale in ('en', 'ar')),
  add column is_subscriber boolean not null default true,
  add column unsubscribe_token uuid not null default gen_random_uuid(),
  add column lease_token uuid,
  add column attempts integer not null default 0,
  add column next_attempt_at timestamptz not null default now(),
  add constraint newsletter_campaign_deliveries_unsubscribe_token_key unique (unsubscribe_token);

create index newsletter_campaign_deliveries_queue_idx
  on public.newsletter_campaign_deliveries (next_attempt_at)
  where status = 'pending';

create index newsletter_campaign_deliveries_email_idx
  on public.newsletter_campaign_deliveries (email)
  where status in ('pending', 'sending');

-- ---------------------------------------------------------------------------
-- Old functions from 20261223120000 (replaced below)
-- ---------------------------------------------------------------------------

drop function if exists public.admin_newsletter_subscriber_stats();
drop function if exists public.admin_list_newsletter_subscribers(text, integer, integer);
drop function if exists public.admin_newsletter_campaign_payload(uuid);
drop function if exists public.admin_start_newsletter_campaign(uuid);
drop function if exists public.claim_newsletter_deliveries(uuid, integer);
drop function if exists public.record_newsletter_deliveries(uuid, jsonb);
drop function if exists public.newsletter_unsubscribe(uuid);

-- ---------------------------------------------------------------------------
-- Audiences (the single source of truth for counts and sends)
-- ---------------------------------------------------------------------------

-- Distinct, normalized emails of every non-cancelled order, guest orders included.
-- The order's own checkout email wins; otherwise the linked customer account's email.
create function public.newsletter_order_emails()
returns table (email text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select distinct resolved.email
  from (
    select coalesce(
      public.newsletter_normalize_email(address.email),
      public.newsletter_normalize_email(profile.email)
    ) as email
    from public.orders customer_order
    left join public.order_shipping_addresses address on address.order_id = customer_order.id
    left join public.profiles profile on profile.id = customer_order.user_id
    where lower(btrim(coalesce(customer_order.status, ''))) not in ('cancelled', 'canceled')
  ) resolved
  where resolved.email is not null;
$$;

revoke all on function public.newsletter_order_emails() from public, anon, authenticated;

create function public.newsletter_audience_recipients(p_audience text)
returns table (email text, locale text, is_subscriber boolean)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if p_audience is null or p_audience not in (
    'all_subscribers', 'subscribed_no_orders', 'subscribed_with_orders', 'ordered_not_subscribed'
  ) then
    raise exception 'Invalid audience' using errcode = '22023';
  end if;

  return query
  with ordered as materialized (
    select ordered_email.email from public.newsletter_order_emails() ordered_email
  )
  select subscription.email, subscription.locale, true
  from public.newsletter_subscriptions subscription
  where p_audience <> 'ordered_not_subscribed'
    and subscription.status = 'active'
    and (
      p_audience = 'all_subscribers'
      or (p_audience = 'subscribed_no_orders'
        and not exists (select 1 from ordered where ordered.email = subscription.email))
      or (p_audience = 'subscribed_with_orders'
        and exists (select 1 from ordered where ordered.email = subscription.email))
    )
  union all
  -- Any subscription row (active or unsubscribed) excludes the address here: active people are
  -- subscribers, and unsubscribed people must never be emailed.
  select ordered.email, 'en'::text, false
  from ordered
  where p_audience = 'ordered_not_subscribed'
    and not exists (
      select 1 from public.newsletter_subscriptions subscription
      where subscription.email = ordered.email
    );
end;
$$;

revoke all on function public.newsletter_audience_recipients(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Shared unsubscribe (token link and admin action)
-- ---------------------------------------------------------------------------

create function public.newsletter_mark_unsubscribed(p_email text, p_locale text, p_source text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := public.newsletter_normalize_email(p_email);
  v_changed integer;
begin
  if v_email is null then
    return false;
  end if;

  -- Non-subscribers (order-based recipients) are stored as unsubscribed so every future
  -- audience excludes them; they are never stored as active.
  insert into public.newsletter_subscriptions as subscription
    (email, subscribed_at, locale, source, status, unsubscribed_at, updated_at)
  values (
    v_email, null,
    case when p_locale = 'ar' then 'ar' else 'en' end,
    p_source, 'unsubscribed', now(), now()
  )
  on conflict (email) do update
    set status = 'unsubscribed', unsubscribed_at = now(), updated_at = now()
    where subscription.status = 'active';

  get diagnostics v_changed = row_count;

  -- Stop any queued email to this address immediately.
  update public.newsletter_campaign_deliveries
  set status = 'skipped', error_code = 'UNSUBSCRIBED', lease_token = null
  where email = v_email and status = 'pending';

  return v_changed > 0;
end;
$$;

revoke all on function public.newsletter_mark_unsubscribed(text, text, text) from public, anon, authenticated;

-- Public: the unsubscribe link in every newsletter email. The token is the only credential.
-- Returns true for any known token (also when already unsubscribed), false otherwise.
create function public.newsletter_unsubscribe(p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text;
  v_locale text;
begin
  if p_token is null then
    return false;
  end if;

  select delivery.email, delivery.locale into v_email, v_locale
  from public.newsletter_campaign_deliveries delivery
  where delivery.unsubscribe_token = p_token;

  if v_email is null then
    select subscription.email, subscription.locale into v_email, v_locale
    from public.newsletter_subscriptions subscription
    where subscription.unsubscribe_token = p_token;
  end if;

  if v_email is null then
    return false;
  end if;

  perform public.newsletter_mark_unsubscribed(v_email, v_locale, 'unsubscribe_link');
  return true;
end;
$$;

revoke all on function public.newsletter_unsubscribe(uuid) from public;
grant execute on function public.newsletter_unsubscribe(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Public signup (footer)
-- ---------------------------------------------------------------------------

-- Returns 'subscribed', 'already_subscribed', 'resubscribed' or 'rate_limited'.
create function public.subscribe_newsletter(p_email text, p_locale text, p_source text default 'footer')
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := public.newsletter_normalize_email(p_email);
  v_headers jsonb;
  v_client text;
  v_client_hash text;
  v_salt text;
  v_previous text;
begin
  if v_email is null then
    raise exception 'Invalid email address' using errcode = '22023';
  end if;
  if p_locale is null or p_locale not in ('en', 'ar') then
    raise exception 'Invalid locale' using errcode = '22023';
  end if;
  if p_source is null or p_source not in ('footer') then
    raise exception 'Invalid source' using errcode = '22023';
  end if;

  -- Cloudflare's connecting-IP header is set by the platform edge; X-Forwarded-For is
  -- client-controlled and is never trusted. The IP is stored only as a salted hash.
  v_headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb;
  v_client := nullif(btrim(coalesce(v_headers ->> 'cf-connecting-ip', '')), '');
  select client_salt into v_salt from public.newsletter_settings where id;
  if v_client is not null then
    v_client_hash := encode(sha256(convert_to(coalesce(v_salt, '') || ':' || v_client, 'UTF8')), 'hex');
  end if;

  delete from public.newsletter_signup_attempts where created_at < now() - interval '1 day';

  if (v_client_hash is not null and (
        (select count(*) from public.newsletter_signup_attempts
          where client_hash = v_client_hash and created_at > now() - interval '10 minutes') >= 5
        or (select count(*) from public.newsletter_signup_attempts
          where client_hash = v_client_hash and created_at > now() - interval '1 day') >= 20))
    or (select count(*) from public.newsletter_signup_attempts
          where email = v_email and created_at > now() - interval '1 hour') >= 5
    or (select count(*) from public.newsletter_signup_attempts
          where created_at > now() - interval '1 hour') >= 500 then
    return 'rate_limited';
  end if;

  insert into public.newsletter_signup_attempts (client_hash, email) values (v_client_hash, v_email);

  select status into v_previous from public.newsletter_subscriptions where email = v_email for update;

  if v_previous = 'active' then
    return 'already_subscribed';
  end if;

  if v_previous = 'unsubscribed' then
    update public.newsletter_subscriptions
    set status = 'active', unsubscribed_at = null, subscribed_at = now(),
        locale = p_locale, source = p_source, updated_at = now()
    where email = v_email;
    return 'resubscribed';
  end if;

  insert into public.newsletter_subscriptions (email, subscribed_at, locale, source, status)
  values (v_email, now(), p_locale, p_source, 'active')
  on conflict (email) do nothing;
  return 'subscribed';
end;
$$;

revoke all on function public.subscribe_newsletter(text, text, text) from public, anon, authenticated;
grant execute on function public.subscribe_newsletter(text, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Admin RPCs (every one checks the admin role in the database)
-- ---------------------------------------------------------------------------

create function public.newsletter_require_admin()
returns void
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or public.newsletter_is_admin() is not true then
    raise exception 'Admin access is required.' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.newsletter_require_admin() from public, anon, authenticated;

-- Tab counts.
create function public.admin_newsletter_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.newsletter_require_admin();
  return jsonb_build_object(
    'activeSubscribers', (select count(*) from public.newsletter_subscriptions where status = 'active'),
    'subscribers', (select count(*) from public.newsletter_subscriptions),
    'campaigns', (select count(*) from public.newsletter_campaigns where status <> 'draft')
  );
end;
$$;

revoke all on function public.admin_newsletter_overview() from public, anon, authenticated;
grant execute on function public.admin_newsletter_overview() to authenticated;

create function public.admin_newsletter_subscribers(
  p_search text default '',
  p_status text default 'all',
  p_page integer default 1,
  p_size integer default 20
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_search text := lower(left(btrim(coalesce(p_search, '')), 120));
  v_result jsonb;
begin
  perform public.newsletter_require_admin();
  if p_page is null or p_page not between 1 and 100000
    or p_size is null or p_size not between 1 and 100
    or p_status is null or p_status not in ('all', 'active', 'unsubscribed') then
    raise exception 'Invalid subscriber list parameters' using errcode = '22023';
  end if;

  with ordered as materialized (
    select ordered_email.email from public.newsletter_order_emails() ordered_email
  ), filtered as (
    select subscription.*
    from public.newsletter_subscriptions subscription
    where (v_search = '' or strpos(subscription.email, v_search) > 0)
      and (p_status = 'all' or subscription.status = p_status)
  ), page as (
    select filtered.*
    from filtered
    order by coalesce(filtered.subscribed_at, filtered.unsubscribed_at) desc nulls last, filtered.email
    limit p_size offset (p_page::bigint - 1) * p_size
  )
  select jsonb_build_object(
    'total', (select count(*) from filtered),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'email', page.email,
        'locale', page.locale,
        'source', page.source,
        'status', page.status,
        'subscribedAt', page.subscribed_at,
        'unsubscribedAt', page.unsubscribed_at,
        'hasOrdered', exists (select 1 from ordered where ordered.email = page.email)
      ) order by coalesce(page.subscribed_at, page.unsubscribed_at) desc nulls last, page.email)
      from page
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.admin_newsletter_subscribers(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.admin_newsletter_subscribers(text, text, integer, integer) to authenticated;

create function public.admin_unsubscribe_newsletter_subscriber(p_email text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := public.newsletter_normalize_email(p_email);
begin
  perform public.newsletter_require_admin();
  if v_email is null or not exists (select 1 from public.newsletter_subscriptions where email = v_email) then
    raise exception 'Subscriber not found' using errcode = 'P0002';
  end if;
  return public.newsletter_mark_unsubscribed(v_email, null, 'admin');
end;
$$;

revoke all on function public.admin_unsubscribe_newsletter_subscriber(text) from public, anon, authenticated;
grant execute on function public.admin_unsubscribe_newsletter_subscriber(text) to authenticated;

create function public.admin_newsletter_audience_count(p_audience text)
returns integer
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.newsletter_require_admin();
  return (select count(*)::integer from public.newsletter_audience_recipients(p_audience));
end;
$$;

revoke all on function public.admin_newsletter_audience_count(text) from public, anon, authenticated;
grant execute on function public.admin_newsletter_audience_count(text) to authenticated;

-- p_id is generated by the browser once per compose dialog: retries and double clicks return
-- the already-queued campaign instead of sending twice.
create function public.admin_send_newsletter_campaign(
  p_id uuid,
  p_audience text,
  p_subject text,
  p_message text,
  p_cta_label text default null,
  p_cta_url text default null,
  p_image_url text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_subject text := btrim(coalesce(p_subject, ''));
  v_message text := btrim(coalesce(p_message, ''));
  v_cta_label text := nullif(btrim(coalesce(p_cta_label, '')), '');
  v_cta_url text := nullif(btrim(coalesce(p_cta_url, '')), '');
  v_image_url text := nullif(btrim(coalesce(p_image_url, '')), '');
  v_inserted integer;
  v_recipients integer;
begin
  perform public.newsletter_require_admin();

  if p_id is null or p_audience is null or p_audience not in (
    'all_subscribers', 'subscribed_no_orders', 'subscribed_with_orders', 'ordered_not_subscribed'
  ) then
    raise exception 'Invalid campaign' using errcode = '22023';
  end if;

  if exists (select 1 from public.newsletter_campaigns where id = p_id) then
    return jsonb_build_object(
      'id', p_id,
      'recipients', (select recipient_count from public.newsletter_campaigns where id = p_id),
      'duplicate', true
    );
  end if;

  if char_length(v_subject) not between 1 and 150 or v_subject ~ '[\r\n]'
    or char_length(v_message) not between 1 and 5000
    or (v_cta_label is null) <> (v_cta_url is null)
    or char_length(coalesce(v_cta_label, '')) > 40
    or (v_cta_url is not null and (char_length(v_cta_url) > 2000
      or v_cta_url !~ '^(https://[^[:space:]<>"]+|/[^/[:space:]<>"][^[:space:]<>"]*|/)$'))
    or (v_image_url is not null and (char_length(v_image_url) > 2000
      or v_image_url !~ '^https://[^[:space:]<>"]+$')) then
    raise exception 'Invalid campaign content' using errcode = '22023';
  end if;

  insert into public.newsletter_campaigns
    (id, kind, audience, subject, message, image_url, cta_label, cta_url, status, created_by, started_at)
  values
    (p_id, 'announcement', p_audience, v_subject, v_message, v_image_url, v_cta_label, v_cta_url,
     'sending', auth.uid(), now())
  on conflict (id) do nothing;

  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    -- A concurrent identical request won the race.
    return jsonb_build_object(
      'id', p_id,
      'recipients', (select recipient_count from public.newsletter_campaigns where id = p_id),
      'duplicate', true
    );
  end if;

  -- One delivery per person: the audience is already distinct by normalized email.
  insert into public.newsletter_campaign_deliveries (campaign_id, email, locale, is_subscriber)
  select p_id, recipient.email, recipient.locale, recipient.is_subscriber
  from public.newsletter_audience_recipients(p_audience) recipient
  on conflict do nothing;

  get diagnostics v_recipients = row_count;
  if v_recipients = 0 then
    raise exception 'No recipients for this audience' using errcode = 'P0002';
  end if;

  update public.newsletter_campaigns
  set recipient_count = v_recipients, updated_at = now()
  where id = p_id;

  -- Wake the worker when delivery has been activated (supabase/manual/newsletter);
  -- otherwise the queue simply waits. A dispatch outage never rolls back the campaign.
  if to_regprocedure('public.newsletter_dispatch_worker()') is not null then
    begin
      execute 'select public.newsletter_dispatch_worker()';
    exception when others then
      raise warning 'Newsletter dispatch unavailable; queued for the next scheduled run';
    end;
  end if;

  return jsonb_build_object('id', p_id, 'recipients', v_recipients, 'duplicate', false);
end;
$$;

revoke all on function public.admin_send_newsletter_campaign(uuid, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_send_newsletter_campaign(uuid, text, text, text, text, text, text)
  to authenticated;

-- Per-campaign delivery counters; status is derived from them.
create function public.newsletter_campaign_counts(p_campaign_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'recipients', count(*),
    'delivered', count(*) filter (where delivery.status = 'sent'),
    'sending', count(*) filter (where delivery.status in ('pending', 'sending')),
    'failed', count(*) filter (where delivery.status = 'failed'),
    'unsubscribed', count(*) filter (where delivery.status = 'skipped')
  )
  from public.newsletter_campaign_deliveries delivery
  where delivery.campaign_id = p_campaign_id;
$$;

revoke all on function public.newsletter_campaign_counts(uuid) from public, anon, authenticated;

create function public.admin_newsletter_campaigns(p_page integer default 1, p_size integer default 10)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.newsletter_require_admin();
  if p_page is null or p_page not between 1 and 100000 or p_size is null or p_size not between 1 and 100 then
    raise exception 'Invalid campaign list parameters' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'total', (select count(*) from public.newsletter_campaigns where status <> 'draft'),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', campaign.id,
          'subject', campaign.subject,
          'audience', campaign.audience,
          'status', campaign.status,
          'createdAt', coalesce(campaign.started_at, campaign.created_at),
          'completedAt', campaign.completed_at
        ) || public.newsletter_campaign_counts(campaign.id)
        order by coalesce(campaign.started_at, campaign.created_at) desc, campaign.id)
      from (
        select * from public.newsletter_campaigns
        where status <> 'draft'
        order by coalesce(started_at, created_at) desc, id
        limit p_size offset (p_page::bigint - 1) * p_size
      ) campaign
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_newsletter_campaigns(integer, integer) from public, anon, authenticated;
grant execute on function public.admin_newsletter_campaigns(integer, integer) to authenticated;

create function public.admin_newsletter_campaign(p_id uuid, p_page integer default 1, p_size integer default 20)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign jsonb;
begin
  perform public.newsletter_require_admin();
  if p_id is null or p_page is null or p_page not between 1 and 100000
    or p_size is null or p_size not between 1 and 100 then
    raise exception 'Invalid campaign parameters' using errcode = '22023';
  end if;

  select jsonb_build_object(
      'id', campaign.id,
      'subject', campaign.subject,
      'message', campaign.message,
      'audience', campaign.audience,
      'status', campaign.status,
      'ctaLabel', campaign.cta_label,
      'ctaUrl', campaign.cta_url,
      'imageUrl', campaign.image_url,
      'createdAt', coalesce(campaign.started_at, campaign.created_at),
      'completedAt', campaign.completed_at,
      'sentBy', coalesce(profile.full_name, profile.email, '')
    ) || public.newsletter_campaign_counts(campaign.id)
  into v_campaign
  from public.newsletter_campaigns campaign
  left join public.profiles profile on profile.id = campaign.created_by
  where campaign.id = p_id and campaign.status <> 'draft';

  if v_campaign is null then
    raise exception 'Campaign not found' using errcode = 'P0002';
  end if;

  return jsonb_build_object(
    'campaign', v_campaign,
    'deliveryActive', to_regprocedure('public.newsletter_dispatch_worker()') is not null,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
          'email', delivery.email,
          'isSubscriber', delivery.is_subscriber,
          'status', delivery.status,
          'attempts', delivery.attempts,
          'sentAt', delivery.sent_at,
          'errorCode', delivery.error_code
        ) order by delivery.email)
      from (
        select * from public.newsletter_campaign_deliveries
        where campaign_id = p_id
        order by email
        limit p_size offset (p_page::bigint - 1) * p_size
      ) delivery
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_newsletter_campaign(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.admin_newsletter_campaign(uuid, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- Worker RPCs (service_role only)
-- ---------------------------------------------------------------------------

create function public.newsletter_complete_campaigns()
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.newsletter_campaigns campaign
  set status = 'sent', completed_at = coalesce(campaign.completed_at, now()), updated_at = now()
  where campaign.status = 'sending'
    and not exists (
      select 1 from public.newsletter_campaign_deliveries delivery
      where delivery.campaign_id = campaign.id and delivery.status in ('pending', 'sending')
    );
$$;

revoke all on function public.newsletter_complete_campaigns() from public, anon, authenticated;

-- Claims at most the remaining hourly/daily budget. Every claim counts as one SMTP attempt.
create function public.claim_newsletter_emails(p_limit integer default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_settings public.newsletter_settings%rowtype;
  v_hour integer;
  v_day integer;
  v_order_day integer := 0;
  v_available integer;
  v_result jsonb;
begin
  -- The settings-row lock serializes concurrent workers so budgets cannot be overspent.
  select * into v_settings from public.newsletter_settings where id for update;

  -- A lease that expired without a result may or may not have reached the mail server.
  -- It is never retried automatically, so nobody can receive the same campaign twice.
  update public.newsletter_campaign_deliveries
  set status = 'failed', error_code = 'UNCERTAIN', lease_token = null
  where status = 'sending' and claimed_at < now() - interval '15 minutes';

  -- Recipients who unsubscribed after the campaign was queued.
  update public.newsletter_campaign_deliveries delivery
  set status = 'skipped', error_code = 'UNSUBSCRIBED', lease_token = null
  from public.newsletter_subscriptions subscription
  where delivery.status = 'pending'
    and subscription.email = delivery.email
    and subscription.status = 'unsubscribed';

  perform public.newsletter_complete_campaigns();

  delete from public.newsletter_send_attempts where created_at < now() - interval '2 days';
  select count(*) filter (where created_at > now() - interval '1 hour'),
         count(*) filter (where created_at > now() - interval '1 day')
  into v_hour, v_day
  from public.newsletter_send_attempts;

  -- Order emails share the mailbox: count their reservations when that ledger exists.
  if to_regclass('nestora_order_email.reservations') is not null then
    begin
      execute 'select count(*) from nestora_order_email.reservations where created_at > now() - interval ''1 day'''
        into v_order_day;
    exception when others then
      -- Unknown ledger shape: stay conservative and send nothing this run.
      return '[]'::jsonb;
    end;
  end if;

  v_available := least(
    coalesce(p_limit, v_settings.batch_size),
    v_settings.batch_size,
    v_settings.max_per_hour - v_hour,
    v_settings.max_per_day - v_day,
    v_settings.mailbox_daily_limit - v_day - coalesce(v_order_day, 0)
  );

  if v_available is null or v_available <= 0 then
    return '[]'::jsonb;
  end if;

  with candidates as (
    select delivery.campaign_id, delivery.email
    from public.newsletter_campaign_deliveries delivery
    join public.newsletter_campaigns campaign on campaign.id = delivery.campaign_id
    where delivery.status = 'pending'
      and delivery.next_attempt_at <= now()
      and campaign.status = 'sending'
    order by campaign.started_at, delivery.next_attempt_at, delivery.email
    limit v_available
    for update of delivery skip locked
  ), claimed as (
    update public.newsletter_campaign_deliveries delivery
    set status = 'sending', claimed_at = now(), attempts = delivery.attempts + 1,
        lease_token = gen_random_uuid()
    from candidates
    where delivery.campaign_id = candidates.campaign_id and delivery.email = candidates.email
    returning delivery.*
  ), ledger as (
    insert into public.newsletter_send_attempts (created_at)
    select now() from claimed
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'campaignId', claimed.campaign_id,
      'email', claimed.email,
      'locale', claimed.locale,
      'leaseToken', claimed.lease_token,
      'unsubscribeToken', claimed.unsubscribe_token,
      'subject', campaign.subject,
      'message', campaign.message,
      'ctaLabel', campaign.cta_label,
      'ctaUrl', campaign.cta_url,
      'imageUrl', campaign.image_url
    )), '[]'::jsonb)
  into v_result
  from claimed
  join public.newsletter_campaigns campaign on campaign.id = claimed.campaign_id;

  return v_result;
end;
$$;

revoke all on function public.claim_newsletter_emails(integer) from public, anon, authenticated;
grant execute on function public.claim_newsletter_emails(integer) to service_role;

-- p_outcome: 'sent' (accepted by the mail server), 'retry' (definitely not accepted, transient)
-- or 'failed'. Only the current lease holder can record a result.
create function public.finish_newsletter_email(
  p_campaign_id uuid,
  p_email text,
  p_lease_token uuid,
  p_outcome text,
  p_error_code text default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_max_attempts integer;
  v_changed integer;
begin
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'failed') then
    raise exception 'Invalid outcome' using errcode = '22023';
  end if;
  select max_attempts into v_max_attempts from public.newsletter_settings where id;

  update public.newsletter_campaign_deliveries delivery
  set status = case
        when p_outcome = 'sent' then 'sent'
        when p_outcome = 'retry' and delivery.attempts < coalesce(v_max_attempts, 3) then 'pending'
        else 'failed'
      end,
      sent_at = case when p_outcome = 'sent' then now() else null end,
      error_code = case when p_outcome = 'sent' then null
        else left(coalesce(nullif(p_error_code, ''), 'SEND_FAILED'), 60) end,
      next_attempt_at = case when p_outcome = 'retry'
        then now() + make_interval(mins => 15 * delivery.attempts) else delivery.next_attempt_at end,
      lease_token = null
  where delivery.campaign_id = p_campaign_id
    and delivery.email = p_email
    and delivery.lease_token = p_lease_token
    and delivery.status = 'sending';

  get diagnostics v_changed = row_count;
  perform public.newsletter_complete_campaigns();
  return v_changed > 0;
end;
$$;

revoke all on function public.finish_newsletter_email(uuid, text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.finish_newsletter_email(uuid, text, uuid, text, text) to service_role;

notify pgrst, 'reload schema';

commit;
