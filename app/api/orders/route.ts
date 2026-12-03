import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { genOrderNo, fmtMoney } from "@/lib/util";
import { notifyDiscord } from "@/lib/discord";
import { syncOrderToSheet } from "@/lib/sheetsSync";
import { resolveTxnRate, ceilToTwd, CampaignRates } from "@/lib/txnRate";
import { escapeLike } from "@/lib/util";
import { runInBackground } from "@/lib/background";
import { listStores } from "@/lib/stores";
import { getMemberSession } from "@/lib/memberAuth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 新增訂單 */
export async function POST(req: Request) {
  const body = await req.json();
  // 一次結帳只產生一張訂單（滿贈要跨系列合併計算，不能再依系列拆單）
  // items: [{ seriesId, name, style, qty }] —— 每個品項各自帶自己的系列
  const { items, username, payment, wantsGift, giftSelections, isAltSite } = body;

  const supabase = getSupabaseAdmin();

  if (!Array.isArray(items) || items.length === 0) {
    return NextResponse.json({ error: "請至少選擇一項商品的數量" }, { status: 400 });
  }
  const seriesIds = Array.from(new Set(items.map((it: any) => it.seriesId).filter(Boolean)));
  if (seriesIds.length === 0) return NextResponse.json({ error: "缺少系列" }, { status: 400 });
  const finalUsername = String(username || "").trim();
  if (!finalUsername) return NextResponse.json({ error: "請先登入身分" }, { status: 400 });
  if (!["匯款", "取付"].includes(payment)) {
    return NextResponse.json({ error: "請先選擇交易方式" }, { status: 400 });
  }
  const finalWantsGift = wantsGift !== false;

  const { data: member } = await supabase.from("members").select("*").ilike("username", escapeLike(finalUsername)).maybeSingle();
  if (!member) return NextResponse.json({ error: "找不到你的會員資料，請重新登入。" }, { status: 400 });
  if (!member.email_verified) {
    return NextResponse.json({ error: "請先驗證信箱後才能下單，可以到「編輯會員資料」重新寄送驗證信。" }, { status: 403 });
  }

  // 這張訂單涵蓋的所有系列（一次結帳可能橫跨好幾個系列）
  const { data: seriesList, error: seriesErr } = await supabase.from("series").select("*").in("id", seriesIds);
  if (seriesErr || !seriesList || seriesList.length === 0) return NextResponse.json({ error: "找不到系列" }, { status: 404 });
  const seriesById = new Map(seriesList.map((s: any) => [s.id, s]));
  // 只有單一系列的訂單才在 orders 層級記系列，跨系列時留空（品項層級各自記錄）
  const series = seriesList.length === 1 ? seriesList[0] : null;

  // 2.5節：檔期是否開放中，這是最後一道防線（前端按鈕已經先擋過一次，這裡避免分頁停留太久後才送出）
  // 2.6節：一併把8種匯率設定抓出來，計價要用
  // 多店鋪：一次結帳只能結一間店，用那間店目前開放的檔期（購物車可以放好幾間店的商品，但要分開結帳）
  const storeIds = Array.from(new Set(seriesList.map((x: any) => x.store_id).filter(Boolean)));
  if (storeIds.length > 1) {
    return NextResponse.json({ error: "一次只能結帳一間店鋪的商品，請分開結帳" }, { status: 400 });
  }
  const nowIso = new Date().toISOString();
  let openQuery = supabase
    .from("campaigns")
    .select("*")
    .lte("opens_at", nowIso)
    .gte("closes_at", nowIso)
    .order("opens_at", { ascending: false })
    .limit(1);
  if (storeIds.length === 1) openQuery = openQuery.eq("store_id", storeIds[0]);
  const { data: openCampaigns } = await openQuery;
  if (!openCampaigns || openCampaigns.length === 0) {
    return NextResponse.json({ error: "目前沒有開放中的檔期，暫時無法下單，請稍後再試" }, { status: 400 });
  }
  const campaign = openCampaigns[0];

  // 價目表對照（避免前端竄改價格），順便記錄圖片快照跟2.6/2.4節需要的滿減標記／取付開關
  const { data: products } = await supabase.from("products").select("*").in("series_id", seriesIds);
  const productMap: Record<string, { price: number; imageUrl: string | null; hasDiscountFlag: boolean; codAllowed: boolean; linkedGiftStyleId: string | null; altSiteBankPrice: number | null; altSiteCodPrice: number | null; isSoldOut: boolean }> = {};
  (products || []).forEach((p) => {
    productMap[`${p.series_id}||${p.name}||${p.style || ""}`] = {
      price: Number(p.price),
      imageUrl: p.image_url || null,
      hasDiscountFlag: !!p.has_discount_flag,
      codAllowed: p.cod_allowed !== false,
      linkedGiftStyleId: p.linked_gift_style_id || null,
      altSiteBankPrice: p.alt_site_bank_price != null ? Number(p.alt_site_bank_price) : null,
      altSiteCodPrice: p.alt_site_cod_price != null ? Number(p.alt_site_cod_price) : null,
      isSoldOut: !!p.is_sold_out,
    };
  });

  // 缺貨的款式不能下單（顧客頁面開著的時候剛好被設成缺貨，前端還沒更新到）
  const soldOutNames: string[] = [];
  for (const it of items) {
    if ((Number(it.qty) || 0) <= 0) continue;
    const p = productMap[`${it.seriesId}||${it.name}||${it.style || ""}`];
    if (p?.isSoldOut) soldOutNames.push(`${it.name}${it.style ? `（${it.style}）` : ""}`);
  }
  if (soldOutNames.length > 0) {
    return NextResponse.json(
      { error: `以下商品已缺貨，請從購物車移除後再送出：${soldOutNames.join("、")}` },
      { status: 400 }
    );
  }

  // 2.4節：取付時，個別不開放取付的商品要擋住（列出品項讓顧客調整，不是整張訂單一起擋）
  if (payment === "取付") {
    const blockedNames: string[] = [];
    for (const it of items) {
      const p = productMap[`${it.seriesId}||${it.name}||${it.style || ""}`];
      if (p && !p.codAllowed) blockedNames.push(`${it.name}${it.style ? `（${it.style}）` : ""}`);
    }
    if (blockedNames.length > 0) {
      return NextResponse.json(
        { error: `以下商品不開放取付，請改用匯款/無卡或從購物車移除：${blockedNames.join("、")}` },
        { status: 400 }
      );
    }
  }

  let orderTotal = 0;
  let giftConvTotal = 0; // 滿贈系列商品的金額，取付上限要跟一般商品分開算
  let anyDisabledCombo = false;
  const rows: { seriesId: string; seriesName: string | null; name: string; style: string; qty: number; unit: number; subtotal: number; imageUrl: string | null; unitOriginal: number | null; fxRate: number | null; hasDiscountFlagSnapshot: boolean }[] = [];
  for (const it of items) {
    const qty = Number(it.qty) || 0;
    if (qty <= 0) continue;
    const style = it.style || "";
    const p = productMap[`${it.seriesId}||${it.name}||${style}`];
    if (!p) continue;

    // 獨立網頁（/gift）：有設定專用價格的商品，依付款方式直接用對應的台幣價格，不套匯率
    if (isAltSite && (p.altSiteBankPrice != null || p.altSiteCodPrice != null)) {
      const unit = payment === "取付"
        ? (p.altSiteCodPrice ?? p.altSiteBankPrice ?? 0)
        : (p.altSiteBankPrice ?? p.altSiteCodPrice ?? 0);
      const subtotal = qty * unit;
      orderTotal += subtotal;
      giftConvTotal += subtotal;
      rows.push({ seriesId: it.seriesId, seriesName: seriesById.get(it.seriesId)?.name || null, name: it.name, style, qty, unit, subtotal, imageUrl: p.imageUrl, unitOriginal: null, fxRate: null, hasDiscountFlagSnapshot: p.hasDiscountFlag });
      continue;
    }

    // 「贈品/滿贈」系列賣出的商品，價格直接就是台幣，不套8種匯率換算（那些是店家已經買好的實體庫存，不是跟廠商用人民幣採購的商品）
    if (p.linkedGiftStyleId) {
      const unit = p.price;
      const subtotal = qty * unit;
      orderTotal += subtotal;
      giftConvTotal += subtotal;
      rows.push({ seriesId: it.seriesId, seriesName: seriesById.get(it.seriesId)?.name || null, name: it.name, style, qty, unit, subtotal, imageUrl: p.imageUrl, unitOriginal: null, fxRate: null, hasDiscountFlagSnapshot: p.hasDiscountFlag });
      continue;
    }

    const { enabled, rate } = resolveTxnRate(campaign as CampaignRates, payment === "取付" ? "cod" : "bank", p.hasDiscountFlag, finalWantsGift);
    if (!enabled || rate == null) {
      anyDisabledCombo = true;
      break;
    }
    const unit = ceilToTwd(p.price, rate);
    const subtotal = qty * unit;
    orderTotal += subtotal;
    rows.push({ seriesId: it.seriesId, seriesName: seriesById.get(it.seriesId)?.name || null, name: it.name, style, qty, unit, subtotal, imageUrl: p.imageUrl, unitOriginal: p.price, fxRate: rate, hasDiscountFlagSnapshot: p.hasDiscountFlag });
  }
  if (anyDisabledCombo) return NextResponse.json({ error: "這個交易方式與滿贈組合目前未開放，請重新選擇" }, { status: 400 });
  if (rows.length === 0) return NextResponse.json({ error: "請至少選擇一項商品的數量" }, { status: 400 });

  if (payment === "取付") {
    const regularTotal = orderTotal - giftConvTotal;
    // 2.4節：一般商品的取付上限，是「檔期」層級的總上限，不是每單、也不是單一系列的上限
    if (campaign.cod_campaign_cap != null && Number(campaign.cod_campaign_cap) > 0) {
      const cap = Number(campaign.cod_campaign_cap);
      const used = Number(campaign.cod_campaign_used) || 0;
      if (used + regularTotal > cap) {
        return NextResponse.json(
          { error: "目前檔期取付名額不足，請改用匯款/無卡" },
          { status: 400 }
        );
      }
    }
    // 單人取付上限：每位顧客在這個檔期的取付總額上限，跟檔期總上限一樣分兩組各自累計
    if (
      (campaign.per_user_cod_cap != null && Number(campaign.per_user_cod_cap) > 0) ||
      (campaign.per_user_gift_cod_cap != null && Number(campaign.per_user_gift_cod_cap) > 0)
    ) {
      const { data: myOrders } = await supabase
        .from("orders")
        .select("id, order_items(product_name, style, subtotal, series_id)")
        .eq("campaign_id", campaign.id)
        .eq("payment", "取付")
        .ilike("username", escapeLike(member.username));

      const { data: giftProds } = await supabase
        .from("products")
        .select("name, style, series_id")
        .not("linked_gift_style_id", "is", null);
      const giftKeySet = new Set((giftProds || []).map((p: any) => `${p.series_id}||${p.name}||${p.style || ""}`));

      let myRegularUsed = 0;
      let myGiftUsed = 0;
      (myOrders || []).forEach((o: any) => {
        (o.order_items || []).forEach((it: any) => {
          const key = `${it.series_id}||${it.product_name}||${it.style || ""}`;
          if (giftKeySet.has(key)) myGiftUsed += Number(it.subtotal) || 0;
          else myRegularUsed += Number(it.subtotal) || 0;
        });
      });

      const perUserCap = Number(campaign.per_user_cod_cap) || 0;
      if (perUserCap > 0 && myRegularUsed + regularTotal > perUserCap) {
        return NextResponse.json({ error: `取付額度剩餘 NT$${fmtMoney(Math.max(0, perUserCap - myRegularUsed))}，金額已超過上限，請改用匯款/無卡` }, { status: 400 });
      }
      const perUserGiftCap = Number(campaign.per_user_gift_cod_cap) || 0;
      if (perUserGiftCap > 0 && myGiftUsed + giftConvTotal > perUserGiftCap) {
        return NextResponse.json({ error: `贈品／滿贈系列商品的取付額度剩餘 NT$${fmtMoney(Math.max(0, perUserGiftCap - myGiftUsed))}，金額已超過上限，請改用匯款/無卡` }, { status: 400 });
      }
    }

    // 滿贈系列商品有自己獨立的取付上限，跟一般商品分開累計、互不影響
    if (campaign.gift_cod_campaign_cap != null && Number(campaign.gift_cod_campaign_cap) > 0) {
      const giftCap = Number(campaign.gift_cod_campaign_cap);
      const giftUsed = Number(campaign.gift_cod_campaign_used) || 0;
      if (giftUsed + giftConvTotal > giftCap) {
        return NextResponse.json(
          { error: "目前檔期贈品／滿贈系列商品取付名額不足，請改用匯款/無卡" },
          { status: 400 }
        );
      }
    }
  }

  let order: any = null;
  let orderErr: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const orderNo = genOrderNo();
    const result = await supabase
      .from("orders")
      .insert({
        order_no: orderNo,
        series_id: series ? series.id : null,
        series_name_snapshot: series ? series.name : null,
        username: member.username,
        profile_url: member.profile_url,
        payment,
        campaign_id: campaign.id,
        wants_gift: finalWantsGift,
      })
      .select()
      .single();
    if (!result.error) {
      order = result.data;
      break;
    }
    orderErr = result.error;
    if (!result.error.message.includes("duplicate")) break; // 不是編號碰撞造成的錯誤就不用重試
  }
  if (!order) return NextResponse.json({ error: orderErr?.message || "訂單編號產生失敗，請再試一次" }, { status: 500 });

  const itemRows = rows.map((r) => ({
    order_id: order.id,
    product_name: r.name,
    style: r.style,
    qty: r.qty,
    unit_price: r.unit,
    subtotal: r.subtotal,
    image_url: r.imageUrl,
    unit_price_original: r.unitOriginal,
    fx_rate: r.fxRate,
    has_discount_flag_snapshot: r.hasDiscountFlagSnapshot,
    series_id: (r as any).seriesId || null,
    series_name_snapshot: (r as any).seriesName || null,
  }));
  const { error: itemsErr } = await supabase.from("order_items").insert(itemRows);
  if (itemsErr) return NextResponse.json({ error: itemsErr.message }, { status: 500 });

  if (finalWantsGift && Array.isArray(giftSelections) && giftSelections.length > 0) {
    const giftStyleIds = giftSelections.map((g: any) => g.giftStyleId).filter(Boolean);
    const { data: giftStylesData } = await supabase.from("gift_styles").select("id, style_name, image_url").in("id", giftStyleIds);
    const infoById = new Map((giftStylesData || []).map((g: any) => [g.id, { name: g.style_name, imageUrl: g.image_url }]));
    const giftRows = giftSelections
      .filter((g: any) => Number(g.qty) > 0)
      .map((g: any) => ({
        order_id: order.id,
        gift_style_id: g.giftStyleId,
        style_name_snapshot: infoById.get(g.giftStyleId)?.name || "",
        image_url_snapshot: infoById.get(g.giftStyleId)?.imageUrl || null,
        qty: Number(g.qty),
      }));
    if (giftRows.length > 0) {
      const { error: giftErr } = await supabase.from("order_gift_selections").insert(giftRows);
      if (giftErr) console.error("滿贈選擇儲存失敗：", giftErr.message);
    }
  }

  if (payment === "取付") {
    const regularTotal = orderTotal - giftConvTotal;
    await supabase
      .from("campaigns")
      .update({
        cod_campaign_used: (Number(campaign.cod_campaign_used) || 0) + regularTotal,
        gift_cod_campaign_used: (Number(campaign.gift_cod_campaign_used) || 0) + giftConvTotal,
      })
      .eq("id", campaign.id);
  }

  const lines = rows.map((r) => `• ${r.name}${r.style ? `（${r.style}）` : ""} x${r.qty} = NT$ ${fmtMoney(r.subtotal)}`).join("\n");
  notifyDiscord({
    username: "訂購通知",
    embeds: [
      {
        title: "🛒 有人喊單了！",
        color: 3447003,
        fields: [
          { name: "訂單編號", value: order.order_no, inline: true },
          { name: "交易方式", value: payment, inline: true },
          { name: "帳號", value: member.username, inline: true },
          { name: "系列", value: series ? series.name : (Array.from(new Set(rows.map((r) => r.seriesName).filter(Boolean))).join("、") || "(無)"), inline: true },
          { name: "金額", value: `NT$ ${fmtMoney(orderTotal)}`, inline: true },
          { name: "個人頁", value: member.profile_url },
          { name: "品項", value: lines || "(無)" },
        ],
        timestamp: new Date().toISOString(),
      },
    ],
  });

  // 回應顧客之後繼續在背景同步（交給 waitUntil，Vercel 才不會在回應送出後中斷它）
  runInBackground("下單後同步 Google Sheet", () => syncOrderToSheet({
    campaignId: campaign.id,
    campaignName: campaign.name,
  }).catch(() => {}));

  return NextResponse.json({ ok: true, orderNo: order.order_no, count: rows.length, total: orderTotal });
}

