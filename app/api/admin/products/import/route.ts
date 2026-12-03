import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { requireAdminSession } from "@/lib/adminAuth";
import { toDirectImageUrl } from "@/lib/imageUrl";
import { parseDriveFolderId, listDriveFolderImages, normalizeImageKey, normalizeFileKey, DriveImageFile } from "@/lib/googleDrive";
import * as XLSX from "xlsx";

/** 一個雲端圖片資料夾的檔名索引（同一個資料夾被好幾個系列共用時只讀一次） */
interface FolderIndex {
  label: string; // 第一個用到它的系列名稱，結果訊息用
  byKey: Map<string, DriveImageFile>;
  all: DriveImageFile[];
  used: Set<string>;
  duplicateIds: Set<string>;
}

/** 依序找第一個對得到的檔名，找到就標記為已使用 */
function pickImage(folder: FolderIndex, candidates: string[]): DriveImageFile | null {
  for (const c of candidates) {
    const f = folder.byKey.get(normalizeImageKey(c));
    if (f) {
      folder.used.add(f.id);
      return f;
    }
  }
  return null;
}

function driveFileToImageUrl(f: DriveImageFile): string {
  return toDirectImageUrl(`https://drive.google.com/file/d/${f.id}/view`);
}

export const dynamic = "force-dynamic";

/**
 * 商品批次匯入（2.2節）：欄位「系列名稱｜系列圖片網址｜商品名稱｜款式｜金額｜運費金額｜是否滿減(v)｜圖片網址｜封面圖網址」，
 * 一列＝一個具體款式，同名商品自動歸到同一組（比照 mibu-app 原本模式，products 本身就是扁平結構）。
 *
 * 修正：改成「選一個分類 → 依 Excel 裡的『系列名稱』欄位，在該分類底下自動建立/沿用對應的系列」，
 * 一次可以匯入好幾個不同系列的商品，不用先手動一個一個把系列建好。
 *
 * 「金額」是人民幣原幣、「運費金額」是台幣，兩個幣別不同。
 * 「圖片網址」是這個款式自己的照片；「封面圖網址」是商品層級共用的封面圖，同名的列只要有任何一列填了，
 * 這個商品名稱底下所有款式列都會同步套用同一張封面圖。
 * 表單欄位：file（CSV/Excel 檔案）、categoryId（要匯入到哪個分類）
 */
