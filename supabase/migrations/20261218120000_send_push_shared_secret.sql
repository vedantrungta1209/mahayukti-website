-- send-push was deployed with --no-verify-jwt (correct, since it's called
-- server-to-server by trigger_send_push(), not a user request) but that
-- left it with NO caller authentication at all: any unauthenticated POST
-- with a valid notification_id triggers a real device push. Exploitability
-- was bounded today (notification_select_own RLS means a member can only
-- ever learn IDs of their own notifications), but any future leak of a
-- notification_id (a log line, a referrer header, a bug) would turn into
-- unlimited unauthenticated push-spam to that specific person with no rate
-- limit. Closing it the same way the Razorpay webhook already proves out
-- in this codebase: a shared secret the trigger sends and the function
-- verifies. Supabase's managed Postgres doesn't allow ALTER DATABASE SET
-- for a custom GUC (permission denied, confirmed live), so the secret is
-- embedded directly in this SECURITY DEFINER function body instead --
-- same trust boundary as this schema already relies on elsewhere (only a
-- DB admin can read a function's source via pg_proc, same access level
-- needed to read the service-role key other functions already depend on).
create or replace function public.trigger_send_push()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
begin
  perform net.http_post(
    url := 'https://npyoyylrqprawyavnfvv.supabase.co/functions/v1/send-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-push-function-secret', '6954fd770c7882a052277c5119627ed16e94a3b2604934fbccb8568a4fa9c461'
    ),
    body := jsonb_build_object('notification_id', new.id)
  );
  return new;
end;
$function$;
