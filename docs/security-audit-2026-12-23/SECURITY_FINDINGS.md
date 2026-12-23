# Nestora Home – Security Findings (2026-12-23)

This list covers every security issue found in the code and the backend: Supabase database, Edge Functions and hosting.
Each item says **what is wrong**, **why it happens**, **how to fix it**, and **how to check the fix**.

How the review was done:

- A read-only review of the repository (frontend, `supabase/migrations`, `supabase/functions`, config).
- Read-only queries against the **live** Supabase project, run as `supabase_read_only_user` inside read-only transactions. Nothing was changed.
- One read-only HTTP request to `https://nestorahomelb.com` to check the response headers.
- No attack was actually performed. Live findings are based on the real function definitions, grants and policies.

Severity: 🔴 Critical / High · 🟠 Medium · 🟡 Low

| ID | Severity | Title | Area | Status |
|---|---|---|---|---|
| SEC-01 | 🔴 Critical | Admin can promote self to super admin; deactivated admin can re-activate | Database | ☐ Open |
| SEC-02 | 🔴 High | Security headers file (`.htaccess`) deleted from the repo | Hosting | ☐ Open |
| SEC-03 | 🟠 Medium | Five old checkout functions are still publicly callable | Database | ☐ Open |
| SEC-04 | 🟠 Medium | Dependencies with known vulnerabilities | Frontend | ☐ Open |
| SEC-05 | 🟠 Medium | CSV export formula injection | Frontend (admin) | ☐ Open |
| SEC-06 | 🟠 Medium | Newsletter: anyone can subscribe any email, no confirmation | Database / Email | ☐ Open |
| SEC-07 | 🟠 Medium | No MFA for admin accounts | Auth | ☐ Open |
| SEC-08 | 🟠 Medium | No rate limiting on anonymous writes (checkout, contact, newsletter) | Database / API | ☐ Open |
| SEC-09 | 🟠 Medium | SMTP probe Edge Function and its secrets still deployed | Edge Functions | ☐ Open |
| SEC-10 | 🟡 Low | IP throttle trusts a client-controlled header | Edge Functions | ☐ Open |
| SEC-11 | 🟡 Low | Newsletter emails lack one-click unsubscribe | Email | ☐ Open |
| SEC-12 | 🟡 Low | Broken `ss: unset …` response headers | Hosting | ☐ Open |
| SEC-13 | 🟡 Low | HSTS without `includeSubDomains` | Hosting | ☐ Open |
| SEC-14 | 🟡 Low | Functions callable by `anon` that should not be | Database | ☐ Open |
| SEC-15 | 🟡 Low | Live database differs from migrations (manual SQL, no history) | Process | ☐ Open |
| SEC-16 | 🟡 Low | Housekeeping (old logs, temp folders, unpinned `npx`) | Repo | ☐ Open |

---

## 🔴 SEC-01 – Admin can promote self to super admin; deactivated admin can re-activate

**Where (live database):**
- Table `public.profiles`
- Trigger function `public.prevent_customer_profile_privilege_changes()`
- Helpers `public.current_user_is_admin()` and `public.can_manage_customer_offers()`
- Table `public.roles`

**Cause.** Three things together create the problem:

1. **The grants are too wide.** On live, `anon` and `authenticated` both have table-level `UPDATE` and `DELETE` on `profiles`, which includes the `role_id` and `is_active` columns. They also have `INSERT/UPDATE/DELETE` on `roles`.
2. **The policies allow self-update.** "Users can update own profile" and "Customers can update own profile" let any signed-in user update their own row (`auth.uid() = id`).
3. **The trigger only protects customers.** It reads:
   ```sql
   if old_role_name = 'customer' and auth.role() <> 'service_role' then
     new.role_id := old.role_id; new.is_active := old.is_active; new.email := old.email;
   end if;
   ```
   When the user is `admin` or `super_admin`, nothing is protected.

**Impact:**
- Any `admin` can call `PATCH /rest/v1/profiles?id=eq.<own id>` with `{"role_id": "<super_admin role id>"}` and become super admin.
- A deactivated admin whose session is still valid can send `{"is_active": true}` and get access back.
- On top of that, `current_user_is_admin()` and `can_manage_customer_offers()` use `coalesce(p.is_active, true)`, so a `NULL` value counts as active.

