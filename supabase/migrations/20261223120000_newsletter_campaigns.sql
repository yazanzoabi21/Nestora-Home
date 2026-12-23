begin;

-- Every subscriber gets an unguessable token for one-click unsubscribe links in campaign emails.
alter table public.newsletter_subscriptions
  add column unsubscribe_token uuid not null default gen_random_uuid();

alter table public.newsletter_subscriptions
  add constraint newsletter_subscriptions_unsubscribe_token_key unique (unsubscribe_token);

create function public.newsletter_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.profiles profile
    join public.roles role on role.id = profile.role_id
    where profile.id = auth.uid()
      and role.name in ('admin', 'super_admin')
      and profile.is_active = true
  );
$$;

revoke all on function public.newsletter_is_admin() from public, anon;
grant execute on function public.newsletter_is_admin() to authenticated;

-- Campaigns: drafts are editable by admins; sending state is only changed through RPCs.
create table public.newsletter_campaigns (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'announcement'
    check (kind in ('new_collection', 'new_products', 'discount', 'announcement')),
  subject text not null check (char_length(btrim(subject)) between 1 and 150 and subject !~ '[\r\n]'),
  headline text not null check (char_length(btrim(headline)) between 1 and 150),
  message text not null check (char_length(btrim(message)) between 1 and 5000),
  image_url text check (image_url is null or (image_url ~ '^https://' and char_length(image_url) <= 2048)),
  cta_label text check (cta_label is null or char_length(btrim(cta_label)) between 1 and 40),
  cta_url text check (
    cta_url is null
    or ((cta_url ~ '^https://' or cta_url ~ '^/[^/]') and char_length(cta_url) <= 2048)
  ),
  discount_id uuid references public.discounts(id) on delete set null,
  product_ids uuid[] not null default '{}' check (cardinality(product_ids) <= 6),
  status text not null default 'draft' check (status in ('draft', 'sending', 'sent')),
  recipient_count integer not null default 0,
  sent_count integer not null default 0,
  failed_count integer not null default 0,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz
);

create index newsletter_campaigns_created_at_idx on public.newsletter_campaigns (created_at desc);

alter table public.newsletter_campaigns enable row level security;

revoke all on table public.newsletter_campaigns from public, anon, authenticated;
grant select, delete on table public.newsletter_campaigns to authenticated;
grant insert (kind, subject, headline, message, image_url, cta_label, cta_url, discount_id, product_ids)
  on table public.newsletter_campaigns to authenticated;
grant update (kind, subject, headline, message, image_url, cta_label, cta_url, discount_id, product_ids, updated_at)
  on table public.newsletter_campaigns to authenticated;
grant all on table public.newsletter_campaigns to service_role;

create policy newsletter_campaigns_admin_select
  on public.newsletter_campaigns for select to authenticated
  using (public.newsletter_is_admin());

create policy newsletter_campaigns_admin_insert
  on public.newsletter_campaigns for insert to authenticated
  with check (public.newsletter_is_admin() and status = 'draft');

create policy newsletter_campaigns_admin_update_draft
  on public.newsletter_campaigns for update to authenticated
  using (public.newsletter_is_admin() and status = 'draft')
  with check (public.newsletter_is_admin() and status = 'draft');

create policy newsletter_campaigns_admin_delete_draft
  on public.newsletter_campaigns for delete to authenticated
  using (public.newsletter_is_admin() and status = 'draft');

-- Recipient snapshot taken when sending starts. Unsubscribing removes the subscriber's rows.
create table public.newsletter_campaign_deliveries (
  campaign_id uuid not null references public.newsletter_campaigns(id) on delete cascade,
  email text not null references public.newsletter_subscriptions(email) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  error_code text check (error_code is null or char_length(error_code) <= 60),
  claimed_at timestamptz,
  sent_at timestamptz,
  primary key (campaign_id, email)
);

create index newsletter_campaign_deliveries_status_idx
  on public.newsletter_campaign_deliveries (campaign_id, status);

alter table public.newsletter_campaign_deliveries enable row level security;
revoke all on table public.newsletter_campaign_deliveries from public, anon, authenticated;
grant all on table public.newsletter_campaign_deliveries to service_role;

