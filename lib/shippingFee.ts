import { selectIn } from "@/lib/dbBatch";

/**
 * 訂單品項 → 每件運費（台幣，商品設定的固定運費）。
 * 出貨作業頁和訂單管理頁建立出貨批次都用這一份。
 * 一張訂單可以跨好幾個系列，所以一律用「品項自己的系列」找商品；品項沒有記系列的舊資料，才退回用訂單的系列。
 * 查詢都分批讀完，不會被 Supabase 的 1000 筆上限截掉。
 */
export async function unitShippingFeeByOrderItem(supabase: any, orderItemIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const orderItems = await selectIn(supabase, "order_items", "id, order_id, product_name, style, series_id", "id", orderItemIds);
  if (orderItems.length === 0) return result;

  // 品項沒有系列的，用訂單的系列
  const needOrderSeries = Array.from(new Set(orderItems.filter((it: any) => !it.series_id).map((it: any) => it.order_id)));
  const orderSeries = new Map<string, string>();
  if (needOrderSeries.length > 0) {
    const orders = await selectIn(supabase, "orders", "id, series_id", "id", needOrderSeries);
    orders.forEach((o: any) => o.series_id && orderSeries.set(o.id, o.series_id));
  }
  const seriesOf = (it: any) => it.series_id || orderSeries.get(it.order_id) || null;

  const seriesIds = Array.from(new Set(orderItems.map(seriesOf).filter(Boolean))) as string[];
  const products = await selectIn(supabase, "products", "id, name, style, series_id, shipping_fee", "series_id", seriesIds);
  const feeByKey = new Map<string, number>(
    products.map((p: any) => [`${p.series_id}||${p.name}||${p.style || ""}`, Number(p.shipping_fee) || 0])
  );
  orderItems.forEach((it: any) => {
    result.set(it.id, feeByKey.get(`${seriesOf(it)}||${it.product_name}||${it.style || ""}`) || 0);
  });
  return result;
}
