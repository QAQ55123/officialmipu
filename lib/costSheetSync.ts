import { getSupabaseAdmin } from "@/lib/supabase";
import { selectEq, selectIn } from "@/lib/dbBatch";
import { campaignTabInfo, campaignTabInfos, safeTabName } from "@/lib/campaignTab";
import { money, paymentLabel } from "@/lib/util";
import { extraShipmentWeightKg } from "@/lib/extraPurchaseArrival";
import { displayNamesByUsername } from "@/lib/memberDisplayName";
import {

  requireCostSheetId,
  ensureSheetExists,
  renameTabIfNeeded,
  getSheets,
  buildClearRequest,
  buildWriteRequest,
  buildFormatHeaderRequests,
  buildUnhideColumnsRequest,
  type BatchRequest,
} from "@/lib/googleSheets";

/**
 * 3.3節第9項：成本SHEET。
 *
 * 為什麼用 Google Sheets 而不是自己做試算表元件：規格書要求「欄位要能填公式自動運算，
 * 不是後端寫死邏輯算好結果再顯示成靜態表格」。Google Sheets 本身就是完整的試算表，
 * 系統只負責把資料跟預設公式寫進去，實際運算交給 Google，店家也能自由加欄位、改公式。
 *
 * 同步策略（比照 mibu-app 舊站的做法）：
 * 覆蓋同一個分頁（分頁名稱＝檔期名稱），但**會先讀回店家手填的儲存格再填回去**，
 * 所以重新同步不會把店家自己填的匯率、每公斤運費、其他成本洗掉。
 */

/** 這些列的標籤是系統產生的，讀回舊值時用來辨識哪些是店家手填的欄位 */
const MANUAL_LABELS = ["匯率", "每公斤運費(NT$)", "其他成本"];
/** 成本分頁的欄數（客戶明細最寬：帳號、會員名稱、訂單編號、商品小計、應收運費、應收總額、交易方式、已收、尚欠、滿贈選擇） */
const COLUMN_COUNT = 10;

export interface CostTabRefs {
  tabName: string;
  incomeRow: number;   // 總收入所在行
  costRow: number;     // 總成本所在行
  profitRow: number;   // 淨利潤所在行
  custStartRow: number; // 客戶明細第一列
  custCount: number;    // 客戶筆數
}

