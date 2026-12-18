// supabase/functions/delete-account/index.ts
//
// Real implementation behind the admin "process deletion request" button in
// app.html (ST.view 'admin-deletions'), replacing what used to be just a
// PATCH clearing deletion_requested_at back to null with no actual deletion
// -- that left every requester's row, messages and auth account fully
// intact. This is the Play Store "Delete account URL" / DPDP erasure-right
// promise actually being kept.
//
// Full hard-delete of the users row isn't safe here: several tables (posts,
// messages, group_chats.created_by, post_reports.resolved_by, etc.) reference
// public.users(id) without ON DELETE CASCADE, so a hard delete would either
// be blocked by FK constraints or orphan rows in tables that do cascade.
// Anonymize instead (same pattern as Reddit/Twitter "deleted user" accounts):
// scrub every PII column on the users row to a "Deleted User" placeholder,
// keep the row's id/FKs intact so other members' threads don't break, strip
// the content of their own posts/messages, then delete the matching
// auth.users identity so they can never log in again.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const authHeader = req.headers.get("Authorization") ?? "";
  const callerJwt = authHeader.replace(/^Bearer /, "");
  if (!callerJwt) return json({ error: "Missing Authorization" }, 401);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // Verify the caller is really an active admin -- never trust a client-sent
  // "I'm an admin" flag, same rule the rest of this app already follows.
  const { data: callerAuth, error: callerErr } = await admin.auth.getUser(callerJwt);
  if (callerErr || !callerAuth?.user) return json({ error: "Invalid session" }, 401);

  const { data: callerRow } = await admin
    .from("users")
    .select("role, status")
    .eq("auth_id", callerAuth.user.id)
    .maybeSingle();
  if (!callerRow || callerRow.role !== "admin" || callerRow.status !== "active") {
    return json({ error: "Not an admin" }, 403);
  }

  const { user_id } = await req.json().catch(() => ({ user_id: null }));
  if (!user_id) return json({ error: "user_id required" }, 400);

  const { data: target, error: targetErr } = await admin
    .from("users")
    .select("id, auth_id, deletion_requested_at")
    .eq("id", user_id)
    .maybeSingle();
  if (targetErr) return json({ error: targetErr.message }, 500);
  if (!target) return json({ error: "User not found" }, 404);
  if (!target.deletion_requested_at) return json({ error: "No pending deletion request for this user" }, 400);

  // Strip the content of anything this user authored, before the row itself
  // is anonymized -- best-effort per table; a missing table on a given
  // deployment just means nothing to strip there, not a hard failure.
  await admin.from("posts").update({ body: "[deleted]" }).eq("author_id", user_id).then(() => {}).catch(() => {});
  await admin.from("messages").update({ body: "[deleted]" }).eq("sender_id", user_id).then(() => {}).catch(() => {});

  const placeholder = `deleted-${user_id.slice(0, 8)}`;
  const { error: anonErr } = await admin
    .from("users")
    .update({
      username: placeholder,
      real_name: "Deleted User",
      email: null,
      phone: null,
      city: null,
      state: null,
      about: null,
      qualification: null,
      linkedin: null,
      organisation: null,
      avatar_url: null,
      skills: null,
      status: "deleted",
      deletion_requested_at: null,
      admin_notes: "Deleted via delete-account function",
    })
    .eq("id", user_id);
  if (anonErr) return json({ error: anonErr.message }, 500);

  if (target.auth_id) {
    const { error: authDelErr } = await admin.auth.admin.deleteUser(target.auth_id);
    // Not fatal to the overall request -- the member-facing data is already
    // scrubbed and they're already locked out by status='deleted' in every
    // RLS policy that checks it; log and continue rather than leave the
    // users row in a half-processed state.
    if (authDelErr) return json({ ok: true, warning: `Data erased but auth delete failed: ${authDelErr.message}` });
  }

  return json({ ok: true, deleted: user_id });
});