/** 查詢歷史訂單：?username=... */
export async function GET(req: Request) {
  // 只能看自己的訂單：帳號一律取自登入狀態（簽章過的 cookie），不採用網址上帶的 username，
  // 否則任何人把網址上的帳號換掉就能看到別人的訂單。
  const session = getMemberSession(req);
  if (!session) return NextResponse.json({ error: "請先登入" }, { status: 401 });
  const username = String(session.username || "").trim();
  if (!username) return NextResponse.json({ error: "請先登入" }, { status: 401 });

  const supabase = getSupabaseAdmin();
  const { data: orders, error } = await supabase
    .from("orders")
    .select("*, series(name, image_url, is_legacy_archive, store_id), campaigns(name, store_id, fulfillment_status), order_items(*), order_gift_selections(*), shipping_batches(id, customer_shipping_fee, created_at, shipping_batch_items(qty, order_item_id, order_gift_selection_id))")
    .ilike("username", escapeLike(username))
    .order("created_at", { ascending: false });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  // 每張訂單標示是哪間店、哪個檔期（店鋪看檔期；沒有檔期的舊訂單看系列）
  const storeNameById = new Map((await listStores(supabase)).map((st) => [st.id, st.name]));

  return NextResponse.json({
    orders: (orders || []).map((o: any) => ({
      orderNo: o.order_no,
      seriesId: o.series_id && !o.series?.is_legacy_archive ? o.series_id : null,
      seriesName: o.series_name_snapshot || o.series?.name || "（系列已刪除）",
      planImage: o.series?.image_url,
      username: o.username,
      payment: o.payment,
      paidStatus: o.paid_status,
      paidAmount: Number(o.paid_amount) || 0,
      createdAt: o.created_at,
      cancelRequested: !!o.cancel_requested_at,
      fulfillmentStatus: o.campaigns?.fulfillment_status || null,
      campaignId: o.campaign_id || null,
      campaignName: o.campaigns?.name || null,
      storeId: o.campaigns?.store_id || o.series?.store_id || null,
      storeName: storeNameById.get(o.campaigns?.store_id || o.series?.store_id || "") || null,
      // 2.8節：同一張訂單可能分好幾次出貨，每一批各自算運費，顧客要看得到每批出了什麼、運費多少
      shippingBatches: (o.shipping_batches || [])
        .sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        .map((b: any, idx: number) => ({
          batchNo: idx + 1,
          shippingFee: Number(b.customer_shipping_fee) || 0,
          createdAt: b.created_at,
          items: (b.shipping_batch_items || []).map((bi: any) => {
            if (bi.order_gift_selection_id) {
              const g = (o.order_gift_selections || []).find((x: any) => x.id === bi.order_gift_selection_id);
              return { name: g?.style_name_snapshot || "滿贈", style: "", qty: bi.qty, isGift: true };
            }
            const it = (o.order_items || []).find((x: any) => x.id === bi.order_item_id);
            return { name: it?.product_name || "", style: it?.style || "", qty: bi.qty, isGift: false };
          }),
        })),
      totalShippingFee: (o.shipping_batches || []).reduce((s: number, b: any) => s + (Number(b.customer_shipping_fee) || 0), 0),
      items: (o.order_items || []).map((it: any) => ({
        // 一次結帳＝一張訂單、可跨系列，系列記在品項層級
        seriesName: it.series_name_snapshot || null,
        name: it.product_name,
        style: it.style,
        qty: it.qty,
        unitPrice: Number(it.unit_price),
        subtotal: Number(it.subtotal),
        imageUrl: it.image_url,
        unitPriceOriginal: it.unit_price_original != null ? Number(it.unit_price_original) : null,
        fxRate: it.fx_rate != null ? Number(it.fx_rate) : null,
        hasDiscountFlagSnapshot: !!it.has_discount_flag_snapshot,
      })),
      wantsGift: o.wants_gift !== false,
      giftSelections: (o.order_gift_selections || []).map((g: any) => ({
        styleName: g.style_name_snapshot || "（款式已刪除）",
        imageUrl: g.image_url_snapshot || null,
        qty: g.qty,
      })),
      total: (o.order_items || []).reduce((s: number, it: any) => s + Number(it.subtotal), 0),
    })),
  });
}
