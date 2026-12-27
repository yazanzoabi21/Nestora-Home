-- Promo codes may only be used by a signed-in customer account.
-- The existing per-customer limit counts orders by user_id, so a guest order skipped it.
-- Every checkout overload stores the promo on public.orders, so one trigger covers them all.
-- Existing orders are not changed, and guest checkout without a promo code keeps working.
begin;

create or replace function public.require_account_for_order_discount()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.discount_id is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.discount_id is not distinct from old.discount_id then
    return new;
  end if;

  if new.user_id is null
    or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
  then
    raise exception 'Please sign in to use a promo code.';
  end if;
  return new;
end;
$$;

revoke all on function public.require_account_for_order_discount() from public, anon, authenticated;

drop trigger if exists require_account_for_order_discount on public.orders;
create trigger require_account_for_order_discount
before insert or update of discount_id on public.orders
for each row execute function public.require_account_for_order_discount();

commit;
