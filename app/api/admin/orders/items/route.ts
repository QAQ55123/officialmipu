import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession, requireOwnerSession } from "@/lib/adminAuth";
import { syncOrderRealtimeToPlanTab } from "@/lib/planSheetSync";
import { resolveTxnRate, ceilToTwd } from "@/lib/txnRate";
import { computeStyleLimits, picksFeasible } from "@/lib/giftQuota";
import { loadCampaignGiftRules, orderItemAmounts } from "@/lib/orderGiftContext";
import { scheduleCostSync } from "@/lib/costSync";

export const dynamic = "force-dynamic";

/**
 * 修改一張訂單的商品內容（改款式、改商品、改數量），僅限最高權限。
 * body: { orderNo, items: [{ name, style, qty }] }
 * 每個品項會用「企劃底下的商品目錄」去對到目前的單價（不是沿用訂單原本的舊單價），
 * 這樣改款式/改商品的時候價格才會正確；商品目錄裡找不到的品項會直接回錯誤，不會用 0 元硬存。
 * 送來的是整份新的商品清單，但寫入時是「就地更新」：同系列、同商品、同款式的品項沿用原本那一筆（只改數量和價格），
 * 這樣已經放進採購單、出貨批次的品項關聯才不會被清掉；清單裡沒有的品項才刪除，新的品項才新增。
 * 已經在採購單或出貨批次的品項不能刪除，數量也不能減到比已採購／已出貨還少。
 * 取付訂單的金額變動會同步到檔期的取付已用額度（一般商品、滿贈系列商品分開算）。
 */
