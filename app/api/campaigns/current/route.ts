import { NextResponse } from "next/server";
import { getSupabase, getSupabaseAdmin } from "@/lib/supabase";
import { resolveStore } from "@/lib/stores";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET /api/campaigns/current — 目前是否有開放中的檔期（2.5節：檔期只控制能不能買，不影響瀏覽）
// 若同時有多個檔期開放（理論上不常見），取最近開始的那個
// 多店鋪：每間店各自的檔期，?store=代碼 指定哪間店（沒帶就是預設店鋪）
export async function GET(req: Request) {
  const supabase = getSupabase();
  const now = new Date().toISOString();
  const { searchParams } = new URL(req.url);
  const store = await resolveStore(getSupabaseAdmin(), searchParams.get("store"));

  let query = supabase
    .from("campaigns")
    .select(
      "id, name, gift_base_unit, vendor_order_gift_cap, cod_campaign_cap, cod_campaign_used, " +
        "gift_cod_campaign_cap, gift_cod_campaign_used, per_user_cod_cap, per_user_gift_cod_cap, " +
        "txn_bank_discount_gift_enabled, txn_bank_discount_gift_rate, " +
        "txn_bank_discount_nogift_enabled, txn_bank_discount_nogift_rate, " +
        "txn_bank_nodiscount_gift_enabled, txn_bank_nodiscount_gift_rate, " +
        "txn_bank_nodiscount_nogift_enabled, txn_bank_nodiscount_nogift_rate, " +
        "txn_cod_discount_gift_enabled, txn_cod_discount_gift_rate, " +
        "txn_cod_discount_nogift_enabled, txn_cod_discount_nogift_rate, " +
        "txn_cod_nodiscount_gift_enabled, txn_cod_nodiscount_gift_rate, " +
        "txn_cod_nodiscount_nogift_enabled, txn_cod_nodiscount_nogift_rate"
    )
    .lte("opens_at", now)
    .gte("closes_at", now)
    .order("opens_at", { ascending: false })
    .limit(1);
  if (store) query = query.eq("store_id", store.id);
  const { data, error } = await query;

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const campaign = data?.[0] ?? null;
  return NextResponse.json({ campaign, isOpen: !!campaign, storeId: store?.id || null });
}