export async function POST(req: Request) {
  try {
    requireAdminSession(req);
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 401 });
  }

  try {
    const form = await req.formData();
    const file = form.get("file") as File | null;
    const categoryId = form.get("categoryId") as string | null;
    if (!file) return NextResponse.json({ error: "請選擇要上傳的檔案" }, { status: 400 });
    if (!categoryId) return NextResponse.json({ error: "請選擇要匯入到哪個分類" }, { status: 400 });

    const buf = Buffer.from(await file.arrayBuffer());
    const wb = XLSX.read(buf, { type: "buffer" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" }) as Record<string, any>[];
    // 「是否缺貨」是選用欄位：Excel 有這一欄才處理（v＝缺貨、留空＝有貨），
    // 以前沒有這一欄的檔案完全不動缺貨狀態（defval:"" 讓每一列都會帶著所有標題欄位，所以看第一列就知道有沒有這欄）
    const hasSoldOutColumn = rows.length > 0 && Object.prototype.hasOwnProperty.call(rows[0], "是否缺貨");

    if (rows.length === 0) return NextResponse.json({ error: "檔案裡沒有資料列" }, { status: 400 });

    const supabase = getSupabaseAdmin();

    // 「圖片資料夾」欄：每個系列只要有一列填就好，系統依檔名自動對應圖片。
    // 檔名規則：系列.jpg＝系列圖、商品名稱.jpg＝封面（沒款式的商品就是它的圖）、
    // 款式.jpg 或 商品名稱_款式.jpg＝款式圖（後者優先）
    const folderBySeriesName = new Map<string, FolderIndex | null>();
    const folderCache = new Map<string, FolderIndex | null>();
    const folderErrors: string[] = [];
    const imageDuplicates: string[] = [];
    for (const row of rows) {
      const sName = String(row["系列名稱"] ?? "").trim();
      const folderRaw = String(row["圖片資料夾"] ?? "").trim();
      if (!sName || !folderRaw || folderBySeriesName.has(sName)) continue;
      const folderId = parseDriveFolderId(folderRaw);
      if (!folderId) {
        folderErrors.push(`「${sName}」的圖片資料夾連結看不懂：${folderRaw}`);
        folderBySeriesName.set(sName, null);
        continue;
      }
      if (!folderCache.has(folderId)) {
        try {
          const files = await listDriveFolderImages(folderId);
          const index: FolderIndex = { label: sName, byKey: new Map(), all: files, used: new Set(), duplicateIds: new Set() };
          files.forEach((f) => {
            const k = normalizeFileKey(f.name);
            const existing = index.byKey.get(k);
            if (existing) {
              index.duplicateIds.add(f.id);
              imageDuplicates.push(`${sName} 資料夾：${f.name} 跟 ${existing.name} 同名，使用 ${existing.name}`);
            } else {
              index.byKey.set(k, f);
            }
          });
          folderCache.set(folderId, index);
        } catch (e: any) {
          folderErrors.push(`「${sName}」的圖片資料夾讀不到，請確認連結和共用設定（${e?.message || "未知錯誤"}）`);
          folderCache.set(folderId, null);
        }
      }
      folderBySeriesName.set(sName, folderCache.get(folderId) || null);
    }
    const imageMissing: string[] = [];
    const folderCoverByKey = new Map<string, { seriesId: string; name: string; coverUrl: string }>();

    // 依「系列名稱」找出或建立系列：同一間店裡同名的系列視為同一個，不看分類。
    // （之前是「分類＋系列名稱」，同一個系列匯入到另一個分類時會重複建出兩個系列）
    // 舊資料匯入的封存系列不算；同名的系列已經有好幾個（以前重複建的），用最早建立的那個並提醒。
    const seriesCache = new Map<string, string>(); // 系列名稱 -> series_id
    const sortOrderBySeriesId = new Map<string, number>();
    const duplicateSeries: string[] = [];
    const { data: targetCategory } = await supabase.from("categories").select("store_id").eq("id", categoryId).maybeSingle();
    async function resolveSeriesId(seriesName: string, seriesImageUrl: string): Promise<string> {
      if (seriesCache.has(seriesName)) return seriesCache.get(seriesName)!;
      let sameName = supabase
        .from("series")
        .select("id, image_url")
        .eq("name", seriesName)
        .or("is_legacy_archive.is.null,is_legacy_archive.eq.false")
        .order("created_at", { ascending: true });
      if (targetCategory?.store_id) sameName = sameName.eq("store_id", targetCategory.store_id);
      const { data: sameNameRows } = await sameName;
      if (sameNameRows && sameNameRows.length > 1) {
        duplicateSeries.push(`「${seriesName}」有 ${sameNameRows.length} 個同名系列，已匯入到最早建立的那個；其他同名系列建議到系列管理合併或改名`);
      }
      const existingSeries = sameNameRows?.[0] || null;
      if (existingSeries) {
        // 系列已經存在：如果它原本沒有圖片、而這次 Excel 有填，就順便補上
        if (seriesImageUrl && !existingSeries.image_url) {
          await supabase.from("series").update({ image_url: toDirectImageUrl(seriesImageUrl) }).eq("id", existingSeries.id);
        }
        // 系列可以掛多個分類，前台是從 series_categories 反查的，
        // 舊系列可能還沒寫進關聯表，這裡補上才不會在前台消失
        await supabase
          .from("series_categories")
          .upsert({ series_id: existingSeries.id, category_id: categoryId }, { onConflict: "series_id,category_id" });
        seriesCache.set(seriesName, existingSeries.id);
        return existingSeries.id;
      }
      const { data: lastSeries } = await supabase.from("series").select("sort_order").eq("category_id", categoryId).order("sort_order", { ascending: false }).limit(1);
      const nextSeriesSort = lastSeries && lastSeries.length > 0 ? lastSeries[0].sort_order + 1 : 0;
      const { data: created, error: createErr } = await supabase
        .from("series")
        .insert({
          name: seriesName,
          category_id: categoryId,
          store_id: targetCategory?.store_id || undefined, // 跟匯入的分類同一間店
          sort_order: nextSeriesSort,
          is_visible: true,
          image_url: seriesImageUrl ? toDirectImageUrl(seriesImageUrl) : null,
        })
        .select()
        .single();
      if (createErr || !created) throw new Error(`建立系列「${seriesName}」失敗：${createErr?.message || "未知錯誤"}`);
      // 前台是從 series_categories 反查系列的，不寫這張表的話前台看不到
      await supabase.from("series_categories").insert({ series_id: created.id, category_id: categoryId });
      seriesCache.set(seriesName, created.id);
      return created.id;
    }

    async function nextSortOrderFor(seriesId: string): Promise<number> {
      if (!sortOrderBySeriesId.has(seriesId)) {
        const { data: existing } = await supabase.from("products").select("sort_order").eq("series_id", seriesId).order("sort_order", { ascending: false }).limit(1);
        sortOrderBySeriesId.set(seriesId, existing && existing.length > 0 ? existing[0].sort_order + 1 : 0);
      }
      const current = sortOrderBySeriesId.get(seriesId)!;
      sortOrderBySeriesId.set(seriesId, current + 1);
      return current;
    }

    let success = 0;
    let created = 0;
    let updated = 0;
    const failed: string[] = [];
    const insertRows: any[] = [];
    // 封面圖是「系列 + 商品名稱」層級共用的，最後統一同步
    const coverImageByKey = new Map<string, { seriesId: string; name: string; coverUrl: string }>();
    const shippingFeeByProduct = new Map<string, { seriesId: string; name: string; fee: number }>();
    const createdSeriesNames = new Set<string>();

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const rowNum = idx + 2; // 試算表第1列是標題，資料從第2列開始
      const seriesName = String(row["系列名稱"] ?? "").trim();
      const seriesImageUrl = String(row["系列圖片網址"] ?? "").trim();
      const name = String(row["商品名稱"] ?? "").trim();
      const style = String(row["款式"] ?? "").trim();
      const priceRaw = row["金額"];
      const shippingRaw = row["運費金額"];
      const discountRaw = String(row["是否滿減"] ?? "").trim().toLowerCase();
      const imageUrlRaw = String(row["圖片網址"] ?? "").trim();
      const coverImageUrlRaw = String(row["封面圖網址"] ?? "").trim();
      const isSoldOut = hasSoldOutColumn ? ["v", "ｖ", "✓", "y", "yes", "是"].includes(String(row["是否缺貨"] ?? "").trim().toLowerCase()) : null;

      if (!seriesName) {
        failed.push(`第 ${rowNum} 列：缺少系列名稱，略過`);
        continue;
      }
      if (!name) {
        failed.push(`第 ${rowNum} 列：缺少商品名稱，略過`);
        continue;
      }
      const price = Number(priceRaw);
      if (!isFinite(price) || price < 0) {
        failed.push(`第 ${rowNum} 列：${name}${style ? `（${style}）` : ""} — 金額格式不正確，略過`);
        continue;
      }
      const shippingFee = shippingRaw === "" ? 0 : Number(shippingRaw);
      if (!isFinite(shippingFee) || shippingFee < 0) {
        failed.push(`第 ${rowNum} 列：${name}${style ? `（${style}）` : ""} — 運費金額格式不正確，略過`);
        continue;
      }

      let seriesId: string;
      try {
        const hadBefore = seriesCache.has(seriesName);
        seriesId = await resolveSeriesId(seriesName, seriesImageUrl);
        if (!hadBefore) createdSeriesNames.add(seriesName);
      } catch (e: any) {
        failed.push(`第 ${rowNum} 列：${e.message}`);
        continue;
      }

      const hasDiscountFlag = discountRaw === "v";
      const coverKey = `${seriesId}||${name}`;
      // 運費是「商品」層級的，同名商品共用；取第一個有填的值
      if (!shippingFeeByProduct.has(coverKey)) {
        shippingFeeByProduct.set(coverKey, { seriesId, name, fee: shippingFee });
      }
      if (coverImageUrlRaw && !coverImageByKey.has(coverKey)) {
        coverImageByKey.set(coverKey, { seriesId, name, coverUrl: toDirectImageUrl(coverImageUrlRaw) });
      }

      // 圖片資料夾：Excel 有直接填圖片網址的優先，沒填才用資料夾裡的圖
      let folderImageUrl = "";
      const folder = folderBySeriesName.get(seriesName) || null;
      if (folder) {
        const f = pickImage(folder, style ? [`${name}_${style}`, style] : [name]);
        if (f) folderImageUrl = driveFileToImageUrl(f);
        else if (!imageUrlRaw) imageMissing.push(`${seriesName} / ${name}${style ? `（${style}）` : ""}`);
        if (!folderCoverByKey.has(coverKey)) {
          const c = pickImage(folder, [name]);
          if (c) folderCoverByKey.set(coverKey, { seriesId, name, coverUrl: driveFileToImageUrl(c) });
        }
      }
      const effectiveImageUrl = imageUrlRaw ? toDirectImageUrl(imageUrlRaw) : folderImageUrl;

      // 同一個系列＋同商品名稱＋同款式視為同一筆商品：已存在就更新（用Excel的新資料覆蓋），不存在才新增
      const { data: existingProduct } = await supabase
        .from("products")
        .select("id")
        .eq("series_id", seriesId)
        .eq("name", name)
        .eq("style", style)
        .maybeSingle();

      if (existingProduct) {
        const updates: any = {
          price,
          shipping_fee: shippingFee,
          has_discount_flag: hasDiscountFlag,
        };
        if (isSoldOut !== null) updates.is_sold_out = isSoldOut;
        // 圖片欄位留空時不覆蓋既有圖片（避免不小心把之前設定好的圖清掉）
        if (effectiveImageUrl) updates.image_url = effectiveImageUrl;
        const { error: updateErr } = await supabase.from("products").update(updates).eq("id", existingProduct.id);
        if (updateErr) {
          failed.push(`第 ${rowNum} 列：${name}${style ? `（${style}）` : ""} — 更新失敗：${updateErr.message}`);
          continue;
        }
        updated++;
      } else {
        insertRows.push({
          series_id: seriesId,
          name,
          style,
          price,
          shipping_fee: shippingFee,
          has_discount_flag: hasDiscountFlag,
          is_sold_out: isSoldOut === true,
          cod_allowed: true,
          image_url: effectiveImageUrl || null,
          sort_order: await nextSortOrderFor(seriesId),
        });
        created++;
      }
      success++;
    }

    if (insertRows.length > 0) {
      const { error } = await supabase.from("products").insert(insertRows);
      if (error) return NextResponse.json({ error: "寫入資料庫失敗：" + error.message }, { status: 500 });
    }

    // 資料夾裡的封面圖：Excel 有填封面圖網址的商品以 Excel 為準
    for (const [key, v] of folderCoverByKey.entries()) {
      if (!coverImageByKey.has(key)) coverImageByKey.set(key, v);
    }

    // 系列圖：資料夾裡有「系列」這張圖就每次都覆蓋
    for (const [sName, sId] of seriesCache.entries()) {
      const folder = folderBySeriesName.get(sName) || null;
      if (!folder) continue;
      const f = pickImage(folder, ["系列"]);
      if (f) await supabase.from("series").update({ image_url: driveFileToImageUrl(f) }).eq("id", sId);
    }

    // 資料夾裡沒對到任何商品的圖，列出來讓店家檢查檔名
    const imageUnused: string[] = [];
    for (const folder of folderCache.values()) {
      if (!folder) continue;
      folder.all.forEach((f) => {
        if (!folder.used.has(f.id) && !folder.duplicateIds.has(f.id)) imageUnused.push(`${folder.label} 資料夾 / ${f.name}`);
      });
    }

    // 封面圖統一同步到每個「系列＋商品名稱」底下的所有款式列
    for (const { seriesId, name, coverUrl } of coverImageByKey.values()) {
      await supabase.from("products").update({ cover_image_url: coverUrl }).eq("series_id", seriesId).eq("name", name);
    }

    // 運費同理：同一個商品名稱底下的所有款式共用同一個運費
    for (const { seriesId, name, fee } of shippingFeeByProduct.values()) {
      await supabase.from("products").update({ shipping_fee: fee }).eq("series_id", seriesId).eq("name", name);
    }

    return NextResponse.json({
      total: rows.length,
      success,
      created,
      updated,
      failed,
      seriesCount: seriesCache.size,
      seriesNames: Array.from(seriesCache.keys()),
      imageMissing,
      imageUnused,
      imageDuplicates,
      folderErrors,
      duplicateSeries,
    });
  } catch (e: any) {
    return NextResponse.json({ error: e.message || "匯入失敗" }, { status: 500 });
  }
}
