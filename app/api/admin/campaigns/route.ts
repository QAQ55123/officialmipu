import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const supabase = getSupabaseAdmin();
  // 後台有選店鋪時（?storeId=）只回那間店的檔期；沒帶就回全部（出貨作業頁等用 id 找檔期的地方）
  const storeId = new URL(req.url).searchParams.get("storeId");
  let query = supabase.from("campaigns").select("*").order("sort_order", { ascending: true });
  if (storeId) query = query.eq("store_id", storeId);
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ campaigns: data });
}

const RATE_FIELDS = [
  "txn_bank_discount_gift_enabled", "txn_bank_discount_gift_rate",
  "txn_bank_discount_nogift_enabled", "txn_bank_discount_nogift_rate",
  "txn_bank_nodiscount_gift_enabled", "txn_bank_nodiscount_gift_rate",
  "txn_bank_nodiscount_nogift_enabled", "txn_bank_nodiscount_nogift_rate",
  "txn_cod_discount_gift_enabled", "txn_cod_discount_gift_rate",
  "txn_cod_discount_nogift_enabled", "txn_cod_discount_nogift_rate",
  "txn_cod_nodiscount_gift_enabled", "txn_cod_nodiscount_gift_rate",
  "txn_cod_nodiscount_nogift_enabled", "txn_cod_nodiscount_nogift_rate",
];

export async function POST(req: Request) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const body = await req.json();
  const name = String(body.name || "").trim();
  const opensAt = body.opensAt;
  const closesAt = body.closesAt;

  if (!name) return NextResponse.json({ error: "請輸入檔期名稱" }, { status: 400 });
  if (!opensAt || !closesAt) return NextResponse.json({ error: "請設定開放起訖時間" }, { status: 400 });
  if (new Date(opensAt) >= new Date(closesAt)) return NextResponse.json({ error: "結束時間必須晚於開始時間" }, { status: 400 });

  const insertRow: Record<string, any> = {
    name,
    opens_at: opensAt,
    closes_at: closesAt,
    cod_campaign_cap: body.codCampaignCap ?? null,
    gift_cod_campaign_cap: body.giftCodCampaignCap ?? null,
    per_user_cod_cap: body.perUserCodCap ?? null,
    per_user_gift_cod_cap: body.perUserGiftCodCap ?? null,
    checkout_gift_platform_id: body.checkoutGiftPlatformId ?? null,
    split_calc_fx_rate: body.splitCalcFxRate ?? null,
    shipping_cost_per_kg: body.shippingCostPerKg ?? null,
    gift_base_unit: body.giftBaseUnit ?? 100,
    vendor_order_gift_cap: body.vendorOrderGiftCap ?? null,
    fulfillment_status: body.fulfillmentStatus ?? null,
    store_id: body.storeId || undefined, // 後台目前選的店鋪；沒帶就由資料庫歸到預設店鋪
  };
  for (const f of RATE_FIELDS) {
    if (body.rates && f in body.rates) insertRow[f] = body.rates[f];
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("campaigns").insert(insertRow).select().single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ campaign: data });
}
