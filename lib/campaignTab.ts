import { listStores } from "@/lib/stores";

/** 分頁名稱不能有這些字元，長度也有上限 */
export function safeTabName(name: string): string {
  return (name || "未命名檔期").replace(/[\\/?*\[\]:]/g, "_").slice(0, 90);
}

export type CampaignTabInfo = {
  id: string;
  name: string;
  opensAt: string | null;
  tabName: string;          // 新的分頁名稱：店鋪_檔期名稱
  legacyTabName: string | null; // 多店鋪之前的舊分頁名稱（只有檔期名稱）；這個檔期可以接手舊分頁時才有值
};

/**
 * 所有檔期的試算表分頁名稱。多店鋪之後分頁名稱改成「店鋪_檔期名稱」（例如「崩壞:星穹鐵道_4.5代購」，
 * 冒號等分頁不允許的字元會換成「_」）。
 * 舊的分頁只有檔期名稱；同名檔期有好幾個時（不同店同名），由最早建立的那個接手舊分頁，避免兩個檔期搶同一個分頁。
 */
export async function campaignTabInfos(supabase: any): Promise<CampaignTabInfo[]> {
  const stores = await listStores(supabase);
  const storeName = new Map(stores.map((s) => [s.id, s.name]));
  const { data } = await supabase.from("campaigns").select("id, name, store_id, opens_at, created_at").order("created_at", { ascending: true });
  const claimed = new Set<string>();
  return (data || []).map((c: any) => {
    const legacy = safeTabName(c.name);
    let legacyTabName: string | null = null;
    if (!claimed.has(legacy)) {
      claimed.add(legacy);
      legacyTabName = legacy;
    }
    const sName = storeName.get(c.store_id) || "";
    return {
      id: c.id,
      name: c.name,
      opensAt: c.opens_at,
      tabName: safeTabName(sName ? `${sName}_${c.name}` : c.name),
      legacyTabName,
    };
  });
}

export async function campaignTabInfo(supabase: any, campaignId: string): Promise<CampaignTabInfo | null> {
  return (await campaignTabInfos(supabase)).find((c) => c.id === campaignId) || null;
}
