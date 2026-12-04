# Nestora Home security rollout

## Supabase media permissions

The December 4 metadata review covered 45 public tables plus `storage.buckets`
and `storage.objects`. All 47 had RLS enabled. Public-table policy definitions
allow anonymous inserts for activity logging, contact messages, and newsletter
subscriptions. The review found no anonymous public-table UPDATE or DELETE policy.

Several media write policies granted access by bucket or sign-in status alone.
Review and apply `20261204120000_restrict_store_media_writes.sql` to staging first.
Verify that an active admin and super-admin can manage catalog media, that customers
can change their own avatars, and that the storefront can still load public media.
Confirm the live policy catalog after deploying the migration. The earlier
`40_deployed_hardening.proposed.sql` is a separate draft based on older metadata.
Refresh its preflight against the current database before considering that draft.

## Hostinger headers

Run `npm run build` and follow the upload and cache steps in
[the deployment guide](SEO-DEPLOYMENT.md). Merge the packaged `.htaccess` with any
domain-specific HTTPS rules in the document root. Use `curl.exe -I` to verify the
HTTPS homepage, a deep link, and a hashed worker JS response. Confirm a single
effective CSP on each response. The image-search worker's policy allows its model
CDN and WebAssembly. The page's policy allows Angular and PrimeNG inline styles,
external HTTPS product media, and the project's Supabase HTTPS and WebSocket URLs.
Check browser consoles after deployment while using sign-in, Google OAuth,
password recovery, product media, checkout, Realtime, and image search.

## Cloudflare

Export the current DNS zone. Import and compare web, MX, SPF, DKIM, and DMARC
records before changing nameservers. Proxy the storefront hostnames and keep mail
hosts DNS-only. Use Full (strict) TLS with the valid Hostinger origin certificate.
Enable the available managed WAF rules and verify the storefront, email delivery,
and PWA updates after cutover. Cache versioned assets and keep the app shell and
service-worker manifests eligible for revalidation. Check whether the Hostinger
plan supports restricting origin access to Cloudflare, especially if the origin
address has already been published. Supabase Auth uses its own origin, so its
rate limits must be configured separately.

## Auth rollout

Review the hosted project's Auth rate limits, password policy, and redirect
allowlist. Test customer password recovery with a designated test account. Require
strong, unique passwords for staff and use leaked-password protection if the plan
supports it. For application admin MFA, implement and stage TOTP enrollment and
challenge for both admin roles, then enforce `aal2` for privileged operations in
database policies, RPCs, and any privileged Edge Functions. Verify both roles can
complete the challenge and recover access before enforcing it in production.