Customers are **not** affected, because the trigger protects them.

**Fix.** Make a new migration, for example `supabase/migrations/2026122X000000_lock_profile_privileges.sql`.

Facts checked in the app before writing this:
- The app never changes `role_id` or `is_active` from the browser. The super-admin "admin-users" and "roles" pages are empty.
- Profile edits only send these fields:
  - `full_name`, `email`, `phone`, `avatar_url`, `avatar_media_id` (admin, from `admin-auth.service.ts`)
  - `full_name`, `phone`, `birthday`, `avatar_url`, `avatar_media_id` (customer, from `profile-update.util.ts`)

```sql
begin;

-- 0. Data first: no NULL activation flags may remain before helpers become strict.
--    Review the result and set true/false deliberately before applying step 3.
--    select id, email from public.profiles where is_active is null;

-- 1. Browser roles may only edit personal fields of profiles, and nothing in roles.
revoke insert, update, delete on table public.profiles from anon, authenticated;
grant update (full_name, email, phone, birthday, avatar_url, avatar_media_id)
  on table public.profiles to authenticated;
revoke insert, update, delete on table public.roles from anon, authenticated;

-- 2. Trigger: protect privileged fields for EVERY role when the change comes from the API.
--    (auth.role() is NULL in the SQL editor / migrations, so trusted maintenance still works.)
create or replace function public.prevent_customer_profile_privilege_changes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_role text;
begin
  if coalesce(auth.role(), '') not in ('anon', 'authenticated') then
    return new;
  end if;

  if new.role_id is distinct from old.role_id or new.is_active is distinct from old.is_active then
    raise exception 'Role and activation can only be changed by an administrator process.'
      using errcode = '42501';
  end if;

  select r.name into v_old_role from public.roles r where r.id = old.role_id;
  if v_old_role = 'customer' then
    new.email := old.email;  -- keep existing behaviour: customers cannot change email here
  end if;

  return new;
end;
$$;

-- 3. Helpers: only an explicitly active account counts.
create or replace function public.current_user_is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    join public.roles r on r.id = p.role_id
    where p.id = auth.uid()
      and lower(r.name::text) in ('admin', 'super_admin')
      and p.is_active is true
  );
$$;
-- can_manage_customer_offers(): same change. Replace `coalesce(p.is_active, true)`
-- with `p.is_active is true` and set search_path = ''. Keep the rest of its body as it is.
-- Also check private.is_admin() for the same coalesce pattern.

commit;
```

Notes:
- Inside a `SECURITY DEFINER` function, `current_user` is always the owner (`postgres`). **Do not** use `current_user` to detect trusted callers. Use `auth.role()`, as above.
- Make sure the trigger is `BEFORE UPDATE` on `public.profiles`. It already exists as `protect_customer_profile_privileges`.
- From now on, change roles and activation only from the SQL editor, or later through a dedicated super-admin RPC that checks `super_admin`.

**Check whether it was already abused (run this first):**
```sql
select p.id, p.email, r.name as role, p.is_active, p.updated_at
from public.profiles p join public.roles r on r.id = p.role_id
where r.name in ('admin', 'super_admin')
order by r.name, p.email;
```
Every row should be someone you expect. Any surprise is an incident: investigate it before fixing.

**Verify the fix:**
- As an admin JWT, `PATCH profiles` with `role_id` → `permission denied` (42501).
- As an admin JWT, `PATCH profiles` with `is_active` → denied.
- Admin and customer can still edit name, phone, avatar and birthday from the app.
- A deactivated admin (`is_active = false`) cannot load any admin page or call admin RPCs.
- Super admin and admin can still log in and use every admin screen.

---

## 🔴 SEC-02 – Security headers file (`.htaccess`) deleted from the repo

**Where:** `public/.htaccess`, deleted in commit `ba6ef72` ("header, login, sec", 2026-12-04). It is still referenced by `angular.json`, in the build assets.