export async function syncCostSheetForCampaign(campaignId: string): Promise<CostTabRefs> {
  const supabase = getSupabaseAdmin();

  const { data: campaign } = await supabase
    .from("campaigns")
    .select("id, name, split_calc_fx_rate, shipping_cost_per_kg")
    .eq("id", campaignId)
    .maybeSingle();
  if (!campaign) throw new Error("找不到這個檔期");

  // 分頁名稱：店鋪_檔期名稱（多店鋪之前只有檔期名稱，舊分頁會直接改名沿用，資料不會不見）
  const tabInfo = await campaignTabInfo(supabase, campaignId);
  const tabName = tabInfo?.tabName || safeTabName(campaign.name);

  // ── 收入面：這個檔期所有訂單的商品明細 ──────────────────────────
  // 分批讀完（Supabase 一次最多回 1000 筆，訂單多的檔期會漏資料）
  const orders = await selectEq(
    supabase,
    "orders",
    "id, order_no, username, payment, paid_amount, created_at, order_items(product_name, style, qty, unit_price, subtotal, unit_price_original, series_name_snapshot), order_gift_selections(style_name_snapshot, qty)",
    "campaign_id",
    campaignId
  );

  const orderIds = (orders || []).map((o: any) => o.id);

  // 把相同商品/款式合併成一列（成本表看的是整期的量，不是逐筆訂單）
  type ProductRow = { series: string; name: string; style: string; qty: number };
  const productMap = new Map<string, ProductRow>();
  (orders || []).forEach((o: any) => {
    (o.order_items || []).forEach((it: any) => {
      const key = `${it.series_name_snapshot || ""}||${it.product_name}||${it.style || ""}`;
      const exist = productMap.get(key);
      if (exist) {
        exist.qty += it.qty;
      } else {
        productMap.set(key, {
          series: it.series_name_snapshot || "",
          name: it.product_name,
          style: it.style || "",
          qty: it.qty,
        });
      }
    });
  });
  const products = Array.from(productMap.values());

  // ── 顧客運費：出貨批次算出來的顧客運費加總 ──────────────────────
  const shippingBatches = await selectIn(supabase, "shipping_batches", "id, order_id, customer_shipping_fee", "order_id", orderIds);
  // 同一張訂單可能分好幾個出貨批次，運費要加總起來
  const shippingFeeByOrder = new Map<string, number>();
  (shippingBatches || []).forEach((b: any) => {
    shippingFeeByOrder.set(b.order_id, (shippingFeeByOrder.get(b.order_id) || 0) + (Number(b.customer_shipping_fee) || 0));
  });

  // ── 成本面：採購單「實收」加總（原幣）──────────────────────────
  const { data: batches } = await supabase
    .from("vendor_purchase_batches")
    .select("id, extra_adjustment")
    .eq("campaign_id", campaignId);
  const batchIds = (batches || []).map((b: any) => b.id);

  const batchItems = await selectIn(
    supabase,
    "vendor_purchase_batch_items",
    "id, batch_id, qty, order_items(unit_price_original, has_discount_flag_snapshot)",
    "batch_id",
    batchIds
  );
  const { data: discountTiers } = await supabase
    .from("vendor_discount_tiers")
    .select("threshold_amount, discount_amount")
    .eq("campaign_id", campaignId)
    .order("threshold_amount", { ascending: false });

  // 每張採購單的實收 = 原幣小計 − 折扣（只看有滿減標記的金額）+ 額外調整
  let purchaseNetTotal = 0;
  (batches || []).forEach((b: any) => {
    const items = (batchItems || []).filter((it: any) => it.batch_id === b.id);
    const subtotal = items.reduce((s: number, it: any) => s + (Number(it.order_items?.unit_price_original) || 0) * it.qty, 0);
    const discountable = items.reduce(
      (s: number, it: any) => s + (it.order_items?.has_discount_flag_snapshot ? (Number(it.order_items?.unit_price_original) || 0) * it.qty : 0),
      0
    );
    const tier = (discountTiers || []).find((t: any) => discountable >= Number(t.threshold_amount));
    const discount = tier ? Number(tier.discount_amount) : 0;
    purchaseNetTotal = money(purchaseNetTotal + subtotal - discount + (Number(b.extra_adjustment) || 0));
  });

  // ── 額外採購成本（原幣）──────────────────────────────────────
  const { data: extraPurchases } = await supabase
    .from("vendor_extra_purchases")
    .select("qty, subtotal, order_number, gift_styles(style_name), extra_purchase_items(qty, subtotal, gift_styles(style_name))")
    .eq("campaign_id", campaignId);
  // 一張額外採購單可以有好幾個款式，明細要逐款列出
  const extraRows = (extraPurchases || []).flatMap((p: any) => {
    const details = p.extra_purchase_items || [];
    if (details.length > 0) {
      return details.map((d: any) => ({
        styleName: d.gift_styles?.style_name || "（款式已刪除）",
        qty: d.qty,
        subtotal: Number(d.subtotal) || 0,
      }));
    }
    // 還沒搬移的舊資料（一筆＝一個款式）
    return [{ styleName: p.gift_styles?.style_name || "（款式已刪除）", qty: p.qty, subtotal: Number(p.subtotal) || 0 }];
  });
  const extraPurchaseTotal = money(extraRows.reduce((s, r) => s + r.subtotal, 0));

  // ── 運費成本：所有物流單號的重量加總 ──────────────────────────
  const orderNumbers = await selectIn(supabase, "vendor_order_numbers", "id", "batch_id", batchIds);
  const orderNumberIds = (orderNumbers || []).map((o: any) => o.id);
  const shipments = await selectIn(supabase, "vendor_shipments", "id, weight_kg", "vendor_order_number_id", orderNumberIds);
  // 額外採購的物流單重量也要算進這期的運費成本
  const totalWeightKg =
    (shipments || []).reduce((s: number, sh: any) => s + (Number(sh.weight_kg) || 0), 0) +
    (await extraShipmentWeightKg(supabase, campaignId));

  // ── 讀回舊表：保留店家手填的儲存格（匯率、每公斤運費、其他成本）──
  const costId = requireCostSheetId();
  if (tabInfo?.legacyTabName) await renameTabIfNeeded(await getSheets(), costId, tabInfo.legacyTabName, tabName);
  const { sheets, sheetId } = await ensureSheetExists(costId, tabName);

  const manualValues = new Map<string, any>();
  try {
    const [valuesRes, formulasRes] = await Promise.all([
      sheets.spreadsheets.values.get({ spreadsheetId: costId, range: `'${tabName.replace(/'/g, "''")}'!A1:J200` }),
      sheets.spreadsheets.values.get({
        spreadsheetId: costId,
        range: `'${tabName.replace(/'/g, "''")}'!A1:J200`,
        valueRenderOption: "FORMULA",
      }),
    ]);
    const oldValues = valuesRes.data.values || [];
    const oldFormulas = formulasRes.data.values || [];
    oldValues.forEach((row: any[], i: number) => {
      const label = String(row?.[0] || "").trim();
      if (MANUAL_LABELS.includes(label)) {
        // 公式優先（店家可能填的是公式而不是固定數字）
        manualValues.set(label, oldFormulas[i]?.[2] ?? row?.[2] ?? "");
      }
    });
  } catch {
    // 分頁是新建的、還沒有內容，沒有舊值要保留
  }

  const fxRateCell = manualValues.get("匯率") ?? (campaign.split_calc_fx_rate ?? "");
  const perKgCell = manualValues.get("每公斤運費(NT$)") ?? (campaign.shipping_cost_per_kg ?? "");
  const otherCostCell = manualValues.get("其他成本") ?? "";

  // ── 組表格內容 ──────────────────────────────────────────────
  const data: (string | number)[][] = [];
  /** 加一列，回傳它在 Google Sheets 上的行號（從1開始）。
   *  之前用「陣列索引」當行號導致所有公式差1行、總覽算不出資料，改成寫入時當場記錄。 */
  const addRow = (row: (string | number)[]) => {
    data.push(row);
    return data.length; // data.length 就是這一列的行號（第1列 → length=1）
  };
  const pad = (arr: (string | number)[]) => {
    const r = [...arr];
    while (r.length < COLUMN_COUNT) r.push("");
    return r;
  };

  // ── 商品統計：這期總共要跟廠商買幾件（金額看下面的客戶明細）──
  addRow(pad(["【商品統計】"]));
  addRow(pad(["系列", "商品", "款式", "數量"]));
  products.forEach((p) => addRow(pad([p.series, p.name, p.style, p.qty])));
  addRow(pad([]));

  // ── 客戶明細：規格書3.3節要求「顧客姓名獨立成一欄，跟該筆訂單的滿贈選擇並列」──
  addRow(pad(["【客戶明細】"]));
  // 欄位：A帳號 B會員名稱 C訂單編號 D商品小計 E應收運費 F應收總額 G交易方式 H已收 I尚欠 J滿贈選擇
  addRow(pad(["帳號", "會員名稱", "訂單編號", "商品小計", "應收運費", "應收總額", "交易方式", "已收", "尚欠", "滿贈選擇"]));
  const displayNames = await displayNamesByUsername(supabase, (orders || []).map((o: any) => o.username));
  const customerRowNumbers: number[] = [];
  // 同一個帳號的訂單排在一起：客戶之間依「第一次下單時間」排，同一人的訂單之間依下單時間排
  const accountKey = (o: any) => String(o.username || "").trim().toLowerCase();
  const timeOf = (o: any) => new Date(o.created_at || 0).getTime();
  const firstOrderTime = new Map<string, number>();
  (orders || []).forEach((o: any) => {
    const k = accountKey(o);
    const t = timeOf(o);
    if (!firstOrderTime.has(k) || t < firstOrderTime.get(k)!) firstOrderTime.set(k, t);
  });
  const sortedOrders = [...(orders || [])].sort(
    (a: any, b: any) =>
      firstOrderTime.get(accountKey(a))! - firstOrderTime.get(accountKey(b))! ||
      accountKey(a).localeCompare(accountKey(b)) ||
      timeOf(a) - timeOf(b)
  );
  sortedOrders.forEach((o: any) => {
    const itemsSubtotal = (o.order_items || []).reduce((s: number, it: any) => s + (Number(it.subtotal) || 0), 0);
    const shippingFee = shippingFeeByOrder.get(o.id) || 0;
    const paid = Number(o.paid_amount) || 0;
    const giftText = (o.order_gift_selections || [])
      .map((g: any) => `${g.style_name_snapshot} x${g.qty}`)
      .join("、");
    // 台幣金額一律無條件進位（規格書2.6節：匯率換算的結果進位），不能出現小數
    const memberName = displayNames.get(String(o.username || "").trim().toLowerCase()) || "";
    const r = addRow(pad([o.username, memberName, o.order_no, Math.ceil(itemsSubtotal), Math.ceil(shippingFee), "", paymentLabel(o.payment), Math.ceil(paid), "", giftText]));
    customerRowNumbers.push(r);
    // 應收總額(F)＝商品小計(D)＋應收運費(E)；尚欠(I)＝應收總額(F)−已收(H)（兩者都進位，避免公式算出小數）
    data[r - 1][5] = `=CEILING(D${r}+E${r})`;
    data[r - 1][8] = `=CEILING(F${r}-H${r})`;
  });
  const firstCustomerRow = customerRowNumbers[0];
  const lastCustomerRow = customerRowNumbers[customerRowNumbers.length - 1];
  addRow(pad([]));

  // ── 收入 ──
  addRow(pad(["【收入】"]));
  const incomeProductRow = addRow(
    pad(["商品收入", "", firstCustomerRow ? `=CEILING(SUM(D${firstCustomerRow}:D${lastCustomerRow}))` : 0])
  );
  const incomeShippingRow = addRow(
    pad(["顧客運費", "", firstCustomerRow ? `=CEILING(SUM(E${firstCustomerRow}:E${lastCustomerRow}))` : 0])
  );
  const totalIncomeRow = addRow(pad(["總收入", "", `=CEILING(C${incomeProductRow}+C${incomeShippingRow})`]));
  addRow(pad([]));

  // ── 成本 ──
  addRow(pad(["【成本】"]));
  const fxRow = addRow(pad(["匯率", "", fxRateCell, "← 這格自己填（系統不覆蓋）"]));
  const purchaseRow = addRow(pad(["採購實收合計(￥)", "", purchaseNetTotal, "所有採購單的實收加總（已含折扣與額外調整）"]));
  const purchaseCostRow = addRow(pad(["進貨成本(NT$)", "", `=CEILING(C${purchaseRow}*C${fxRow})`]));
  const extraRow = addRow(pad(["額外採購(￥)", "", extraPurchaseTotal]));
  const extraCostRow = addRow(pad(["額外採購成本(NT$)", "", `=CEILING(C${extraRow}*C${fxRow})`]));
  const weightRow = addRow(pad(["總重量(KG)", "", totalWeightKg, "所有物流單號的重量加總"]));
  const perKgRow = addRow(pad(["每公斤運費(NT$)", "", perKgCell, "← 這格自己填（系統不覆蓋）"]));
  const shippingCostRow = addRow(pad(["運費成本(NT$)", "", `=CEILING(C${weightRow}*C${perKgRow})`]));
  const otherRow = addRow(pad(["其他成本", "", otherCostCell, "← 這格自己填（系統不覆蓋）"]));
  const totalCostRow = addRow(
    pad([
      "總成本(NT$)",
      "",
      `=CEILING(C${purchaseCostRow}+C${extraCostRow}+C${shippingCostRow}+IF(C${otherRow}="",0,C${otherRow}))`,
    ])
  );
  addRow(pad([]));

  // ── 總覽 ──
  addRow(pad(["【總覽】"]));
  addRow(pad(["總收入(NT$)", "", `=C${totalIncomeRow}`]));
  addRow(pad(["總成本(NT$)", "", `=C${totalCostRow}`]));
  const netProfitRow = addRow(pad(["淨利潤(NT$)", "", `=C${totalIncomeRow}-C${totalCostRow}`]));
  // 已收／未收合計：給最上面的「總覽」分頁用標籤找到（總覽不再記行號，所以同步一個檔期時不用重跑其他檔期）
  addRow(pad(["已收合計(NT$)", "", firstCustomerRow ? `=SUM(H${firstCustomerRow}:H${lastCustomerRow})` : 0]));
  addRow(pad(["未收合計(NT$)", "", firstCustomerRow ? `=SUM(I${firstCustomerRow}:I${lastCustomerRow})` : 0]));
  addRow(pad(["淨利潤率", "", `=IF(C${totalIncomeRow}=0,"",C${netProfitRow}/C${totalIncomeRow})`]));

  // ── 額外採購明細（方便核對）──
  if (extraRows.length > 0) {
    addRow(pad([]));
    addRow(pad(["【額外採購明細】"]));
    addRow(pad(["滿贈款式", "數量", "成本(￥)"]));
    extraRows.forEach((r) => addRow(pad([r.styleName, r.qty, r.subtotal])));
  }

  // 清空範圍要貼合實際欄數（新分頁預設只有 A~Z 共26欄，用預設值容易超出範圍報錯），
  // 列數取「舊資料可能的長度」與「這次要寫的長度」的較大值，確保舊內容被清乾淨
  const clearRows = Math.max(data.length + 50, 200);
  const requests: BatchRequest[] = [
    // 先確保分頁夠大：新分頁預設 1000 列 x 26 欄，資料多的時候要先擴充，不然寫入會超出範圍
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { rowCount: Math.max(clearRows, 1000), columnCount: Math.max(COLUMN_COUNT, 26) } },
        fields: "gridProperties.rowCount,gridProperties.columnCount",
      },
    },
    buildUnhideColumnsRequest(sheetId, 0, 26),
    buildClearRequest(sheetId, clearRows, COLUMN_COUNT),
    buildWriteRequest(sheetId, 0, 0, data),
    ...buildFormatHeaderRequests(sheetId, COLUMN_COUNT),
  ];
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: costId, requestBody: { requests } });

  return {
    tabName,
    incomeRow: totalIncomeRow,
    costRow: totalCostRow,
    profitRow: netProfitRow,
    custStartRow: firstCustomerRow || 0,
    custCount: customerRowNumbers.length,
  };
}

