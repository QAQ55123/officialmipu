import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession } from "@/lib/adminAuth";
import { loadCampaignShipping, checkShippingPicks } from "@/lib/shippingAvailability";
import { unitShippingFeeByOrderItem } from "@/lib/shippingFee";
import { scheduleCostSync, campaignIdOfOrderNo } from "@/lib/costSync";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** GET：列出這張訂單已經建立的出貨批次 */
export async function GET(req: Request, { params }: { params: { orderNo: string } }) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const supabase = getSupabaseAdmin();

  const { data: order } = await supabase.from("orders").select("id").eq("order_no", params.orderNo).maybeSingle();
  if (!order) return NextResponse.json({ error: "找不到這張訂單" }, { status: 404 });

  const { data: batches } = await supabase
    .from("shipping_batches")
    .select("*")
    .eq("order_id", order.id)
    .order("created_at", { ascending: true });

  const batchIds = (batches || []).map((b) => b.id);
  const { data: items } = batchIds.length
    ? await supabase
        .from("shipping_batch_items")
        .select("*, order_items(product_name, style, series_name_snapshot), order_gift_selections(style_name_snapshot)")
        .in("shipping_batch_id", batchIds)
    : { data: [] };

  return NextResponse.json({
    batches: (batches || []).map((b: any) => ({
      id: b.id,
      customerShippingFee: Number(b.customer_shipping_fee) || 0,
      internalCost: b.internal_cost != null ? Number(b.internal_cost) : null,
      note: b.note,
      createdAt: b.created_at,
      items: (items || [])
        .filter((it: any) => it.shipping_batch_id === b.id)
        .map((it: any) => ({
          id: it.id,
          isGift: !!it.order_gift_selection_id,
          label: it.order_gift_selection_id
            ? `滿贈：${it.order_gift_selections?.style_name_snapshot || "（款式已刪除）"}`
            : `${it.order_items?.series_name_snapshot ? `${it.order_items.series_name_snapshot} / ` : ""}${it.order_items?.product_name}${it.order_items?.style ? `（${it.order_items.style}）` : ""}`,
          qty: it.qty,
          shippingFee: Number(it.shipping_fee) || 0,
        })),
    })),
  });
}

/**
 * POST：建立出貨批次。body: { items: [{ type: "item"|"gift", id, qty }] }
 * 系統會依商品設定的固定運費金額算出這批的顧客運費加總（滿贈品項運費固定0）。
 */
export async function POST(req: Request, { params }: { params: { orderNo: string } }) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }
  const body = await req.json();
  const pickedItems: { type: "item" | "gift"; id: string; qty: number }[] = Array.isArray(body.items) ? body.items : [];
  if (pickedItems.length === 0) return NextResponse.json({ error: "請至少勾選一個品項" }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const { data: order } = await supabase.from("orders").select("id, series_id, campaign_id").eq("order_no", params.orderNo).maybeSingle();
  if (!order) return NextResponse.json({ error: "找不到這張訂單" }, { status: 404 });

  // 建立前先檢查：已出貨 + 這次 不能超過已到貨（重複按建立時，第二次會在這裡被擋下）。
  // 沒有檔期的舊訂單追蹤不到到貨，維持原本的做法不檢查。
  if (order.campaign_id) {
    try {
      const shipping = await loadCampaignShipping(supabase, order.campaign_id);
      const err = checkShippingPicks(shipping, pickedItems);
      if (err) return NextResponse.json({ error: err }, { status: 400 });
    } catch (e: any) {
      return NextResponse.json({ error: `讀取到貨資料失敗，沒有建立批次：${e.message}` }, { status: 500 });
    }
  }

  // 算運費：一般商品用該商品設定的固定運費金額（台幣），滿贈品項固定0。
  // 一張訂單可以跨好幾個系列，所以依「品項自己的系列」找商品（之前只用訂單的系列，跨系列的品項運費會變 0）
  const feeByOrderItem = await unitShippingFeeByOrderItem(
    supabase,
    pickedItems.filter((p) => p.type !== "gift" && p.qty > 0).map((p) => p.id)
  );
  const rows: any[] = [];
  let totalShippingFee = 0;
  for (const p of pickedItems) {
    if (p.qty <= 0) continue;
    if (p.type === "gift") {
      rows.push({ order_gift_selection_id: p.id, qty: p.qty, shipping_fee: 0 });
      continue;
    }
    const fee = (feeByOrderItem.get(p.id) || 0) * p.qty;
    totalShippingFee += fee;
    rows.push({ order_item_id: p.id, qty: p.qty, shipping_fee: fee });
  }

  if (rows.length === 0) return NextResponse.json({ error: "沒有有效的品項" }, { status: 400 });

  const { data: batch, error: batchErr } = await supabase
    .from("shipping_batches")
    .insert({ order_id: order.id, customer_shipping_fee: totalShippingFee })
    .select()
    .single();
  if (batchErr || !batch) return NextResponse.json({ error: batchErr?.message || "建立失敗" }, { status: 500 });

  const { error: itemsErr } = await supabase
    .from("shipping_batch_items")
    .insert(rows.map((r) => ({ ...r, shipping_batch_id: batch.id })));
  if (itemsErr) return NextResponse.json({ error: itemsErr.message }, { status: 500 });

  // 應收運費變了，背景更新這個檔期的成本表
  scheduleCostSync(await campaignIdOfOrderNo(supabase, params.orderNo));
  return NextResponse.json({ ok: true, batchId: batch.id, customerShippingFee: totalShippingFee });
}
