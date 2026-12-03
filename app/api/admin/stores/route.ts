import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession, requireOwnerSession } from "@/lib/adminAuth";
import { storeInputError } from "@/lib/stores";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 後台：店鋪清單（依前台選單順序） */
export async function GET(req: Request) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("stores")
    .select("id, name, slug, sort_order, created_at")
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({
    stores: (data || []).map((s: any) => ({ id: s.id, name: s.name, slug: s.slug, sortOrder: s.sort_order })),
  });
}

/** 新增店鋪（僅限最高權限）body: { name, slug, sortOrder? } */
export async function POST(req: Request) {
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

  const body = await req.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const slug = String(body.slug || "").trim().toLowerCase();
  const supabase = getSupabaseAdmin();
  const err = await storeInputError(supabase, name, slug);
  if (err) return NextResponse.json({ error: err }, { status: 400 });

  // 沒填順序就排在最後面
  let sortOrder = Number(body.sortOrder);
  if (!Number.isFinite(sortOrder)) {
    const { data: last } = await supabase.from("stores").select("sort_order").order("sort_order", { ascending: false }).limit(1);
    sortOrder = (last?.[0]?.sort_order ?? -1) + 1;
  }

  const { data, error } = await supabase.from("stores").insert({ name, slug, sort_order: sortOrder }).select().single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true, store: { id: data.id, name: data.name, slug: data.slug, sortOrder: data.sort_order } });
}