export async function PATCH(req: Request) {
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

  const body = await req.json();
  const orderNo = String(body.orderNo || "").trim();
  // 一次結帳＝一張訂單、可跨系列，所以每個品項各自帶自己的系列
  const items: { name: string; style: string; qty: number; seriesId?: string }[] = Array.isArray(body.items) ? body.items : [];
  if (!orderNo) return NextResponse.json({ error: "缺少訂單編號" }, { status: 400 });
  if (items.length === 0) return NextResponse.json({ error: "訂單至少要有一項商品" }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const { data: order } = await supabase.from("orders").select("id, series_id, campaign_id, payment, wants_gift, campaigns(*)").eq("order_no", orderNo).maybeSingle();
  // 原本的品項：用來就地更新（保留採購單、出貨批次的關聯）、以及計算取付額度的差額
  const { data: oldItems } = await supabase
    .from("order_items")
    .select("id, product_name, style, series_id, qty, subtotal")
    .eq("order_id", order?.id || "");
  if (!order) return NextResponse.json({ error: "找不到這張訂單" }, { status: 404 });
  // 跨系列訂單的 orders.series_id 是空的（系列改記在品項層級），不能因此擋掉編輯

  // 商品目錄要涵蓋「這次送來的所有品項各自的系列」，不是只查訂單層級那一個
  const seriesIds = Array.from(
    new Set([
      ...(order.series_id ? [order.series_id] : []),
      ...items.map((it) => it.seriesId).filter(Boolean),
      ...(oldItems || []).map((it: any) => it.series_id).filter(Boolean), // 原本品項的系列（判斷是不是滿贈系列商品，算取付額度用）
    ])
  ) as string[];
  if (seriesIds.length === 0) {
    return NextResponse.json({ error: "每個品項都要指定所屬系列" }, { status: 400 });
  }
  const { data: catalog } = await supabase
    .from("products")
    .select("name, style, price, image_url, series_id, has_discount_flag, linked_gift_style_id")
    .in("series_id", seriesIds);
  // key 要帶系列，不同系列可能有同名商品
  const catalogMap = new Map((catalog || []).map((p) => [`${p.series_id}|${p.name}|${p.style || ""}`, p]));

  // 系列名稱快照：編輯完要保留，不然拆單、成本表、Google Sheet 都會失去系列資訊
  const { data: seriesRows } = await supabase.from("series").select("id, name").in("id", seriesIds);
  const seriesNameById = new Map((seriesRows || []).map((s: any) => [s.id, s.name]));

  const newItemRows: { order_id: string; product_name: string; style: string; qty: number; unit_price: number; subtotal: number; image_url: string | null; series_id: string; series_name_snapshot: string; unit_price_original: number; fx_rate: number | null; has_discount_flag_snapshot: boolean }[] = [];
  for (const it of items) {
    const name = String(it.name || "").trim();
    const style = String(it.style || "").trim();
    const qty = Number(it.qty);
    if (!name || !Number.isFinite(qty) || qty <= 0) {
      return NextResponse.json({ error: `品項「${name || "(未命名)"}」的數量不正確` }, { status: 400 });
    }
    const rowSeriesId = String(it.seriesId || order.series_id || "");
    const product = catalogMap.get(`${rowSeriesId}|${name}|${style}`);
    if (!product) {
      const sname = seriesNameById.get(rowSeriesId) || "(未指定系列)";
      return NextResponse.json({ error: `系列「${sname}」的商品目錄裡找不到「${name}${style ? `（${style}）` : ""}」，請確認名稱/款式是否正確` }, { status: 400 });
    }
    // 滿贈系列商品（店家把贈品拿出來賣的）價格本來就是台幣，不套匯率；
    // 一般商品的 products.price 是人民幣原幣，要依匯率換成台幣
    const isGiftConversion = !!product.linked_gift_style_id;
    const priceOriginal = Number(product.price) || 0;
    let unitPrice: number;
    let rate: number | null = null;
    if (isGiftConversion) {
      unitPrice = priceOriginal; // 已經是台幣
    } else {
      const resolved = resolveTxnRate(
        (order as any).campaigns || {},
        order.payment === "取付" ? "cod" : "bank",
        !!product.has_discount_flag,
        !!order.wants_gift
      );
      if (resolved.rate == null) {
        return NextResponse.json(
          { error: `「${name}」對應的交易方式與滿贈組合沒有設定匯率，請先到檔期設定補上` },
          { status: 400 }
        );
      }
      rate = resolved.rate;
      unitPrice = ceilToTwd(priceOriginal, rate);
    }
    newItemRows.push({
      order_id: order.id,
      product_name: name,
      style,
      qty,
      unit_price: unitPrice,
      subtotal: unitPrice * qty,
      image_url: product.image_url,
      series_id: rowSeriesId,
      series_name_snapshot: seriesNameById.get(rowSeriesId) || "",
      unit_price_original: isGiftConversion ? 0 : priceOriginal,
      fx_rate: rate,
      has_discount_flag_snapshot: !!product.has_discount_flag,
    });
  }

  // 改完商品後，已選的滿贈不能超過新的可選數量（照顧客結帳同一套規則）；超過就擋，請先到滿贈區塊減少
  if (order.wants_gift !== false && order.campaign_id) {
    const { data: sels } = await supabase.from("order_gift_selections").select("gift_style_id, style_name_snapshot, qty").eq("order_id", order.id);
    const picks: Record<string, number> = {};
    (sels || []).forEach((g: any) => {
      if (g.gift_style_id) picks[g.gift_style_id] = (picks[g.gift_style_id] || 0) + (Number(g.qty) || 0);
    });
    const wanted = Object.values(picks).reduce((s, v) => s + v, 0);
    if (wanted > 0) {
      const giftRules = await loadCampaignGiftRules(supabase, order.campaign_id);
      const amounts = await orderItemAmounts(supabase, newItemRows.map((r) => ({ ...r, product_name: r.product_name })));
      if (!picksFeasible(amounts, giftRules.vendorCap, picks, giftRules.rules)) {
        const { totalPossible, limits } = computeStyleLimits(amounts, giftRules.vendorCap, {}, giftRules.rules);
        if (wanted > totalPossible) {
          return NextResponse.json(
            { error: `改完後可選總量剩 ${totalPossible} 個，但目前已選 ${wanted} 個滿贈，請先到滿贈區塊減少 ${wanted - totalPossible} 個` },
            { status: 400 }
          );
        }
        const over = giftRules.styles
          .filter((st) => (picks[st.id] || 0) > (limits[st.id] || 0))
          .map((st) => `${st.styleName} 最多 ${limits[st.id] || 0} 個（目前 ${picks[st.id]} 個）`);
        return NextResponse.json(
          { error: `改完後滿贈超過款式上限：${over.length > 0 ? over.join("、") : "請到滿贈區塊調整"}，請先到滿贈區塊減少` },
          { status: 400 }
        );
      }
    }
  }

  // ---- 就地更新：同系列＋同商品＋同款式的沿用原本那一筆 ----
  const keyOf = (seriesId: any, name: string, style: any) => `${seriesId || ""}|${name}|${style || ""}`;
  const oldList = (oldItems || []) as any[];
  const oldIds = oldList.map((it) => it.id);
  // 已採購、已出貨的數量（不能刪、不能減到比這個少）
  const purchasedById = new Map<string, number>();
  const shippedById = new Map<string, number>();
  if (oldIds.length > 0) {
    const { data: pItems } = await supabase.from("vendor_purchase_batch_items").select("order_item_id, qty").in("order_item_id", oldIds);
    (pItems || []).forEach((r: any) => purchasedById.set(r.order_item_id, (purchasedById.get(r.order_item_id) || 0) + (Number(r.qty) || 0)));
    const { data: sItems } = await supabase.from("shipping_batch_items").select("order_item_id, qty").in("order_item_id", oldIds);
    (sItems || []).forEach((r: any) => shippedById.set(r.order_item_id, (shippedById.get(r.order_item_id) || 0) + (Number(r.qty) || 0)));
  }
  const labelOf = (it: any) => `${it.product_name}${it.style ? `（${it.style}）` : ""}`;
  const committedNote = (id: string) => {
    const parts: string[] = [];
    if (purchasedById.get(id)) parts.push(`已放進採購單 ${purchasedById.get(id)} 個`);
    if (shippedById.get(id)) parts.push(`已出貨 ${shippedById.get(id)} 個`);
    return parts.join("、");
  };

  const unmatchedOld = [...oldList];
  const updates: { id: string; row: any }[] = [];
  const inserts: any[] = [];
  for (const row of newItemRows) {
    const idx = unmatchedOld.findIndex((o) => keyOf(o.series_id, o.product_name, o.style) === keyOf(row.series_id, row.product_name, row.style));
    if (idx >= 0) {
      const old = unmatchedOld.splice(idx, 1)[0];
      const committed = Math.max(purchasedById.get(old.id) || 0, shippedById.get(old.id) || 0);
      if (row.qty < committed) {
        return NextResponse.json(
          { error: `「${labelOf(old)}」${committedNote(old.id)}，數量不能少於 ${committed}；要減少請先從採購單或出貨批次移除` },
          { status: 400 }
        );
      }
      updates.push({ id: old.id, row });
    } else {
      inserts.push(row);
    }
  }
  // 清單裡拿掉的品項：已經在採購單或出貨批次的不能刪（刪了採購單、出貨批次裡的那一筆也會一起消失）
  const blocked = unmatchedOld.filter((o) => (purchasedById.get(o.id) || 0) > 0 || (shippedById.get(o.id) || 0) > 0);
  if (blocked.length > 0) {
    return NextResponse.json(
      {
        error: `${blocked.map((o) => `「${labelOf(o)}」${committedNote(o.id)}`).join("；")}，不能從訂單刪除；要改請先從採購單或出貨批次移除`,
      },
      { status: 400 }
    );
  }

  for (const u of updates) {
    const { order_id, ...fields } = u.row;
    const { error } = await supabase.from("order_items").update(fields).eq("id", u.id);
    if (error) return NextResponse.json({ error: "更新品項失敗：" + error.message }, { status: 500 });
  }
  if (unmatchedOld.length > 0) {
    const { error } = await supabase.from("order_items").delete().in("id", unmatchedOld.map((o) => o.id));
    if (error) return NextResponse.json({ error: "刪除品項失敗：" + error.message }, { status: 500 });
  }
  if (inserts.length > 0) {
    const { error } = await supabase.from("order_items").insert(inserts);
    if (error) return NextResponse.json({ error: "新增品項失敗：" + error.message }, { status: 500 });
  }

  // ---- 取付訂單：金額差額同步到檔期的取付已用額度（一般商品、滿贈系列商品分開累計）----
  let codNotice = "";
  if (order.payment === "取付" && order.campaign_id) {
    const isGiftConv = (seriesId: any, name: string, style: any) => !!catalogMap.get(keyOf(seriesId, name, style))?.linked_gift_style_id;
    let oldRegular = 0, oldGift = 0, newRegular = 0, newGift = 0;
    oldList.forEach((o) => {
      const v = Number(o.subtotal) || 0;
      if (isGiftConv(o.series_id, o.product_name, o.style)) oldGift += v;
      else oldRegular += v;
    });
    newItemRows.forEach((r) => {
      if (isGiftConv(r.series_id, r.product_name, r.style)) newGift += r.subtotal;
      else newRegular += r.subtotal;
    });
    const diffRegular = newRegular - oldRegular;
    const diffGift = newGift - oldGift;
    if (diffRegular !== 0 || diffGift !== 0) {
      const { data: c } = await supabase
        .from("campaigns")
        .select("cod_campaign_used, cod_campaign_cap, gift_cod_campaign_used, gift_cod_campaign_cap")
        .eq("id", order.campaign_id)
        .maybeSingle();
      const usedRegular = Math.max(0, (Number(c?.cod_campaign_used) || 0) + diffRegular);
      const usedGift = Math.max(0, (Number(c?.gift_cod_campaign_used) || 0) + diffGift);
      await supabase.from("campaigns").update({ cod_campaign_used: usedRegular, gift_cod_campaign_used: usedGift }).eq("id", order.campaign_id);
      // 超過上限只提醒、不擋（店家自己改的訂單）
      const notes: string[] = [];
      const cap = Number(c?.cod_campaign_cap) || 0;
      if (cap > 0 && usedRegular > cap) notes.push(`檔期取付已用 NT$${usedRegular}，已超過上限 NT$${cap}`);
      const giftCap = Number(c?.gift_cod_campaign_cap) || 0;
      if (giftCap > 0 && usedGift > giftCap) notes.push(`滿贈系列商品取付已用 NT$${usedGift}，已超過上限 NT$${giftCap}`);
      codNotice = notes.join("；");
    }
  }

  const campaignName = (order as any).campaigns?.name;
  let syncWarning = "";
  if (order.campaign_id && campaignName) {
    try {
      await syncOrderRealtimeToPlanTab(order.campaign_id, campaignName);
      scheduleCostSync(order.campaign_id);
    } catch (e: any) {
      syncWarning = "訂單商品內容已更新，但同步到 Google Sheet 失敗：" + (e?.message || "未知錯誤");
    }
  }

  return NextResponse.json({ ok: true, syncWarning: syncWarning || undefined, codNotice: codNotice || undefined });
}
