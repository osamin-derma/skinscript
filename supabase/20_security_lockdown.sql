-- 20_security_lockdown.sql
-- Security hardening found in the 2026-11-20 review (Supabase Security Advisor
-- + a privilege audit). Run this in the SQL Editor.
--
-- Findings fixed here:
--  1. require_invite_code was left 'false' (open registration) after the Apple
--     demo account was created on 2026-11-07. Re-close it.
--  2. Several SECURITY DEFINER functions were callable by the `anon` role (the
--     default PUBLIC execute grant was never revoked), most importantly
--     generate_access_codes — an anonymous caller could mint unlimited valid
--     invite codes. Lock these down.

begin;

-- 1) Re-close registration (app is invite-only).
update public.app_settings set value = 'true' where key = 'require_invite_code';

-- 2) generate_access_codes: owner-only. Never callable from the client; the
--    owner runs it from the SQL Editor (postgres role, unaffected by these
--    grants). Revoke the implicit PUBLIC grant and both API roles.
revoke all on function public.generate_access_codes(integer, text, text)
  from public, anon, authenticated;

-- 3) Stats + device/session functions: signed-in users only, never anonymous.
revoke all on function public.cohort_stats()            from public, anon;
revoke all on function public.leaderboard()             from public, anon;
revoke all on function public.peer_stats()              from public, anon;
revoke all on function public.touch_device(text, integer, text) from public, anon;

grant execute on function public.cohort_stats()            to authenticated;
grant execute on function public.leaderboard()             to authenticated;
grant execute on function public.peer_stats()              to authenticated;
grant execute on function public.touch_device(text, integer, text) to authenticated;

commit;

-- NOTE: cohort_stats() returns owner-dashboard data. The UI gates it to the
-- owner, but any signed-in user can now still call the RPC directly. Confirm
-- cohort_stats() enforces `is_admin()` (or the owner id) INSIDE the function;
-- if it does not, add that check so a student can't pull cohort data via the API.