-- Admin: subscriber totals.
create function public.admin_newsletter_subscriber_stats()
returns table (total_subscribers bigint, new_last_30_days bigint)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.newsletter_is_admin() then
    raise exception 'Admin access is required.';
  end if;

  return query
  select count(*), count(*) filter (where subscribed_at >= now() - interval '30 days')
  from public.newsletter_subscriptions;
end;
$$;

revoke all on function public.admin_newsletter_subscriber_stats() from public, anon;
grant execute on function public.admin_newsletter_subscriber_stats() to authenticated;

-- Admin: paged subscriber list (emails only; tokens are never exposed).
create function public.admin_list_newsletter_subscribers(
  p_search text default null,
  p_limit integer default 20,
  p_offset integer default 0
)
returns table (email text, subscribed_at timestamptz, total_count bigint)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_search text := nullif(lower(btrim(coalesce(p_search, ''))), '');
begin
  if not public.newsletter_is_admin() then
    raise exception 'Admin access is required.';
  end if;

  return query
  select subscription.email, subscription.subscribed_at, count(*) over ()
  from public.newsletter_subscriptions subscription
  where v_search is null or strpos(subscription.email, v_search) > 0
  order by subscription.subscribed_at desc, subscription.email
  limit least(greatest(coalesce(p_limit, 20), 1), 200)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;

revoke all on function public.admin_list_newsletter_subscribers(text, integer, integer) from public, anon;
grant execute on function public.admin_list_newsletter_subscribers(text, integer, integer) to authenticated;

-- Admin: render payload for a campaign, with live product and discount data.
create function public.admin_newsletter_campaign_payload(p_campaign_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_campaign public.newsletter_campaigns%rowtype;
begin
  if not public.newsletter_is_admin() then
    raise exception 'Admin access is required.';
  end if;

  select * into v_campaign from public.newsletter_campaigns where id = p_campaign_id;
  if not found then
    raise exception 'Campaign not found.';
  end if;

  return jsonb_build_object(
    'id', v_campaign.id,
    'kind', v_campaign.kind,
    'status', v_campaign.status,
    'subject', v_campaign.subject,
    'headline', v_campaign.headline,
    'message', v_campaign.message,
    'imageUrl', v_campaign.image_url,
    'ctaLabel', v_campaign.cta_label,
    'ctaUrl', v_campaign.cta_url,
    'discount', (
      select jsonb_build_object(
        'code', discount.code,
        'type', discount.discount_type,
        'value', discount.discount_value,
        'minimumOrderAmount', discount.minimum_order_amount,
        'endDate', discount.end_date
      )
      from public.discounts discount
      where discount.id = v_campaign.discount_id and discount.is_active = true
    ),
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', product.id,
        'name', product.name,
        'slug', product.slug,
        'imageUrl', product.image_url,
        'price', product.price,
        'salePrice', product.sale_price
      ) order by selected.position)
      from unnest(v_campaign.product_ids) with ordinality as selected(product_id, position)
      join public.products product on product.id = selected.product_id
      where product.is_active = true
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_newsletter_campaign_payload(uuid) from public, anon;
grant execute on function public.admin_newsletter_campaign_payload(uuid) to authenticated;

