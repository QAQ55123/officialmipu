import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { resolveStore } from "@/lib/stores";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  const supabase = getSupabaseAdmin();
  // 前台會帶 ?store=代碼，只回那間店的分類；沒帶 store 參數（後台）維持回全部
  const { searchParams } = new URL(req.url);
  let query = supabase
    .from("categories")
    .select("id, name, parent_id, sort_order, created_at, is_gift_category")
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true });
  if (searchParams.has("store")) {
    const store = await resolveStore(supabase, searchParams.get("store"));
    if (store) query = query.eq("store_id", store.id);
  }
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json(
    {
      categories: (data || []).map((c) => ({
        id: c.id,
        name: c.name,
        parentId: c.parent_id,
        createdAt: c.created_at,
        sortOrder: c.sort_order,
        isGiftCategory: !!c.is_gift_category,
      })),
    },
    { headers: { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" } }
  );
}