**Cause.** The file that sets the security headers was removed from the repo. The live site is still protected **only** because the old copy is still on the Hostinger server. The headers in question are CSP, HSTS, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy` and `Permissions-Policy`.

**Impact.** The next clean deploy, or any time the document root is replaced, would silently remove:
- the Content-Security-Policy, which is your main protection against XSS;
- HSTS;
- clickjacking protection;
- the SPA rewrite, so deep links like `/shop/products/...` would return 404.

**Fix:**
1. Restore the file:
   ```bash
   git show ba6ef72^:public/.htaccess > public/.htaccess
   ```
2. Apply the changes from SEC-12 and SEC-13 to the restored file.
3. Commit it, run `npm run build`, and confirm that `dist/nestora-home/browser/.htaccess` exists.

**Verify:**
```bash
curl -I https://nestorahomelb.com/
curl -I https://nestorahomelb.com/shop/products/test
```
Both must return `200` with exactly one `content-security-policy` header, plus `strict-transport-security`, `x-frame-options` and `x-content-type-options`.

---

## 🟠 SEC-03 – Five old checkout functions are still publicly callable

**Where (live):** `public.place_customer_order` has **6 overloads**, all executable by `anon` and `authenticated`:

| Signature | Subtotal check | Idempotency (checkout token) |
|---|---|---|
| `(uuid,uuid,uuid,jsonb,jsonb,text)` | ❌ | ❌ |
| `(uuid,uuid,uuid,jsonb,jsonb,text,uuid,text,numeric)` | ✅ | ❌ |
| `(…,numeric,uuid)` | ✅ | ✅ |
| `(…,numeric,uuid,uuid[])` | ✅ | ✅ |
| `(…,numeric,uuid,uuid[],uuid[])` | ✅ | ✅ |
| `(…,numeric,uuid,uuid[],uuid[],uuid[])` (13 args) | ✅ | ✅ ← **the only one the app uses** |

**Cause.** Each checkout migration created a new overload, but the old public ones were never revoked. PostgreSQL treats different argument lists as different functions.

**Impact.** Anyone can call the old versions directly. Prices and discount codes are still validated on the server, so this is **not** a price bypass. However:
- the two oldest versions skip the idempotency check, so double-submits and replays can create duplicate orders and duplicate stock deductions;
- any business rule added only to newer versions is skipped.

**Fix (migration):**
```sql
revoke execute on function public.place_customer_order(uuid,uuid,uuid,jsonb,jsonb,text) from public, anon, authenticated;
revoke execute on function public.place_customer_order(uuid,uuid,uuid,jsonb,jsonb,text,uuid,text,numeric) from public, anon, authenticated;
revoke execute on function public.place_customer_order(uuid,uuid,uuid,jsonb,jsonb,text,uuid,text,numeric,uuid) from public, anon, authenticated;
revoke execute on function public.place_customer_order(uuid,uuid,uuid,jsonb,jsonb,text,uuid,text,numeric,uuid,uuid[]) from public, anon, authenticated;
revoke execute on function public.place_customer_order(uuid,uuid,uuid,jsonb,jsonb,text,uuid,text,numeric,uuid,uuid[],uuid[]) from public, anon, authenticated;
```
Internal calls between these functions keep working, because a `SECURITY DEFINER` function calls them as its owner. Do **not** drop them until the whole call chain is reviewed.

**Verify:**
- Query the anonymous privilege on each overload with `has_function_privilege('anon', …)`. Only the 13-argument version should return true.
- Place a guest order and a signed-in order, with and without a discount, a free gift and loyalty redemption. All should succeed.

---

## 🟠 SEC-04 – Dependencies with known vulnerabilities

**Where:** `package.json` / `package-lock.json`. `npm audit --omit=dev` reports 11 high and 5 moderate. Including dev dependencies: 5 critical, 28 high, 33 moderate.

**Cause.** Packages haven't been updated since the advisories were published.

| Package | Problem | Fix |
|---|---|---|
| `@angular/*` 21.2.17 | Sanitization bypass and XSS advisories (core, compiler, common, router) | `npm update @angular/core @angular/common @angular/compiler @angular/router @angular/forms @angular/platform-browser @angular/animations @angular/service-worker @angular/cdk` |
| `highcharts` 12.6.0 | `javascript:` in credits and prototype pollution (credits are disabled in the app, so the risk is low) | `npm update highcharts` |
| `dompurify` (through `jspdf`) | XSS bypasses | `npm update jspdf dompurify` |
| `tar`, `semver`, `parse5` | DoS (build tooling) | `npm audit fix` |
| `xlsx` 0.18.5 | Prototype pollution and ReDoS when **parsing**. The app only **writes** files, so the risk is low | Replace with the official build: `npm i https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`, or move to `exceljs` |
| `@huggingface/transformers` 3.x → `sharp` | libvips CVEs | Needs a major upgrade to 4.x. Test image search afterwards. |

**Verify:** `npm audit --omit=dev` shows no high or critical issues, or each remaining one has a written reason. Then run `npm run build`, `npm run test` and a manual smoke test: charts, PDF invoice, Excel export, image search.

---

## 🟠 SEC-05 – CSV export formula injection

**Where:**
- `src/app/features/admin/customers/customers.component.ts`, `csvCell()`, around line 459
- `src/app/data-access/services/payments.service.ts`, `csvCell()`, around line 410

**Cause.** Cells are quoted, but values that start with `=`, `+`, `-`, `@`, tab or carriage return are not neutralised. Excel and Sheets run those as formulas.

**Impact.** A customer can register with a name like `=HYPERLINK("https://evil.example","Click")`. When an admin opens `customers.csv`, the formula runs. This can be used for phishing or for leaking data from the spreadsheet.

**Fix.** Create one shared helper (for example `src/app/shared/utils/csv.util.ts`) and use it in both places, so the logic isn't duplicated:
```ts
export function csvCell(value: unknown): string {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
```
The XLSX export (`export-report.ts`, `aoa_to_sheet`) stores strings as text cells, not formulas, so it doesn't need this change.

**Verify:** create a test customer named `=1+1` and export the CSV. Excel should show the text `=1+1`, not `2`. Add a unit test for `csvCell`.

---

## 🟠 SEC-06 – Newsletter: anyone can subscribe any email, no confirmation

**Where:**
- `supabase/migrations/20261126133005_newsletter_subscriptions.sql`. Live: policy `newsletter_subscriptions_insert`, `with check (true)` for `anon, authenticated`.
- `src/app/features/customer/services/customer-newsletter.service.ts`

**Cause.** A subscription becomes active right away. Nothing proves that the owner of the email asked for it, and there's no throttling.

**Impact:**
- Bots or pranksters can add thousands of addresses.
- Campaigns then go to people who never agreed. They report spam, and the reputation of `info@nestorahomelb.com` drops. **That is the same mailbox that sends order emails**, so order emails start landing in spam too.
- Inserting an email that already exists returns a unique-violation error, which tells anyone whether that email is subscribed (email enumeration).
- Consent rules such as GDPR expect proof of opt-in.

**Fix (double opt-in):**
1. Add `confirmed_at timestamptz` and `confirm_token uuid default gen_random_uuid()` to `newsletter_subscriptions`.
2. Replace the direct table insert with a `SECURITY DEFINER` RPC `newsletter_subscribe(p_email text)`:
   - it uses `on conflict do nothing`;
   - it **always** returns the same success response, which removes the enumeration;
   - it applies a simple limit per email and per hour.

   Revoke `insert` on the table from `anon, authenticated` and drop the open policy.
3. Send a confirmation email through an Edge Function, reusing the existing SMTP code and the HTML escaping. The email contains `/shop/newsletter/confirm?token=…`.
4. Add `newsletter_confirm(p_token uuid)`, which sets `confirmed_at`. It should be triggered by a button click, like the existing unsubscribe page, so link scanners can't confirm.
5. In `admin_start_newsletter_campaign`, snapshot only rows `where confirmed_at is not null`. Count stats on confirmed rows only.
6. Delete unconfirmed rows older than 7 days, for example with a `pg_cron` job.

**Verify:**
- Subscribing an already-subscribed email returns the same response as a new one.
- An unconfirmed email never receives a campaign.
- Confirming twice is harmless.

---

## 🟠 SEC-07 – No MFA for admin accounts

**Where:** admin login (`admin-auth.service.ts`) and the admin checks in the database. Nothing in `src/` uses `mfa`, `aal2` or TOTP.

**Cause.** Admin access depends on a password only.

**Impact.** One phished or reused password gives full access to orders, customer personal data, the product catalog and discounts.

**Fix:**
1. Enable TOTP in Supabase: Dashboard → Auth → MFA.
2. In the admin profile page, add enrollment with `supabase.auth.mfa.enroll({ factorType: 'totp' })` (show the QR code, then verify).
3. At admin login, after the password, call `mfa.getAuthenticatorAssuranceLevel()`. If the user has a factor but `currentLevel` is `aal1`, require `mfa.challenge()` + `mfa.verify()`.
4. Once **every admin has enrolled**, enforce MFA in the database. Add `and (auth.jwt() ->> 'aal') = 'aal2'` to `current_user_is_admin()`, `newsletter_is_admin()` and the inline admin checks in the RPCs. If you don't, an attacker can skip the UI and call the API directly.
5. Write down a recovery process for when an admin loses their phone. Recovery should go through the SQL editor or service role.

**Verify:** an admin with only a password (`aal1`) gets denied by admin RPCs and policies. After entering the TOTP code, everything works.

---

## 🟠 SEC-08 – No rate limiting on anonymous writes

**Where (live):**
- `place_customer_order` (guest checkout)
- anonymous inserts into contact messages, `newsletter_subscriptions` and activity logging

**Cause.** The browser talks directly to `https://ojismppptyrivnxnkcux.supabase.co`, and nothing limits how many requests one client can make.

> Correction to the earlier chat summary: Cloudflare on `nestorahomelb.com` does **not** see these requests, because they go to the `supabase.co` domain. Cloudflare WAF rules alone cannot fix this.

**Impact:**
- A script can create many guest orders that reserve or deduct stock, which effectively makes products unavailable.
- A script can flood contact messages and the logs, and fill the database.

**Fix (choose one or combine):**
1. **Limits inside the database (simplest):**
   - Add a private table `private.api_rate_limits(key text, window_start timestamptz, hits int)` and a helper `private.hit_rate_limit(p_key text, p_max int, p_window interval)`.
   - Call it at the start of `place_customer_order` and of the subscribe and contact RPCs.
   - Build the key from the hashed client IP, `current_setting('request.headers', true)::json ->> 'x-forwarded-for'`, and/or the cart id or email.
   - Contact messages and newsletter must go through RPCs instead of direct table inserts for this to work.
2. **CAPTCHA:**
   - Add Cloudflare Turnstile or hCaptcha to guest checkout, contact and newsletter.
   - Verify the token in an Edge Function before calling the RPC with the service role.
   - Supabase Auth supports CAPTCHA natively for sign-up and sign-in: Dashboard → Auth → Bot protection.
3. **Business limits:**
   - Cap the number of unpaid guest orders per phone or email per day.
   - Automatically cancel unpaid guest orders after X hours, returning the stock.

**Verify:** about 30 checkout calls in one minute from one client get rejected after the limit. Normal customers are unaffected.

---

## 🟠 SEC-09 – SMTP probe Edge Function and its secrets still deployed

**Where (live):**
- Edge Function `hostinger-smtp-probe`: ACTIVE, `verify_jwt=false`
- Secrets: `SMTP_PROBE_ENABLED`, `SMTP_PROBE_EXPIRES_AT`, `SMTP_PROBE_RECIPIENT`, `SMTP_PROBE_RUN_ID`, `SMTP_PROBE_SEND_ENABLED`, `SMTP_PROBE_SEND_TOKEN`, `SMTP_PROBE_TOKEN`
- Repo: `supabase/functions/hostinger-smtp-probe/` and its block in `supabase/config.toml`

**Cause.** It was a one-time diagnostic tool and was never removed.

**Impact.** It's a public endpoint that can use your SMTP account. It's protected by a token compared in constant time, and by disabled gates. Even so, every extra endpoint and secret is something that can leak or be misconfigured later.

**Fix:**
```bash
npx supabase functions delete hostinger-smtp-probe --remote=ojismppptyrivnxnkcux
npx supabase secrets unset SMTP_PROBE_ENABLED SMTP_PROBE_EXPIRES_AT SMTP_PROBE_RECIPIENT SMTP_PROBE_RUN_ID SMTP_PROBE_SEND_ENABLED SMTP_PROBE_SEND_TOKEN SMTP_PROBE_TOKEN --remote=ojismppptyrivnxnkcux
```
Then remove `[functions.hostinger-smtp-probe]` from `supabase/config.toml`, and either delete the function folder or move it to an archive.

**Verify:** `npx supabase functions list` no longer shows it, and the order emails still work.

---

## 🟡 SEC-10 – IP throttle trusts a client-controlled header

**Where:** `supabase/functions/order-email-verification/index.ts`, in `ipHash()`.

**Cause.** It uses the **first** value of `X-Forwarded-For`. The client can set that value itself.

**Impact.** Small. An attacker can rotate fake IPs to avoid the per-IP limit. The per-order and per-email limits still apply.

**Fix:**
- On staging, log the raw `x-forwarded-for` header to confirm which entry the Supabase proxy appends.
- Then use the **right-most** entry added by the trusted proxy, or a platform header if Supabase provides one, instead of `split(",")[0]`.

**Verify:** sending a fake `X-Forwarded-For: 1.2.3.4` does not change the IP hash that gets stored.

---

## 🟡 SEC-11 – Newsletter emails lack one-click unsubscribe

**Where:** `supabase/functions/newsletter-campaign-sender/smtp.ts` and `handler.ts`.

**Cause.** The email has a `List-Unsubscribe` header but not `List-Unsubscribe-Post`, which RFC 8058 requires for one-click unsubscribe. The unsubscribe URL also points to an Angular page, and a static host cannot answer a `POST` to it.

**Impact.** Gmail and Yahoo require one-click unsubscribe from bulk senders. Without it, campaigns are likely to go to spam, which also hurts the mailbox's reputation (see SEC-06).

**Fix:**
1. Add a small Edge Function, for example `newsletter-unsubscribe`, that accepts `POST ?token=<uuid>` and calls `newsletter_unsubscribe` with the service role.
2. In `smtp.ts`, set the `List-Unsubscribe` URL to that function and add `headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click", ... }`.
3. Keep the visible footer link pointing to the existing `/shop/unsubscribe` page.

**Verify:** Gmail shows the "Unsubscribe" button next to the sender, and clicking it removes the subscription.

---

## 🟡 SEC-12 – Broken `ss: unset …` response headers

**Where:** the live site returns `ss: unset Content-Security-Policy`, `ss: unset platform` and `ss: unset panel`. These come from the old `.htaccess` lines `Header onsuccess unset …` / `Header always unset …`.

**Cause.** The Hostinger edge (`hcdn`) parses those directives incorrectly and outputs them as a header named `ss`.

**Impact.** Cosmetic and a small information leak. It also shows that those lines don't do what was intended.

**Fix.** In the restored `public/.htaccess` (SEC-02):
- delete the `Header onsuccess unset Content-Security-Policy` line, because `Header always set Content-Security-Policy` already replaces the value;
- delete the four `platform` / `panel` unset lines.

**Verify:** `curl -I https://nestorahomelb.com/` shows no `ss:` header and still exactly one CSP header.

---

## 🟡 SEC-13 – HSTS without `includeSubDomains`

**Where:** `public/.htaccess` (restored in SEC-02), header `Strict-Transport-Security: max-age=31536000`.

**Cause.** Subdomains aren't covered.

**Fix.** First confirm that **all** subdomains serve valid HTTPS. Mail hosts don't matter here, because HSTS only applies to browsers. Then use:
```
Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
```
Add `preload` only once you're sure, because removing a domain from the preload list is slow.

---

## 🟡 SEC-14 – Functions callable by `anon` that should not be

**Where (live):** Supabase grants `EXECUTE` on new `public` functions **directly** to `anon`, so `revoke … from public` alone doesn't remove it. Functions that are callable by `anon` but meant only for signed-in users:
- `submit_product_review`, `edit_own_product_review`
- `get_my_loyalty_balance`, `get_my_loyalty_points_history`, `get_my_redeemable_loyalty_products`
- `can_current_customer_use_discount`
- `record_product_view`. This is **drift**: the migration revoked `anon`, but live still allows it.

All of them check `auth.uid()` today, so this is not exploitable. It's defense in depth.

**Fix (migration):**
```sql
revoke execute on function public.submit_product_review(uuid, integer, text) from anon;
revoke execute on function public.edit_own_product_review(uuid, integer, text) from anon;
revoke execute on function public.get_my_loyalty_balance() from anon;
revoke execute on function public.get_my_loyalty_points_history(integer, integer) from anon;
revoke execute on function public.get_my_redeemable_loyalty_products(integer, integer) from anon;
revoke execute on function public.record_product_view(uuid) from anon;
-- can_current_customer_use_discount: confirm the guest checkout does not call it before revoking.
```
Rule for all future migrations: always write `revoke … from public, anon` (and `authenticated` too if the function is service-only).

---

## 🟡 SEC-15 – Live database differs from migrations

**Where:** live `supabase_migrations.schema_migrations` contains only **one** entry (`20261121172403`), while the repo has more than 50 migrations. SQL is applied manually in the SQL editor.

**Cause.** There's no single source of truth for what is deployed. This is how the SEC-01 fix stayed "proposed" for over a month, and how `record_product_view` drifted.

**Fix:**
- Apply every future change as a file in `supabase/migrations/`, using `npx supabase db push --remote=…` or the SQL editor followed by `npx supabase migration repair --status applied <version>`.
- Optionally, run `npx supabase db diff` against a fresh local database to list the existing drift.

**Verify:** `npx supabase migration list --remote=…` shows the same versions locally and remotely.

---

## 🟡 SEC-16 – Housekeeping

- Delete the old `phase2-*.log` and `phase3-*.log` files in the repo root, plus `.tmp/`, `tmp/` and `bff/` if they're no longer used. They're git-ignored, but they hold old build and test output.
- `.vscode/mcp.json` runs `npx -y @angular/cli mcp` without a version. Pin a version, for example `@angular/cli@21.2.11`, to avoid supply-chain surprises.
- Move the cached Supabase CLI binary at `…\npm-cache\_npx\aa8e5c70…\supabase.exe`, which is corrupted, out of scripts such as `configure-worker-secrets.ps1`. Use `npx supabase@<version>` instead.

---

## Manual checks (Supabase dashboard, not readable with the read-only DB user)

| Where | Expected |
|---|---|
| Advisors → Security Advisor | No red or orange items, or each one has a written reason |
| Auth → Providers → Email | "Confirm email" on, minimum password length at least 8 with character rules, **leaked password protection** on |
| Auth → URL Configuration | Redirect URLs limited to `https://nestorahomelb.com/**` (plus localhost for dev only) |
| Auth → Rate Limits | Sign-up, sign-in, OTP and reset limits set to reasonable values |
| Auth → Bot protection | CAPTCHA enabled (see SEC-08) |
| Auth → MFA | TOTP enabled (see SEC-07) |
| Settings → API | Exposed schemas only `public`, `graphql_public`. Max rows set (for example 1000) |
| Settings → Database | SSL enforced. Network restrictions on if the plan allows. Strong DB password |
| Settings → API Keys | Secret / `service_role` key used only in Edge Function secrets. Rotate it if it was ever shared |
| Database → Backups | Daily backups or PITR active. One restore tested |

---

## Already in good shape (no action)

- No secrets in the repo. The frontend uses only the publishable key.
- No `innerHTML` or `bypassSecurityTrust*`. Return URLs after login are allow-listed (no open redirect).
- Checkout prices, discounts, stock and loyalty are calculated on the server.
- Every public table has RLS enabled (verified live).
- Storage writes on `product-images`, `product-videos` and `media-library` require admin. Avatars are limited to the owner's folder (verified live).
- The order-email worker uses HMAC, a timestamp window and a one-time nonce. Email verification uses unbiased codes with request-size limits.
- Email rendering escapes HTML and blocks header injection. Newsletter unsubscribe needs an explicit click.
- The service worker doesn't cache API or personal data.

## Suggested order of work

1. **SEC-01**: run the "already abused?" query first, then the migration.
2. **SEC-02 + SEC-12 + SEC-13**: one `.htaccess` change.
3. **SEC-03 + SEC-14**: one revoke migration.
4. **SEC-09**: delete the probe.
5. **SEC-05**: small code change.
6. **SEC-04**: dependency updates, then a full smoke test.
7. **SEC-06 + SEC-11**: before the first real newsletter campaign is sent.
8. **SEC-07, SEC-08**: larger features. Plan them and test them on staging.
9. **SEC-15, SEC-16** and the manual dashboard checks.
