import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireOwnerSession } from "@/lib/adminAuth";
import { syncOrderRealtimeToPlanTab } from "@/lib/planSheetSync";
import { refundCodQuota } from "@/lib/util";
import { scheduleCostSync } from "@/lib/costSync";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 列出所有申請取消、還沒審核的訂單 */
export async function GET(req: Request) {
  try {
    requireOwnerSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("orders")
    .select("*, series(name), order_items(*)")
    .not("cancel_requested_at", "is", null)
    .order("cancel_requested_at", { ascending: true });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // 後台有選店鋪時（?storeId=）只列那間店的取消申請（看訂單的檔期；沒有檔期的舊訂單看系列）
  const storeId = new URL(req.url).searchParams.get("storeId");
  let rows = data || [];
  if (storeId) {
    const { data: camps } = await supabase.from("campaigns").select("id").eq("store_id", storeId);
    const { data: sers } = await supabase.from("series").select("id").eq("store_id", storeId);
    const campIds = new Set((camps || []).map((c: any) => c.id));
    const serIds = new Set((sers || []).map((x: any) => x.id));
    rows = rows.filter((o: any) => (o.campaign_id ? campIds.has(o.campaign_id) : serIds.has(o.series_id)));
  }

  return NextResponse.json({
    requests: rows.map((o: any) => ({
      orderNo: o.order_no,
      username: o.username,
      seriesName: o.series_name_snapshot || o.series?.name || "（系列已刪除）",
      payment: o.payment,
      cancelRequestedAt: o.cancel_requested_at,
      items: (o.order_items || []).map((it: any) => ({ name: it.product_name, style: it.style, qty: it.qty, subtotal: Number(it.subtotal) })),
      total: (o.order_items || []).reduce((s: number, it: any) => s + Number(it.subtotal), 0),
    })),
  });
}

/** 核准取消：真正刪除這張訂單 body: { orderNo } */
export async function POST(req: Request) {
  try {
    requireOwnerSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const body = await req.json();
  const orderNo = String(body.orderNo || "").trim();
  if (!orderNo) return NextResponse.json({ error: "缺少訂單編號" }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const { data: order } = await supabase.from("orders").select("id, campaign_id, campaigns(name)").eq("order_no", orderNo).maybeSingle();
  if (!order) return NextResponse.json({ error: "找不到這張訂單" }, { status: 404 });

  // 訂單要刪掉之前，先把它佔用的取付額度還給檔期（刪掉之後就查不到品項了）
  await refundCodQuota(supabase, order.id);

  const { error } = await supabase.from("orders").delete().eq("id", order.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const campaignName = (order as any).campaigns?.name;
  let syncWarning = "";
  if (order.campaign_id && campaignName) {
    try {
      await syncOrderRealtimeToPlanTab(order.campaign_id, campaignName);
      scheduleCostSync(order.campaign_id);
    } catch (e: any) {
      syncWarning = "已核准取消，但同步到 Google Sheet 失敗：" + (e?.message || "未知錯誤");
    }
  }
  return NextResponse.json({ ok: true, syncWarning: syncWarning || undefined });
}

/** 拒絕取消：清掉申請紀錄，訂單維持有效 body: { orderNo } */
export async function DELETE(req: Request) {
  try {
    requireOwnerSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const body = await req.json();
  const orderNo = String(body.orderNo || "").trim();
  if (!orderNo) return NextResponse.json({ error: "缺少訂單編號" }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from("orders").update({ cancel_requested_at: null }).eq("order_no", orderNo);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
