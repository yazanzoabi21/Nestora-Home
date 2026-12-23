-- Pauses newsletter delivery immediately. Queued emails stay pending and resume after
-- 10_activate-worker.proposed.sql is run again. Order emails are not affected.
begin;
select cron.unschedule(jobid) from cron.job where jobname = 'nestora-newsletter-emails';
drop function if exists public.newsletter_dispatch_worker();
commit;
-- To also stop a worker call that is already running, set the NEWSLETTER_EMAIL_ENABLED
-- function secret to false.
