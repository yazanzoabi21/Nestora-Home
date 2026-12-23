-- Newsletter signup now requires a signed-in customer account (not a guest or anonymous session).
-- Requires 20261223150000_newsletter_audiences. Same function signature and return values,
-- plus 'login_required'. No data is changed; existing subscribers are kept.
-- Unsubscribe links in emails keep working without login (newsletter_unsubscribe is unchanged).
begin;

create or replace function public.subscribe_newsletter(p_email text, p_locale text, p_source text default 'footer')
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
  if auth.uid() is null
    or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    return 'login_required';
  end if;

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

-- Guests can no longer call it at all; signed-in customers can.
revoke all on function public.subscribe_newsletter(text, text, text) from public, anon, authenticated;
grant execute on function public.subscribe_newsletter(text, text, text) to authenticated;

notify pgrst, 'reload schema';

commit;