-- Admin: move a draft to sending and snapshot current subscribers. Idempotent while sending.
create function public.admin_start_newsletter_campaign(p_campaign_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_count integer;
begin
  if not public.newsletter_is_admin() then
    raise exception 'Admin access is required.';
  end if;

  select status into v_status
  from public.newsletter_campaigns
  where id = p_campaign_id
  for update;

  if not found then
    raise exception 'Campaign not found.';
  end if;

  if v_status <> 'draft' then
    return v_status;
  end if;

  insert into public.newsletter_campaign_deliveries (campaign_id, email)
  select p_campaign_id, subscription.email
  from public.newsletter_subscriptions subscription
  on conflict do nothing;

  get diagnostics v_count = row_count;

  update public.newsletter_campaigns
  set status = case when v_count = 0 then 'sent' else 'sending' end,
      recipient_count = v_count,
      started_at = now(),
      completed_at = case when v_count = 0 then now() else null end,
      updated_at = now()
  where id = p_campaign_id;

  return case when v_count = 0 then 'sent' else 'sending' end;
end;
$$;

revoke all on function public.admin_start_newsletter_campaign(uuid) from public, anon;
grant execute on function public.admin_start_newsletter_campaign(uuid) to authenticated;

-- Service: claim the next batch of recipients. Stale claims are failed, never re-sent, to avoid duplicates.
create function public.claim_newsletter_deliveries(p_campaign_id uuid, p_limit integer)
returns table (email text, unsubscribe_token uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.newsletter_campaign_deliveries delivery
  set status = 'failed', error_code = 'UNCERTAIN'
  where delivery.campaign_id = p_campaign_id
    and delivery.status = 'sending'
    and delivery.claimed_at < now() - interval '15 minutes';

  return query
  with claimed as (
    select delivery.email
    from public.newsletter_campaign_deliveries delivery
    join public.newsletter_campaigns campaign on campaign.id = delivery.campaign_id
    where delivery.campaign_id = p_campaign_id
      and delivery.status = 'pending'
      and campaign.status = 'sending'
    order by delivery.email
    limit least(greatest(coalesce(p_limit, 1), 1), 50)
    for update of delivery skip locked
  ), updated as (
    update public.newsletter_campaign_deliveries delivery
    set status = 'sending', claimed_at = now()
    from claimed
    where delivery.campaign_id = p_campaign_id and delivery.email = claimed.email
    returning delivery.email
  )
  select updated.email, subscription.unsubscribe_token
  from updated
  join public.newsletter_subscriptions subscription on subscription.email = updated.email;
end;
$$;

revoke all on function public.claim_newsletter_deliveries(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_newsletter_deliveries(uuid, integer) to service_role;

-- Service: record batch results and return progress. Completes the campaign when nothing is left.
create function public.record_newsletter_deliveries(p_campaign_id uuid, p_results jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sent integer;
  v_failed integer;
  v_remaining integer;
  v_total integer;
  v_status text;
begin
  update public.newsletter_campaign_deliveries delivery
  set status = case when result.ok then 'sent' else 'failed' end,
      sent_at = case when result.ok then now() else null end,
      error_code = case when result.ok then null else left(coalesce(result.error_code, 'SEND_FAILED'), 60) end
  from jsonb_to_recordset(coalesce(p_results, '[]'::jsonb)) as result(email text, ok boolean, error_code text)
  where delivery.campaign_id = p_campaign_id
    and delivery.email = result.email
    and delivery.status = 'sending';

  select
    count(*) filter (where status = 'sent'),
    count(*) filter (where status = 'failed'),
    count(*) filter (where status in ('pending', 'sending')),
    count(*)
  into v_sent, v_failed, v_remaining, v_total
  from public.newsletter_campaign_deliveries
  where campaign_id = p_campaign_id;

  update public.newsletter_campaigns
  set sent_count = v_sent,
      failed_count = v_failed,
      -- Unsubscribes during a send cascade-delete deliveries, so the live total is authoritative.
      recipient_count = v_total,
      status = case when v_remaining = 0 then 'sent' else status end,
      completed_at = case when v_remaining = 0 then coalesce(completed_at, now()) else completed_at end,
      updated_at = now()
  where id = p_campaign_id
  returning status into v_status;

  return jsonb_build_object(
    'status', v_status,
    'recipientCount', v_total,
    'sentCount', v_sent,
    'failedCount', v_failed,
    'remaining', v_remaining
  );
end;
$$;

revoke all on function public.record_newsletter_deliveries(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_newsletter_deliveries(uuid, jsonb) to service_role;

-- Public: unsubscribe with the token from a campaign email.
create function public.newsletter_unsubscribe(p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  delete from public.newsletter_subscriptions where unsubscribe_token = p_token;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

revoke all on function public.newsletter_unsubscribe(uuid) from public;
grant execute on function public.newsletter_unsubscribe(uuid) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
