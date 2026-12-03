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
