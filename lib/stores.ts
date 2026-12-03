/**
 * 多店鋪共用的小工具。
 * 店鋪代碼（slug）會出現在前台網址（?store=代碼），只能用小寫英文、數字和「-」。
 */
export const STORE_NAME_MAX = 20;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,29}$/;

/** 檢查店名和代碼；excludeId：修改自己時排除自己。回傳錯誤訊息，沒問題回傳 null */
export async function storeInputError(supabase: any, name: string, slug: string, excludeId?: string): Promise<string | null> {
  if (!name) return "請輸入店鋪名稱";
  if (name.length > STORE_NAME_MAX) return `店鋪名稱最多 ${STORE_NAME_MAX} 個字`;
  if (!slug) return "請輸入店鋪代碼";
  if (!SLUG_RE.test(slug)) return "店鋪代碼只能用小寫英文、數字和「-」，最多 30 個字，例如 genshin";

  let q1 = supabase.from("stores").select("id").eq("slug", slug);
  if (excludeId) q1 = q1.neq("id", excludeId);
  const { data: sameSlug } = await q1.limit(1);
  if (sameSlug && sameSlug.length > 0) return "這個店鋪代碼已經有其他店在用";

  let q2 = supabase.from("stores").select("id").eq("name", name);
  if (excludeId) q2 = q2.neq("id", excludeId);
  const { data: sameName } = await q2.limit(1);
  if (sameName && sameName.length > 0) return "已經有同名的店鋪";

  return null;
}

export type StoreRow = { id: string; name: string; slug: string; sortOrder: number };

/** 所有店鋪，依前台選單順序（排第一的是預設店鋪） */
export async function listStores(supabase: any): Promise<StoreRow[]> {
  const { data } = await supabase
    .from("stores")
    .select("id, name, slug, sort_order, created_at")
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  return (data || []).map((s: any) => ({ id: s.id, name: s.name, slug: s.slug, sortOrder: s.sort_order }));
}

/**
 * 前台網址的 ?store=代碼 → 店鋪。
 * 沒帶代碼、或代碼對不到（例如舊的分享連結、代碼被改過）一律回預設店鋪，舊連結才不會壞。
 */
export async function resolveStore(supabase: any, slug: string | null | undefined): Promise<StoreRow | null> {
  const stores = await listStores(supabase);
  const s = String(slug || "").trim().toLowerCase();
  return (s && stores.find((x) => x.slug === s)) || stores[0] || null;
}
