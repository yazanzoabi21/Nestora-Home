# Newsletter (Admin > Newsletter)

## Behaviour

- **Footer signup** calls `subscribe_newsletter(email, locale, 'footer')`. Emails are trimmed and
  lower-cased. Results: `subscribed`, `already_subscribed`, `resubscribed` (a previously
  unsubscribed address is reactivated) or `rate_limited` (5 per 10 min / 20 per day per
  Cloudflare client IP, stored only as a salted hash; 5 per hour per address; 500 per hour overall).
- **Audiences** are computed only in `newsletter_audience_recipients()`. The live count in the
  "New email" dialog and the recipient snapshot taken at send time both call it.
  - Order emails come from every non-cancelled order (guest orders included): the order's own
    checkout email (`order_shipping_addresses.email`), else the linked account's `profiles.email`.
    Emails are trimmed and compared case-insensitively. Empty/invalid ones are skipped.
  - `all_subscribers`: active subscribers. `subscribed_no_orders` / `subscribed_with_orders`:
    active subscribers without / with such an order. `ordered_not_subscribed`: order emails
    that have no row in `newsletter_subscriptions` at all.
  - An unsubscribed address is never included in any audience.
- **Sending** queues one delivery per person (unique per campaign) in the same transaction as the
  campaign. The dialog's request id makes retries and double clicks queue it once. The
  `newsletter-campaign-sender` worker claims small batches, sends one message per recipient
  (no shared To/Cc/Bcc) and records each result. A lease that ends without a result is marked
  failed (`UNCERTAIN`) and never resent. 4xx SMTP replies and connection failures are retried
  (3 attempts total); everything else fails for that recipient only.
- **"Delivered" = accepted by the Hostinger SMTP server.** There are no delivery/open webhooks.
- **Unsubscribe**: each delivery has its own random token. `/shop/unsubscribe?token=…` asks for a
  click, so link scanners cannot unsubscribe anyone. A person emailed through "Ordered, not
  subscribed" is saved as an unsubscribed row (no subscription date), which excludes them from
  every future audience. Queued emails to that address are skipped. Customers are not added
  to the subscriber list just because they were emailed.

## Mailbox quota (important)

Hostinger allows 100 messages per 24 h for `info@nestorahomelb.com`, and order emails budget 60
of them. Newsletter sending is therefore capped by `public.newsletter_settings`:
`max_per_hour = 10`, `max_per_day = 30`, plus `mailbox_daily_limit = 90` across newsletter and
order-email attempts (`nestora_order_email.reservations`). A list of 300 people therefore takes
about 10 days. For larger lists, upgrade the mailbox plan or use a bulk email provider, then
raise the limits with a reviewed `update public.newsletter_settings ...`.

## Activation

1. Apply `supabase/migrations/20261223150000_newsletter_audiences.sql` (requires
   `20261126133005` and `20261223120000`). It sends nothing. Deploy the Angular build at the same
   time: the new footer calls `subscribe_newsletter`, and the old direct table insert is revoked.
2. Edge Function secrets: `NEWSLETTER_WORKER_SECRET` (new random value, at least 32 characters),
   `NEWSLETTER_EMAIL_ENABLED=true` when ready. `SMTP_USERNAME`, `SMTP_PASSWORD` and
   `ORDER_EMAIL_SITE_URL` (or `NEWSLETTER_SITE_URL`) are reused from order emails.
3. Deploy `newsletter-campaign-sender` with the repository `config.toml` (`verify_jwt = false` is
   deliberate: the function checks `x-newsletter-secret` and takes no recipients or content
   from the caller).
4. Create Vault secrets `newsletter_worker_url` and `newsletter_worker_secret`, then review and
   run `10_activate-worker.proposed.sql`. This step enables real delivery (cron every 5 minutes).
5. `90_pause.sql` stops delivery; queued emails stay pending.

## Verification after activation

Use only addresses you control. Subscribe a test address from the footer in EN and AR, send to
"Subscribed, never ordered", check the email layout (RTL for Arabic text), button, image and
unsubscribe link, then confirm the address shows as Unsubscribed in Admin. Do not send to
"All subscribers" or "Ordered, not subscribed" until you intend to email real customers.

Tests (no network, no mail server):

```
cd supabase/tests && deno task test                               # audiences + SQL (PGlite)
cd supabase/functions/newsletter-campaign-sender && deno task test  # worker + template
```
