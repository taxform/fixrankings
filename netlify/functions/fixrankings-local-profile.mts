// Local profile — GET / POST /app/api/local-profile?siteId=
// Owner-stated business fields used ONLY by the local.* audit checks
// (local.schema / local.nap / local.hours). No Google Business Profile
// data is used anywhere. POST { siteId, isLocal, businessName,
// businessPhone, businessAddress, businessHours } is gated by
// has_active_access() (v7 gated setLocalProfile).
// Env: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.

import {
  ERR,
  getAdminClient,
  getAuthedUser,
  getSubscription,
  isAccessActive,
  jsonResponse,
  logSafe,
  safeErrorTag,
} from "./fixrankings-shared.mts";

export default async (req: Request): Promise<Response> => {
  const user = await getAuthedUser(req);
  if (!user) return ERR.unauthorized();
  try {
    const admin = getAdminClient();
    if (req.method === "GET") {
      const siteId = new URL(req.url).searchParams.get("siteId") ?? "";
      if (!siteId) return ERR.invalidRequest();
      const { data, error } = await admin.from("sites")
        .select("id, is_local, business_name, business_phone, business_address, business_hours")
        .eq("owner_id", user.id).eq("id", siteId).maybeSingle();
      if (error) throw new Error("site_read_failed");
      if (!data) return jsonResponse(404, { error: "not_found" });
      return jsonResponse(200, {
        siteId: (data as Record<string, unknown>).id,
        isLocal: (data as Record<string, unknown>).is_local ?? false,
        businessName: (data as Record<string, unknown>).business_name ?? null,
        businessPhone: (data as Record<string, unknown>).business_phone ?? null,
        businessAddress: (data as Record<string, unknown>).business_address ?? null,
        businessHours: (data as Record<string, unknown>).business_hours ?? null,
      });
    }
    if (req.method !== "POST") return ERR.methodNotAllowed();
    if (!isAccessActive(await getSubscription(admin, user.id))) {
      return jsonResponse(402, { error: "subscription_required" });
    }
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return ERR.invalidRequest();
    }
    const siteId = body.siteId as string | undefined;
    if (!siteId) return ERR.invalidRequest();
    const patch: Record<string, unknown> = {
      is_local: body.isLocal === true,
      business_name: (body.businessName as string | undefined)?.trim() || null,
      business_phone: (body.businessPhone as string | undefined)?.trim() || null,
      business_address: (body.businessAddress as string | undefined)?.trim() || null,
      business_hours: (body.businessHours as string | undefined)?.trim() || null,
    };
    const { data, error } = await admin.from("sites").update(patch)
      .eq("owner_id", user.id).eq("id", siteId)
      .select("id, is_local, business_name, business_phone, business_address, business_hours")
      .single();
    if (error) throw new Error("site_write_failed");
    if (!data) return jsonResponse(404, { error: "not_found" });
    return jsonResponse(200, {
      siteId: (data as Record<string, unknown>).id,
      isLocal: (data as Record<string, unknown>).is_local ?? false,
      businessName: (data as Record<string, unknown>).business_name ?? null,
      businessPhone: (data as Record<string, unknown>).business_phone ?? null,
      businessAddress: (data as Record<string, unknown>).business_address ?? null,
      businessHours: (data as Record<string, unknown>).business_hours ?? null,
    });
  } catch (err) {
    logSafe("local_profile_error", safeErrorTag(err));
    return ERR.unavailable();
  }
};
