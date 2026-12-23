-- Enables real newsletter delivery. Run ONLY after:
--   1. migration 20261223150000_newsletter_audiences.sql is applied,
--   2. the newsletter-campaign-sender Edge Function is deployed with its secrets (README.md),
--   3. these two Vault secrets exist (Dashboard > Database > Vault):
--        newsletter_worker_url    https://<project-ref>.supabase.co/functions/v1/newsletter-campaign-sender
--        newsletter_worker_secret same random value as the NEWSLETTER_WORKER_SECRET function secret
-- Never paste real secret values into this repository. Safe to run again.
begin;

-- Only create missing extensions. Re-running CREATE EXTENSION on an installed pg_cron fires
-- Supabase's grant event trigger, which fails with 2BP01 "dependent privileges exist".
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then
    create extension pg_net with schema extensions;
  end if;
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    create extension pg_cron;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'newsletter_worker_url')
    or not exists (select 1 from vault.decrypted_secrets where name = 'newsletter_worker_secret') then
    raise exception 'Configure the two newsletter Vault secrets before activation';
  end if;
end $$;

-- Calls the worker only when something is due; the worker itself enforces the send budgets.
create or replace function public.newsletter_dispatch_worker()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.newsletter_campaign_deliveries
    where status = 'pending' and next_attempt_at <= now()
  ) then
    return;
  end if;

  perform net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'newsletter_worker_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-newsletter-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'newsletter_worker_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000
  );
end;
$$;

revoke all on function public.newsletter_dispatch_worker() from public, anon, authenticated;

-- One batch every five minutes. Budgets (newsletter_settings) cap the real sending rate.
select cron.unschedule(jobid) from cron.job where jobname = 'nestora-newsletter-emails';
select cron.schedule('nestora-newsletter-emails', '*/5 * * * *', 'select public.newsletter_dispatch_worker()');

commit;