/**
 * 「總覽」分頁：把所有檔期的收入／成本／淨利潤彙總成一張表。
 * 每一格用公式「到那個檔期的分頁找寫著『總收入』等標籤的那一列」，不記行號——
 * 所以某個檔期的成本表重寫後總覽會自動拿到新數字，同步一個檔期時不用為了更新總覽重跑其他檔期。
 * 這裡只需要知道「有哪些檔期分頁」，不碰各檔期的內容。
 */
export async function syncCostSummary(): Promise<void> {
  const costId = requireCostSheetId();
  // 總覽固定放在第一個分頁，打開試算表就先看到
  const { sheets, sheetId } = await ensureSheetExists(costId, "總覽", 0);

  // 有成本分頁的檔期才列（還沒同步過的檔期沒有分頁，公式會抓不到）；依開放時間由舊到新
  const supabase = getSupabaseAdmin();
  const infos = (await campaignTabInfos(supabase)).sort(
    (a, b) => new Date(a.opensAt || 0).getTime() - new Date(b.opensAt || 0).getTime()
  );
  const meta = await sheets.spreadsheets.get({ spreadsheetId: costId, fields: "sheets.properties.title" });
  const existingTabs = new Set((meta.data.sheets || []).map((sh: any) => sh.properties?.title));
  // 分頁名稱是「店鋪_檔期名稱」；還沒改名的舊分頁（只有檔期名稱）也照樣列進來
  const tabNames = infos
    .map((c) => (existingTabs.has(c.tabName) ? c.tabName : c.legacyTabName && existingTabs.has(c.legacyTabName) ? c.legacyTabName : null))
    .filter((n): n is string => !!n);

  const header = ["檔期", "銷售(收入)", "進貨成本", "淨利潤", "已收款金額", "未收款金額", "淨利潤率"];
  const data: (string | number)[][] = [header];
  const pick = (ref: string, label: string) => `=IFERROR(INDEX(${ref}C:C,MATCH("${label}",${ref}A:A,0)),0)`;

  tabNames.forEach((tabName: string, i: number) => {
    const row = i + 2;
    const ref = `'${tabName.replace(/'/g, "''")}'!`;
    data.push([
      tabName,
      pick(ref, "總收入"),
      pick(ref, "總成本(NT$)"),
      pick(ref, "淨利潤(NT$)"),
      pick(ref, "已收合計(NT$)"),
      pick(ref, "未收合計(NT$)"),
      `=IF(B${row}=0,"",D${row}/B${row})`,
    ]);
  });

  const n = tabNames.length;
  if (n > 0) {
    const first = 2;
    const last = 1 + n;
    const totalRow = n + 3;
    data.push(["", "", "", "", "", "", ""]);
    data.push([
      "合計",
      `=SUM(B${first}:B${last})`,
      `=SUM(C${first}:C${last})`,
      `=SUM(D${first}:D${last})`,
      `=SUM(E${first}:E${last})`,
      `=SUM(F${first}:F${last})`,
      `=IF(B${totalRow}=0,"",D${totalRow}/B${totalRow})`,
    ]);
  }

  const requests: BatchRequest[] = [
    buildUnhideColumnsRequest(sheetId, 0, 26),
    buildClearRequest(sheetId, Math.max(data.length + 50, 200), 7),
    buildWriteRequest(sheetId, 0, 0, data),
    ...buildFormatHeaderRequests(sheetId, 7),
  ];
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: costId, requestBody: { requests } });
}
