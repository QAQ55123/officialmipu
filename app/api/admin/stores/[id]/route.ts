import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession, requireOwnerSession } from "@/lib/adminAuth";
import { storeInputError } from "@/lib/stores";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function auth(req: Request) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  try {
    requireOwnerSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 403 });
  }
  return null;
}

/** 修改店鋪名稱／代碼／順序（僅限最高權限） */
export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const denied = auth(req);
  if (denied) return denied;

  const body = await req.json().catch(() => ({}));
  const supabase = getSupabaseAdmin();
  const { data: cur } = await supabase.from("stores").select("id, name, slug").eq("id", params.id).maybeSingle();
  if (!cur) return NextResponse.json({ error: "找不到這間店鋪" }, { status: 404 });

  const name = "name" in body ? String(body.name || "").trim() : cur.name;
  const slug = "slug" in body ? String(body.slug || "").trim().toLowerCase() : cur.slug;
  const err = await storeInputError(supabase, name, slug, params.id);
  if (err) return NextResponse.json({ error: err }, { status: 400 });

  const updates: Record<string, any> = { name, slug };
  if ("sortOrder" in body) {
    const n = Number(body.sortOrder);
    if (!Number.isFinite(n)) return NextResponse.json({ error: "順序請填數字" }, { status: 400 });
    updates.sort_order = Math.trunc(n);
  }
  const { error } = await supabase.from("stores").update(updates).eq("id", params.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}

/** 刪除店鋪（僅限最高權限）：店裡還有分類、系列或檔期就不能刪，最後一間店也不能刪 */
export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const denied = auth(req);
  if (denied) return denied;

  const supabase = getSupabaseAdmin();
  const { count: storeCount } = await supabase.from("stores").select("id", { count: "exact", head: true });
  if ((storeCount || 0) <= 1) return NextResponse.json({ error: "至少要保留一間店鋪" }, { status: 400 });

  const used: string[] = [];
  for (const [table, label] of [["categories", "分類"], ["series", "系列"], ["campaigns", "檔期"]] as const) {
    const { count } = await supabase.from(table).select("id", { count: "exact", head: true }).eq("store_id", params.id);
    if ((count || 0) > 0) used.push(`${label} ${count} 個`);
  }
  if (used.length > 0) {
    return NextResponse.json({ error: `這間店還有${used.join("、")}，請先移除或搬到別間店再刪除` }, { status: 400 });
  }

  const { error } = await supabase.from("stores").delete().eq("id", params.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
