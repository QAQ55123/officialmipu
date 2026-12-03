"use client";
import { useEffect, useState, useRef, useMemo } from "react";
import { sizedImageUrl } from "@/lib/imageUrl";
import { Menu, Search, UserCircle, ShoppingCart, X, ChevronDown, ChevronRight, Heart, Bell } from "lucide-react";
import { resolveTxnRate, ceilToTwd, CampaignRates } from "@/lib/txnRate";
import { normalizeDisplayName, displayNameFormatError, DISPLAY_NAME_MAX } from "@/lib/displayName";
import { paymentLabel } from "@/lib/util";

type Category = { id: string; name: string; parentId: string | null };
type Plan = {
  id: string; name: string; imageUrl?: string;
  categoryId?: string | null; categoryName?: string | null; categoryParentId?: string | null;
  promoImages?: string[];
  storeId?: string | null; // 多店鋪：這個系列屬於哪間店
};
type StoreInfo = { id: string; name: string; slug: string; sortOrder: number };
type Product = { id: string; name: string; style: string; price: number; imageUrl?: string; hasDiscountFlag?: boolean; codAllowed?: boolean; linkedGiftStyleId?: string | null; coverImageUrl?: string | null; altSiteBankPrice?: number | null; altSiteCodPrice?: number | null; isSoldOut?: boolean; };
type CartItem = { name: string; style: string; qty: number };
type GlobalCartEntry = {
  planId: string;
  planName: string;
  productName: string;
  style: string;
  qty: number;
  price: number;
  imageUrl?: string;
  altSiteBankPrice?: number | null;
  altSiteCodPrice?: number | null;
  storeId?: string | null; // 多店鋪：這個商品屬於哪間店（購物車依店鋪分組、一次結一間店）
  addedAt?: number; // 加入購物車的時間：最後加入商品的那間店排在購物車最上面
};

const FULFILLMENT_STATUS_MAP: Record<string, { label: string; color: string }> = {
  purchased: { label: "商品已購買", color: "#4bd6af" },
  shipping: { label: "運輸中", color: "#f5cf78" },
  arrived: { label: "已到貨", color: "#fa4166" },
  distributing: { label: "已開賣場", color: "#16a34a" },
};
type Identity = { username: string; displayName?: string | null; profileUrl: string; email: string; emailVerified: boolean; pendingProfileUrl?: string | null } | null;
type PendingAction = null | "order" | "history" | "favorites" | "checkout";

const fmt = (n: number) => new Intl.NumberFormat("zh-TW").format(Math.round(n));
/** 原幣（人民幣）金額：保留小數，例如 19.9 就顯示 19.9，不做四捨五入。
 *  台幣換算後的金額仍然用 fmt() 取整數。 */
const fmtOriginal = (n: number) => new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 2 }).format(n);
// 這件商品單獨算，會不會自己就已經達到廠商滿贈上限（2.7節拆單邏輯的簡化版，只看單一商品）
/**
 * 獨立網頁（/gift）專用價格判斷：
 * 有設定 altSiteBankPrice / altSiteCodPrice 的商品（滿贈分類商品），在獨立網頁上要用這兩個台幣價格，
 * 依顧客選的付款方式決定用哪一個；沒設定的一般商品，跟主站完全一樣（原幣＋匯率換算）。
 */
function hasAltSitePrice(p: { altSiteBankPrice?: number | null; altSiteCodPrice?: number | null } | undefined): boolean {
  if (!p) return false;
  return p.altSiteBankPrice != null || p.altSiteCodPrice != null;
}

/** 依付款方式取出獨立網頁該用的價格；payment 傳 null 代表還沒選（購物車階段） */
function altSitePriceFor(
  p: { altSiteBankPrice?: number | null; altSiteCodPrice?: number | null } | undefined,
  payment: "匯款" | "取付" | null
): number | null {
  if (!p) return null;
  if (payment === "取付") return p.altSiteCodPrice ?? p.altSiteBankPrice ?? null;
  return p.altSiteBankPrice ?? p.altSiteCodPrice ?? null;
}

function singleItemGiftCap(unitPrice: number, campaign: any): number | null {
  if (!campaign?.gift_base_unit || !campaign?.vendor_order_gift_cap) return null;
  const baseUnit = campaign.gift_base_unit;
  const cap = campaign.vendor_order_gift_cap;
  const perUnitQuota = Math.min(Math.floor(unitPrice / baseUnit), cap);
  return perUnitQuota >= cap ? cap : null;
}

export default function Home() {
  const [view, setView] = useState<"identity" | "plans" | "order" | "history" | "account" | "favorites" | "cart" | "checkout">("plans");

  // 獨立網頁（/gift）：跟主站共用同一套畫面，唯一差別是滿贈分類的商品改用「獨立網頁專用價格」
  // （匯款價／取付價兩種台幣金額），其餘一般商品完全一樣。比照 mibu-app 原本 /remit 的做法。
  const [isAltSite, setIsAltSite] = useState(false);
  useEffect(() => {
    setIsAltSite(window.location.pathname.startsWith("/gift"));
  }, []);
  const [identity, setIdentity] = useState<Identity>(null);
  const identityRef = useRef<Identity>(null);
  useEffect(() => { identityRef.current = identity; }, [identity]);
  const [toast, setToast] = useState("");
  // 2.5節：檔期是否開放中，只影響「能不能結帳」，不影響瀏覽／加入購物車
  const [campaignOpen, setCampaignOpen] = useState(true); // 先預設true，抓到真實狀態前不擋顧客
  // 2.4節：檔期層級的取付總上限（不是每個系列各自的上限）
  const [campaignCodAvailable, setCampaignCodAvailable] = useState(true);
  // 這位顧客在目前檔期已經用掉多少取付額度（一般／滿贈分開），用來在選取付的當下就判斷夠不夠
  const [myCodUsed, setMyCodUsed] = useState({ regularUsed: 0, giftUsed: 0 });
  const [campaignCodCap, setCampaignCodCap] = useState<number | null>(null);
  const [campaignCodUsed, setCampaignCodUsed] = useState(0);
  // 滿贈系列商品有自己獨立的取付額度，跟一般商品分開累計、互不影響
  const [giftCodAvailable, setGiftCodAvailable] = useState(true);
  const [giftCodCap, setGiftCodCap] = useState<number | null>(null);
  const [giftCodUsed, setGiftCodUsed] = useState(0);
  const [currentCampaign, setCurrentCampaign] = useState<any | null>(null); // 完整檔期資料，含8種匯率、滿贈基礎設定
  // ---- 多店鋪 ----
  // stores：所有店鋪（排第一的是預設店鋪）；storeSlug：目前瀏覽的店（網址 ?store=代碼，沒帶就是預設店鋪）
  const [stores, setStores] = useState<StoreInfo[]>([]);
  const [storeSlug, setStoreSlug] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("store") || "";
  });
  const [storeMenuOpen, setStoreMenuOpen] = useState(false);
  const currentStore: StoreInfo | null = stores.find((st) => st.slug === storeSlug) || stores[0] || null;
  const multiStore = stores.length > 1; // 只有一間店時，店鋪選單、店名標籤都不顯示（畫面跟以前一樣）
  const storeSlugRef = useRef(storeSlug);
  useEffect(() => { storeSlugRef.current = storeSlug; }, [storeSlug]);
  const storesRef = useRef<StoreInfo[]>([]);
  useEffect(() => { storesRef.current = stores; }, [stores]);
  /** API 用的店鋪參數（還沒載入店鋪清單時就用網址上的代碼，伺服器對不到會回預設店鋪） */
  function storeParam(slug?: string) {
    return `store=${encodeURIComponent(slug ?? storeSlugRef.current ?? "")}`;
  }
  // 目前「檔期狀態」是套用哪間店的（瀏覽時是正在逛的店，結帳時是要結帳的那間店）
  const [campaignStoreSlug, setCampaignStoreSlug] = useState<string | null>(null);

  async function refreshCampaignStatus(slug?: string): Promise<any | null> {
    try {
      // 不加 no-store 的話瀏覽器會拿舊的回應，檔期狀態一直是舊的
      const targetSlug = slug ?? storeSlugRef.current ?? "";
      const r = await fetch(`/api/campaigns/current?${storeParam(targetSlug)}`, { cache: "no-store" });
      const d = await r.json();
      setCampaignStoreSlug(targetSlug);
      setCampaignOpen(!!d.isOpen);
      const cap = d.campaign?.cod_campaign_cap ?? null;
      const used = Number(d.campaign?.cod_campaign_used) || 0;
      setCampaignCodCap(cap);
      setCampaignCodUsed(used);
      setCampaignCodAvailable(cap == null || used < cap);
      const giftCap = d.campaign?.gift_cod_campaign_cap ?? null;
      const giftUsed = Number(d.campaign?.gift_cod_campaign_used) || 0;
      setGiftCodCap(giftCap);
      setGiftCodUsed(giftUsed);
      setGiftCodAvailable(giftCap == null || giftUsed < giftCap);
      setCurrentCampaign(d.campaign || null);
      return d.campaign || null;
    } catch {
      return null;
    }
  }
  useEffect(() => {
    refreshCampaignStatus();
  }, []);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [accountCurrentPw, setAccountCurrentPw] = useState("");
  const [accountPasswordSectionPw, setAccountPasswordSectionPw] = useState("");
  const [accountNewPw, setAccountNewPw] = useState("");
  const [accountConfirmPw, setAccountConfirmPw] = useState("");
  const [accountMsg, setAccountMsg] = useState("");
  const [accountSaving, setAccountSaving] = useState(false);
  const [accountNewEmail, setAccountNewEmail] = useState("");
  const [accountNewProfileUrl, setAccountNewProfileUrl] = useState("");
  const [accountProfileMsg, setAccountProfileMsg] = useState("");
  const [accountProfileSaving, setAccountProfileSaving] = useState(false);
  const [submittingOrder, setSubmittingOrder] = useState(false);
  const [favoritedPlanIds, setFavoritedPlanIds] = useState<Set<string>>(new Set());
  const [favoritePlans, setFavoritePlans] = useState<Plan[]>([]);
  const [favoritesLoading, setFavoritesLoading] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);

  // identity form state
  const [authTab, setAuthTab] = useState<"login" | "register" | "legacy">("login");
  const [loginUsername, setLoginUsername] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [regUsername, setRegUsername] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirmPassword, setRegConfirmPassword] = useState("");
  const [regProfileUrl, setRegProfileUrl] = useState("");
  const [regEmail, setRegEmail] = useState("");
  const [regDisplayName, setRegDisplayName] = useState("");
  const [authMsg, setAuthMsg] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [registerDone, setRegisterDone] = useState(false);
  const [registerVerifyEmailSent, setRegisterVerifyEmailSent] = useState(true);
  const [verifyBannerMsg, setVerifyBannerMsg] = useState("");
  const restoringFromHistoryRef = useRef(false);

  // 舊會員整合 state
  const [legacyStep, setLegacyStep] = useState<"input" | "confirm" | "form" | "notfound" | "requestSent" | "alreadyRegistered">("input");
  const [legacyNickname, setLegacyNickname] = useState("");
  const [legacyCandidates, setLegacyCandidates] = useState<{ id: string; profileUrl: string; nicknames: string[] }[]>([]);
  const [legacySelectedId, setLegacySelectedId] = useState<string | null>(null);
  const [legacyUsername, setLegacyUsername] = useState("");
  const [legacyPassword, setLegacyPassword] = useState("");
  const [legacyConfirmPassword, setLegacyConfirmPassword] = useState("");
  const [legacyEmail, setLegacyEmail] = useState("");
  const [legacyContactNote, setLegacyContactNote] = useState("");
  const [legacyMsg, setLegacyMsg] = useState("");
  const [legacySubmitting, setLegacySubmitting] = useState(false);
  const [legacyClaimedOrders, setLegacyClaimedOrders] = useState(0);

  // 帳號設定：已登入會員連結舊訂單
  const [linkStep, setLinkStep] = useState<"input" | "confirm" | "notfound" | "requestSent">("input");
  const [linkNickname, setLinkNickname] = useState("");
  const [linkCandidates, setLinkCandidates] = useState<{ id: string; profileUrl: string; nicknames: string[] }[]>([]);
  const [linkSelectedId, setLinkSelectedId] = useState<string | null>(null);
  const [linkContactNote, setLinkContactNote] = useState("");
  const [linkMsg, setLinkMsg] = useState("");
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [linkClaimedOrders, setLinkClaimedOrders] = useState(0);

  function syncUrl(params: Record<string, string>) {
    if (restoringFromHistoryRef.current) return;
    // 不是預設店鋪時，網址帶上 ?store=代碼，分享出去的連結才會打開同一間店
    const slug = storeSlugRef.current;
    const def = storesRef.current[0]?.slug;
    if (slug && slug !== def && !("store" in params)) params = { store: slug, ...params };
    const qs = new URLSearchParams(params).toString();
    const newUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.pushState(params, "", newUrl);
  }

  function restoreFromUrlParams(params: URLSearchParams) {
    // 上一頁／下一頁跨店鋪時，跟著切回那間店
    const urlStore = params.get("store") || "";
    if (urlStore !== (storeSlugRef.current || "")) applyStore(urlStore, false);
    const v = params.get("view");
    if (v === "plan") {
      const id = params.get("id");
      if (id) openPlan({ id } as Plan);
    } else if (v === "cart") {
      setView("cart");
      refreshCartPlanStatuses();
    } else if (v === "history" && identityRef.current) {
      openHistoryNow();
    } else if (v === "favorites" && identityRef.current) {
      openFavoritesNow();
    } else if (v === "account" && identityRef.current) {
      setView("account");
    } else {
      const category = params.get("category");
      setSelectedCategoryId(category || null);
      loadPlans(category || null, "");
      if (category) {
        setExpandedIds((prev) => new Set(prev).add(category));
      }
    }
  }

  // categories / navigation
  const [categories, setCategories] = useState<Category[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [categoryQuickOpen, setCategoryQuickOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // plans / order state
  const [plans, setPlans] = useState<Plan[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [productsLoading, setProductsLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedOrders, setExpandedOrders] = useState<Set<string>>(new Set());
  const [activePlan, setActivePlan] = useState<Plan | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({}); // key: name||style（目前正在瀏覽的系列、還沒加入購物車前的暫存）

  const [globalCart, setGlobalCart] = useState<GlobalCartEntry[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const raw = window.localStorage.getItem("mibu_cart");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("mibu_cart", JSON.stringify(globalCart));
    } catch {}
  }, [globalCart]);

  // 購物車裡每間店目前有沒有開放中的檔期（購物車依店鋪分組，非開放的店不能結帳）
  const [cartStoreStatus, setCartStoreStatus] = useState<Record<string, { isOpen: boolean; campaignName: string | null }>>({});
  const [cartPlanStatus, setCartPlanStatus] = useState<Record<string, { name: string; found: boolean; storeId?: string | null; products: { id: string; name: string; style: string; price: number; hasDiscountFlag: boolean; codAllowed: boolean; linkedGiftStyleId: string | null; altSiteBankPrice: number | null; altSiteCodPrice: number | null; isSoldOut: boolean }[] }>>({});
  const [cartPaymentByPlan, setCartPaymentByPlan] = useState<Record<string, string>>({});
  const [checkoutingPlanId, setCheckoutingPlanId] = useState<string | null>(null);
  const [selectedCartKeys, setSelectedCartKeys] = useState<Set<string>>(new Set());
  const [checkoutPaymentByPlan, setCheckoutPaymentByPlan] = useState<Record<string, string>>({});
  // 一次結帳＝一張訂單：付款方式、要不要滿贈、滿贈試算與已選，全部整筆共用（滿贈跨系列合併計算）
  const [checkoutPayment, setCheckoutPayment] = useState("匯款");
  const [checkoutWantsGift, setCheckoutWantsGift] = useState(true);
  const [checkoutGiftPicks, setCheckoutGiftPicks] = useState<Record<string, number>>({});
  const [checkoutGiftQuota, setCheckoutGiftQuota] = useState<{ quota: number; styleLimits: { giftStyleId: string; styleName: string; imageUrl: string | null; max: number; unlocked?: boolean }[]; overCapProductIds?: string[] } | null>(null);
  const [checkoutGiftLoading, setCheckoutGiftLoading] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  // 2.7節：每個系列分組各自決定要不要滿贈、選了哪些款式（範圍是這個系列分組送出的這張訂單）
  const [wantsGiftByPlan, setWantsGiftByPlan] = useState<Record<string, boolean>>({});
  const [giftQuotaByPlan, setGiftQuotaByPlan] = useState<Record<string, { quota: number; styleLimits: { giftStyleId: string; styleName: string; imageUrl: string | null; max: number; unlocked?: boolean }[]; overCapProductIds?: string[] }>>({});
  const [giftQuotaLoadingByPlan, setGiftQuotaLoadingByPlan] = useState<Record<string, boolean>>({});
  const [checkoutErrorByPlan, setCheckoutErrorByPlan] = useState<Record<string, string>>({});
  const [giftPicksByPlan, setGiftPicksByPlan] = useState<Record<string, Record<string, number>>>({});
  const [submittingCheckout, setSubmittingCheckout] = useState(false);
  const [selectedProductName, setSelectedProductName] = useState<string | null>(null);
  const [selectedStyleByProduct, setSelectedStyleByProduct] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<any[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [historyStatusFilter, setHistoryStatusFilter] = useState<string>("all"); // all | purchased | shipping | arrived | distributing
  // 歷史訂單：店鋪、檔期篩選（原本的「全部訂單／一般訂單／取消審核中」拿掉了，取消審核中的訂單卡片上本來就有標示）
  const [historyStoreFilter, setHistoryStoreFilter] = useState<string>("all");
  const [historyCampaignFilter, setHistoryCampaignFilter] = useState<string>("all");
  const [announcements, setAnnouncements] = useState<{ id: string; content: string; createdAt: string }[]>([]);
  const [announcementPanelOpen, setAnnouncementPanelOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [announcementModal, setAnnouncementModal] = useState<{ content: string; createdAt: string } | null>(null);
  const [truncatedMap, setTruncatedMap] = useState<Record<string, boolean>>({});
  const [checkoutNotice, setCheckoutNotice] = useState("");
  const announcementWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch(`/api/categories?${storeParam()}`, { cache: "no-store" }).then((r) => r.json()).then((d) => setCategories(d.categories || []));
    fetch("/api/stores", { cache: "no-store" }).then((r) => r.json()).then((d) => setStores(d.stores || [])).catch(() => {});
    fetch("/api/announcements", { cache: "no-store" }).then((r) => r.json()).then((d) => setAnnouncements(d.announcements || [])).catch(() => {});
    fetch("/api/site-settings", { cache: "no-store" }).then((r) => r.json()).then((d) => setCheckoutNotice(d.checkoutNotice || "")).catch(() => {});

    const params = new URLSearchParams(window.location.search);

    const verify = params.get("verify");
    if (verify === "success") setVerifyBannerMsg("信箱驗證成功！");
    else if (verify === "invalid") setVerifyBannerMsg("驗證連結無效或已過期。");
    const openLogin = params.get("openLogin");
    if (openLogin) {
      setAuthTab("login");
      setView("identity");
    }
    if (verify || openLogin) window.history.replaceState({}, "", window.location.pathname);

    // 先確認有沒有保持登入的 session（重新整理網頁不會登出），確認完才還原網址對應的畫面
    fetch("/api/auth/session", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (d.loggedIn) {
          const id: Identity = {
            username: d.username,
            displayName: d.displayName || null,
            profileUrl: d.profileUrl,
            email: d.email,
            emailVerified: d.emailVerified,
            pendingProfileUrl: d.pendingProfileUrl,
          };
          identityRef.current = id;
          setIdentity(id);
        }
        if (!openLogin) {
          restoringFromHistoryRef.current = true;
          restoreFromUrlParams(params);
          restoringFromHistoryRef.current = false;
        }
      });

    // 支援瀏覽器上一頁／下一頁
    function onPopState() {
      restoringFromHistoryRef.current = true;
      restoreFromUrlParams(new URLSearchParams(window.location.search));
      restoringFromHistoryRef.current = false;
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (announcementWrapRef.current && !announcementWrapRef.current.contains(e.target as Node)) {
        setAnnouncementPanelOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(""), 2200);
  }

  async function loadPlans(categoryId?: string | null, q?: string) {
    setView("plans");
    setPlansLoading(true);
    const params = new URLSearchParams();
    if (categoryId) params.set("categoryId", categoryId);
    if (q) params.set("q", q);
    params.set("store", storeSlugRef.current || "");
    const r = await fetch(`/api/series?${params.toString()}`, { cache: "no-store" });
    const d = await r.json();
    setPlans(d.plans || []);
    setPlansLoading(false);
  }

  /**
   * 切換正在瀏覽的店鋪：分類、系列、檔期狀態都換成那間店的。
   * navigateHome：從店鋪選單切換時回到那間店的首頁並更新網址；上一頁／分享連結還原時不用。
   */
  function applyStore(slug: string, navigateHome: boolean) {
    storeSlugRef.current = slug;
    setStoreSlug(slug);
    setStoreMenuOpen(false);
    fetch(`/api/categories?${storeParam(slug)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setCategories(d.categories || []))
      .catch(() => {});
    if (navigateHome) {
      setSelectedCategoryId(null);
      setSearchQuery("");
      setActivePlan(null);
      syncUrl({});
      loadPlans(null, "");
      scrollToTop();
    }
  }

  // 手機版「≡」分類選單打開時，頁面一捲動就自動關掉（在選單裡面上下滑看分類不算，那不會捲動頁面）
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const startY = window.scrollY;
    const onScroll = () => {
      if (Math.abs(window.scrollY - startY) > 10) {
        setMobileDrawerOpen(false);
        setSidebarOpen(false);
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [mobileDrawerOpen]);

  // 瀏覽時檔期狀態要是「正在逛的那間店」的（結帳頁例外，用結帳那間店的）
  useEffect(() => {
    if (view === "checkout") return;
    if (campaignStoreSlug !== null && campaignStoreSlug !== storeSlug) refreshCampaignStatus(storeSlug);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, storeSlug, campaignStoreSlug]);

  // 打開別間店的系列（例如分享連結、我的收藏）：左邊的分類跟著換成那間店的
  useEffect(() => {
    if (!activePlan?.storeId || stores.length < 2) return;
    const planStore = stores.find((st) => st.id === activePlan.storeId);
    if (planStore && planStore.id !== currentStore?.id) applyStore(planStore.slug, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePlan?.storeId, stores]);

  function scrollToTop() {
    try {
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      window.scrollTo(0, 0);
    }
  }

  function selectCategory(id: string | null) {
    setSelectedCategoryId(id);
    // 點其他分類時清空搜尋，顯示這個分類的全部系列（不沿用上一次的關鍵字）
    setSearchQuery("");
    loadPlans(id, "");
    setMobileDrawerOpen(false);
    // 分類目錄跟系列列表一起捲動：點了下方的分類後要捲回最上面，才看得到系列
    scrollToTop();
    syncUrl(id ? { view: "plans", category: id } : {});
    // 選到有子分類的分類時，自動展開，不用另外去點小箭頭
    if (id && categories.some((c) => c.parentId === id)) {
      setExpandedIds((prev) => new Set(prev).add(id));
    }
  }

  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function runSearch() {
    loadPlans(selectedCategoryId, searchQuery);
    setSearchOpen(false);
  }

  function getCategoryChain(id: string | null): Category[] {
    if (!id) return [];
    const chain: Category[] = [];
    let cur = categories.find((c) => c.id === id) || null;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentId ? categories.find((c) => c.id === cur!.parentId) || null : null;
    }
    return chain;
  }

  // 逛系列、看商品完全不需要登入；只有「送出訂單」「查歷史訂單」才會要求先選身分
  async function openPlan(p: Plan) {
    syncUrl({ view: "plan", id: p.id });
    setView("order");
    setActivePlan(null);
    setProducts([]);
    setProductsLoading(true);
    const r = await fetch(`/api/series/${p.id}`, { cache: "no-store" });
    if (!r.ok) {
      showToast("這個系列目前無法瀏覽（可能已被隱藏或刪除）");
      setProductsLoading(false);
      goHome();
      return;
    }
    const d = await r.json();
    setActivePlan(d.plan);
    setProducts(d.products || []);
    setCart({});
    setSelectedProductName(null);
    setSelectedStyleByProduct({});
    setProductsLoading(false);
  }

  function clearAuthForms() {
    setLoginUsername("");
    setLoginPassword("");
    setRegUsername("");
    setRegPassword("");
    setRegConfirmPassword("");
    setRegProfileUrl("");
    setRegEmail("");
    setRegDisplayName("");
  }

  function requireIdentity(action: PendingAction) {
    setPendingAction(action);
    setAuthMsg("");
    setRegisterDone(false);
    clearAuthForms();
    setView("identity");
  }

  async function onLogin() {
    setAuthMsg("");
    if (!loginUsername.trim() || !loginPassword) return setAuthMsg("請輸入帳號密碼");
    setAuthSubmitting(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: loginUsername.trim(), password: loginPassword }),
      });
      const d = await r.json();
      if (!r.ok) return setAuthMsg(d.error || "登入失敗");
      const id = { username: d.username, displayName: d.displayName || null, profileUrl: d.profileUrl, email: d.email, emailVerified: d.emailVerified, pendingProfileUrl: d.pendingProfileUrl };
      setIdentity(id);
      setLoginPassword("");
      afterAuthSuccess(id);
    } catch {
      setAuthMsg("網路連線失敗，請再試一次");
    } finally {
      setAuthSubmitting(false);
    }
  }

  async function onRegister() {
    setAuthMsg("");
    if (regUsername.trim().length < 1) return setAuthMsg("請輸入帳號");
    const regDisplayNameErr = displayNameFormatError(normalizeDisplayName(regDisplayName));
    if (regDisplayNameErr) return setAuthMsg(regDisplayNameErr);
    if (regPassword.length < 6) return setAuthMsg("密碼至少要 6 個字");
    if (regPassword !== regConfirmPassword) return setAuthMsg("兩次輸入的密碼不一樣");
    if (!regProfileUrl.trim()) return setAuthMsg("請填寫個人頁網址");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(regEmail)) return setAuthMsg("請輸入有效的 Email");

    setAuthSubmitting(true);
    try {
      const r = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: regUsername.trim(),
          displayName: normalizeDisplayName(regDisplayName),
          password: regPassword,
          confirmPassword: regConfirmPassword,
          profileUrl: regProfileUrl.trim(),
          email: regEmail.trim(),
          // 從 /gift 註冊的話，驗證完要回到 /gift
          isAltSite,
        }),
      });
      const d = await r.json();
      if (!r.ok) return setAuthMsg(d.error || "註冊失敗");
      const id = { username: d.username, displayName: d.displayName || null, profileUrl: d.profileUrl, email: d.email, emailVerified: d.emailVerified, pendingProfileUrl: d.pendingProfileUrl };
      setIdentity(id);
      clearAuthForms();
      setRegisterVerifyEmailSent(d.verifyEmailSent !== false);
      setRegisterDone(true);
    } catch {
      setAuthMsg("網路連線失敗，請再試一次");
    } finally {
      setAuthSubmitting(false);
    }
  }

  // 登入成功後，回到原本想做的事（送出訂單 / 查歷史），沒有的話就回系列列表
  function continueAfterRegister() {
    setRegisterDone(false);
    if (identity) afterAuthSuccess(identity);
  }

  function measureTruncation(id: string) {
    return (el: HTMLSpanElement | null) => {
      if (!el) return;
      const isTrunc = el.scrollWidth > el.clientWidth + 1;
      setTruncatedMap((prev) => (prev[id] === isTrunc ? prev : { ...prev, [id]: isTrunc }));
    };
  }

  function resetLegacyFlow() {
    setLegacyStep("input");
    setLegacyNickname("");
    setLegacyCandidates([]);
    setLegacySelectedId(null);
    setLegacyUsername("");
    setLegacyPassword("");
    setLegacyConfirmPassword("");
    setLegacyEmail("");
    setLegacyContactNote("");
    setLegacyMsg("");
  }

  async function onLegacyLookup() {
    setLegacyMsg("");
    if (!legacyNickname.trim()) return setLegacyMsg("請輸入暱稱");
    setLegacySubmitting(true);
    try {
      const r = await fetch(`/api/auth/legacy-lookup?nickname=${encodeURIComponent(legacyNickname.trim())}`, { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) return setLegacyMsg(d.error || "查詢失敗");
      if (d.alreadyRegistered) { setLegacyStep("alreadyRegistered"); return; }
      if (!d.found) { setLegacyStep("notfound"); return; }
      setLegacyCandidates(d.candidates);
      setLegacySelectedId(d.candidates.length === 1 ? d.candidates[0].id : null);
      setLegacyStep("confirm");
    } catch {
      setLegacyMsg("網路連線失敗，請再試一次");
    } finally {
      setLegacySubmitting(false);
    }
  }

  function onLegacyConfirmYes() {
    if (!legacySelectedId) return setLegacyMsg("請先選擇是你的哪一筆資料");
    setLegacyMsg("");
    setLegacyUsername(legacyNickname.trim());
    setLegacyStep("form");
  }

  async function onLegacyClaim() {
    setLegacyMsg("");
    if (!legacySelectedId) return setLegacyMsg("請先選擇你的身份");
    if (legacyUsername.trim().length < 1) return setLegacyMsg("請輸入帳號");
    if (legacyPassword.length < 6) return setLegacyMsg("密碼至少要 6 個字");
    if (legacyPassword !== legacyConfirmPassword) return setLegacyMsg("兩次輸入的密碼不一樣");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(legacyEmail)) return setLegacyMsg("請輸入有效的 Email");
    setLegacySubmitting(true);
    try {
      const r = await fetch("/api/auth/legacy-claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identityId: legacySelectedId,
          username: legacyUsername.trim(),
          password: legacyPassword,
          confirmPassword: legacyConfirmPassword,
          email: legacyEmail.trim(),
        }),
      });
      const d = await r.json();
      if (!r.ok) return setLegacyMsg(d.error || "建立失敗");
      const id = { username: d.username, profileUrl: d.profileUrl, email: d.email, emailVerified: d.emailVerified, pendingProfileUrl: null };
      setIdentity(id);
      setLegacyClaimedOrders(d.claimedOrders || 0);
      setRegisterVerifyEmailSent(d.verifyEmailSent !== false);
      if (d.syncWarning) setVerifyBannerMsg(d.syncWarning);
      setRegisterDone(true);
      resetLegacyFlow();
    } catch {
      setLegacyMsg("網路連線失敗，請再試一次");
    } finally {
      setLegacySubmitting(false);
    }
  }

  async function onLegacyClaimRequest() {
    setLegacyMsg("");
    setLegacySubmitting(true);
    try {
      const r = await fetch("/api/auth/legacy-claim-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nickname: legacyNickname.trim(), contactNote: legacyContactNote.trim() }),
      });
      const d = await r.json();
      if (!r.ok) return setLegacyMsg(d.error || "送出失敗");
      setLegacyStep("requestSent");
    } catch {
      setLegacyMsg("網路連線失敗，請再試一次");
    } finally {
      setLegacySubmitting(false);
    }
  }

  function resetLinkFlow() {
    setLinkStep("input");
    setLinkNickname("");
    setLinkCandidates([]);
    setLinkSelectedId(null);
    setLinkContactNote("");
    setLinkMsg("");
  }

  async function onLinkLookup() {
    setLinkMsg("");
    if (!linkNickname.trim()) return setLinkMsg("請輸入暱稱");
    setLinkSubmitting(true);
    try {
      const r = await fetch(`/api/auth/legacy-lookup?nickname=${encodeURIComponent(linkNickname.trim())}`, { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) return setLinkMsg(d.error || "查詢失敗");
      if (d.alreadyRegistered) { setLinkMsg("這個暱稱已經對應到另一個帳號了，如果那是你本人的另一組帳號，這邊沒辦法自動合併，麻煩聯絡管理者協助處理。"); return; }
      if (!d.found) { setLinkStep("notfound"); return; }
      setLinkCandidates(d.candidates);
      setLinkSelectedId(d.candidates.length === 1 ? d.candidates[0].id : null);
      setLinkStep("confirm");
    } catch {
      setLinkMsg("網路連線失敗，請再試一次");
    } finally {
      setLinkSubmitting(false);
    }
  }

  async function onLinkConfirm() {
    setLinkMsg("");
    if (!linkSelectedId) return setLinkMsg("請先選擇是你的哪一筆資料");
    setLinkSubmitting(true);
    try {
      const r = await fetch("/api/auth/legacy-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identityId: linkSelectedId }),
      });
      const d = await r.json();
      if (!r.ok) return setLinkMsg(d.error || "連結失敗");
      setLinkClaimedOrders(d.claimedOrders || 0);
      setLinkMsg(d.syncWarning || `連結成功！已經把 ${d.claimedOrders || 0} 筆舊訂單轉移到這個帳號，去「歷史訂單」就能看到了。`);
      setLinkStep("input");
      setLinkNickname("");
      setLinkCandidates([]);
      setLinkSelectedId(null);
    } catch {
      setLinkMsg("網路連線失敗，請再試一次");
    } finally {
      setLinkSubmitting(false);
    }
  }

  async function onLinkClaimRequest() {
    setLinkMsg("");
    setLinkSubmitting(true);
    try {
      const r = await fetch("/api/auth/legacy-claim-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nickname: linkNickname.trim(), contactNote: linkContactNote.trim() || `（已有帳號：${identity?.username}）` }),
      });
      const d = await r.json();
      if (!r.ok) return setLinkMsg(d.error || "送出失敗");
      setLinkStep("requestSent");
    } catch {
      setLinkMsg("網路連線失敗，請再試一次");
    } finally {
      setLinkSubmitting(false);
    }
  }

  function afterAuthSuccess(id: Identity) {
    const action = pendingAction;
    setPendingAction(null);
    loadFavorites(id);
    if (action === "order") {
      setView("order");
      showToast("身分驗證成功，請按「新增訂單」送出");
    } else if (action === "checkout") {
      // 登入前是在結帳頁按送出訂單，登入完成後要回到結帳頁，而不是被丟到空白的商品詳情頁，
      // 還要重新整理購物車狀態跟滿贈試算，不然畫面會停留在登入前那次抓到的舊資料
      refreshCartPlanStatuses();
      goToCheckout();
    } else if (action === "history") {
      openHistoryNow(id);
    } else if (action === "favorites") {
      openFavoritesNow(id);
    } else {
      loadPlans(selectedCategoryId, searchQuery);
    }
  }

  async function loadFavorites(useIdentity?: Identity) {
    const id = useIdentity || identityRef.current;
    if (!id) return;
    const r = await fetch(`/api/favorites?username=${encodeURIComponent(id.username)}`, { cache: "no-store" });
    const d = await r.json();
    setFavoritedPlanIds(new Set<string>(d.seriesIds || []));
    setFavoritePlans(
      (d.favorites || []).map((f: any) => ({
        id: f.id, name: f.name, imageUrl: f.imageUrl,
        categoryId: null, categoryName: f.categoryName, categoryParentId: null,
      }))
    );
  }

  async function toggleFavorite(planId: string) {
    if (!identity) {
      requireIdentity("favorites");
      showToast("請先登入才能收藏");
      return;
    }
    const isFav = favoritedPlanIds.has(planId);
    // 先更新畫面，讓使用者立刻看到反應，失敗再復原
    setFavoritedPlanIds((prev) => {
      const next = new Set(prev);
      if (isFav) next.delete(planId);
      else next.add(planId);
      return next;
    });
    try {
      const r = await fetch("/api/favorites", {
        method: isFav ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: identity.username, seriesId: planId }),
      });
      if (!r.ok) throw new Error();
      loadFavorites();
    } catch {
      // 失敗就復原剛剛的畫面更新
      setFavoritedPlanIds((prev) => {
        const next = new Set(prev);
        if (isFav) next.add(planId);
        else next.delete(planId);
        return next;
      });
      showToast("收藏失敗，請再試一次");
    }
  }

  async function openFavorites() {
    if (!identity) {
      requireIdentity("favorites");
      return;
    }
    openFavoritesNow();
  }

  async function openFavoritesNow(useIdentity?: Identity) {
    const id = useIdentity || identityRef.current;
    if (!id) return;
    syncUrl({ view: "favorites" });
    setView("favorites");
    setCategoryQuickOpen(false);
    setFavoritesLoading(true);
    await loadFavorites(id);
    setFavoritesLoading(false);
  }

  function changeQty(name: string, style: string, delta: number) {
    const key = `${name}||${style}`;
    setCart((prev) => {
      const next = { ...prev };
      const cur = next[key] || 0;
      const val = Math.max(0, cur + delta);
      if (val === 0) delete next[key];
      else next[key] = val;
      return next;
    });
  }

  function setQtyExact(name: string, style: string, raw: string) {
    const key = `${name}||${style}`;
    const val = Math.max(0, Math.floor(Number(raw)) || 0);
    setCart((prev) => {
      const next = { ...prev };
      if (val === 0) delete next[key];
      else next[key] = val;
      return next;
    });
  }

  const cartTotal = Object.entries(cart).reduce((sum, [key, qty]) => {
    const [name, style] = key.split("||");
    const p = products.find((pp) => pp.name === name && pp.style === style);
    return sum + (p ? p.price * qty : 0);
  }, 0);
  const cartCount = Object.values(cart).reduce((s, n) => s + n, 0);
  const globalCartCount = globalCart.reduce((s, e) => s + e.qty, 0);

  function addToCart() {
    if (submittingOrder) return;
    if (!activePlan) return;
    const items: CartItem[] = Object.entries(cart).map(([key, qty]) => {
      const [name, style] = key.split("||");
      return { name, style, qty };
    });
    if (items.length === 0) return showToast("請至少選擇一項商品");
    const soldOutItem = items.find((it) => products.find((pp) => pp.name === it.name && pp.style === it.style)?.isSoldOut);
    if (soldOutItem) return showToast(`${soldOutItem.name}${soldOutItem.style ? `（${soldOutItem.style}）` : ""} 已缺貨，請先把數量改成 0`);

    setGlobalCart((prev) => {
      const next = [...prev];
      for (const it of items) {
        const p = products.find((pp) => pp.name === it.name && pp.style === it.style);
        const idx = next.findIndex((e) => e.planId === activePlan.id && e.productName === it.name && e.style === it.style);
        if (idx >= 0) {
          next[idx] = {
            ...next[idx],
            qty: next[idx].qty + it.qty,
            storeId: activePlan.storeId ?? next[idx].storeId ?? null,
            addedAt: Date.now(),
            price: p?.price ?? next[idx].price,
            imageUrl: p?.imageUrl ?? next[idx].imageUrl,
            altSiteBankPrice: p?.altSiteBankPrice ?? next[idx].altSiteBankPrice ?? null,
            altSiteCodPrice: p?.altSiteCodPrice ?? next[idx].altSiteCodPrice ?? null,
          };
        } else {
          next.push({
            planId: activePlan.id,
            planName: activePlan.name,
            productName: it.name,
            style: it.style,
            qty: it.qty,
            storeId: activePlan.storeId ?? null,
            addedAt: Date.now(),
            price: p?.price ?? 0,
            imageUrl: p?.imageUrl,
            altSiteBankPrice: p?.altSiteBankPrice ?? null,
            altSiteCodPrice: p?.altSiteCodPrice ?? null,
          });
        }
      }
      return next;
    });
    setCart({});
    showToast("已加入購物車");
  }

  async function refreshCartPlanStatuses() {
    const planIds = Array.from(new Set(globalCart.map((e) => e.planId)));
    const uname = identityRef.current?.username || "";
    const results = await Promise.all(
      planIds.map(async (id) => {
        try {
          const qs = uname ? `?username=${encodeURIComponent(uname)}` : "";
          const r = await fetch(`/api/series/${id}${qs}`, { cache: "no-store" });
          if (!r.ok) return [id, null, null] as const;
          const d = await r.json();
          return [id, d.plan, d.products] as const;
        } catch {
          return [id, null, null] as const;
        }
      })
    );
    setCartPlanStatus((prev) => {
      const next = { ...prev };
      for (const [id, plan, products] of results) {
        if (plan) {
          next[id] = {
            name: plan.name, found: true, storeId: plan.storeId || null,
            products: (products || []).map((p: any) => ({ id: p.id, name: p.name, style: p.style || "", price: Number(p.price), hasDiscountFlag: !!p.hasDiscountFlag, codAllowed: p.codAllowed !== false, linkedGiftStyleId: p.linkedGiftStyleId || null, altSiteBankPrice: p.altSiteBankPrice ?? null, altSiteCodPrice: p.altSiteCodPrice ?? null, isSoldOut: !!p.isSoldOut })),
          };
        } else {
          next[id] = { name: "", found: false, products: [] };
        }
      }
      return next;
    });

    // 用剛查到的最新價格，同步更新購物車裡已經存在的項目，不要讓顧客看到加入當下的舊快照
    setGlobalCart((prev) =>
      prev.map((e) => {
        const [, plan, products] = results.find(([id]) => id === e.planId) || [null, null, null];
        if (!plan) return e;
        const live = (products || []).find((p: any) => p.name === e.productName && p.style === e.style);
        if (!live) return e;
        // 舊的購物車資料沒有記店鋪，用系列查到的店鋪補上
        return { ...e, price: Number(live.price), imageUrl: live.imageUrl || e.imageUrl, storeId: e.storeId || plan.storeId || null };
      })
    );

    // 購物車裡每間店目前的檔期狀態（非開放的店，商品先留在購物車、不能結帳）
    const cartStoreIds = Array.from(
      new Set([
        ...globalCart.map((e) => e.storeId).filter(Boolean),
        ...results.map(([, plan]) => (plan as any)?.storeId).filter(Boolean),
      ])
    ) as string[];
    const storeStatuses = await Promise.all(
      cartStoreIds.map(async (sid) => {
        const st = storesRef.current.find((x) => x.id === sid);
        try {
          const r = await fetch(`/api/campaigns/current?${storeParam(st?.slug || "")}`, { cache: "no-store" });
          const d = await r.json();
          return [d.storeId || sid, { isOpen: !!d.isOpen, campaignName: d.campaign?.name || null }] as const;
        } catch {
          return [sid, { isOpen: true, campaignName: null }] as const;
        }
      })
    );
    setCartStoreStatus((prev) => {
      const next = { ...prev };
      storeStatuses.forEach(([sid, st]) => (next[sid] = st));
      return next;
    });
  }

  // 店鋪清單晚一點才載入完成：在購物車頁的話，載入後重新查一次各店的檔期狀態
  useEffect(() => {
    if (stores.length > 1 && (view === "cart" || view === "checkout")) refreshCartPlanStatuses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stores]);

  /** 購物車項目屬於哪間店（舊資料沒記店鋪就看系列，再不知道就當作預設店鋪） */
  function cartEntryStoreId(e: GlobalCartEntry): string | null {
    return e.storeId || cartPlanStatus[e.planId]?.storeId || stores[0]?.id || null;
  }

  function removeCartItem(planId: string, productName: string, style: string) {
    setGlobalCart((prev) => prev.filter((e) => !(e.planId === planId && e.productName === productName && e.style === style)));
  }

  function removeCartGroup(planId: string) {
    setGlobalCart((prev) => prev.filter((e) => e.planId !== planId));
  }

  function changeCartQty(planId: string, productName: string, style: string, delta: number) {
    setGlobalCart((prev) =>
      prev
        .map((e) => (e.planId === planId && e.productName === productName && e.style === style ? { ...e, qty: Math.max(1, e.qty + delta) } : e))
    );
  }

  function setCartQtyExact(planId: string, productName: string, style: string, raw: string) {
    const val = Math.max(1, Math.floor(Number(raw)) || 1);
    setGlobalCart((prev) =>
      prev.map((e) => (e.planId === planId && e.productName === productName && e.style === style ? { ...e, qty: val } : e))
    );
  }

  function cartItemKey(planId: string, productName: string, style: string) {
    return `${planId}||${productName}||${style}`;
  }

  function isGroupActive(planId: string) {
    const live = cartPlanStatus[planId];
    return live ? live.found : true; // 還沒問過的話先當作可選，畫面上也不會顯示成失效
  }

  /** 這個款式現在缺貨（後台勾了缺貨）：購物車裡不能勾選結帳 */
  function isCartEntrySoldOut(e: GlobalCartEntry) {
    return !!cartPlanStatus[e.planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.isSoldOut;
  }

  /** 這間店目前有開放中的檔期（還沒查到狀態前先當作開放，不擋顧客） */
  function isCartStoreOpen(storeId: string | null) {
    if (!storeId) return true;
    return cartStoreStatus[storeId]?.isOpen ?? true;
  }

  /** 可以勾選結帳：系列還在、款式沒缺貨、這間店開放中 */
  function isCartEntryBuyable(e: GlobalCartEntry) {
    return isGroupActive(e.planId) && !isCartEntrySoldOut(e) && isCartStoreOpen(cartEntryStoreId(e));
  }

  // 勾選之後才變缺貨的款式，自動取消勾選，底部的「已選幾項、合計」才不會算到它
  useEffect(() => {
    const soldOutKeys = globalCart.filter((e) => isCartEntrySoldOut(e)).map((e) => cartItemKey(e.planId, e.productName, e.style));
    if (soldOutKeys.length === 0) return;
    setSelectedCartKeys((prev) => {
      if (!soldOutKeys.some((k) => prev.has(k))) return prev;
      const next = new Set(prev);
      soldOutKeys.forEach((k) => next.delete(k));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartPlanStatus, globalCart]);

  /** 購物車裡店鋪的排列順序：開放中的店在前；同樣開放（或同樣不開放）時，最後加入商品的那間店在最上面 */
  function cartStoreOrder(): (string | null)[] {
    const latest = new Map<string | null, number>();
    globalCart.forEach((e) => {
      const sid = cartEntryStoreId(e);
      latest.set(sid, Math.max(latest.get(sid) ?? 0, e.addedAt ?? 0));
    });
    return Array.from(latest.keys()).sort((a, b) => {
      const openDiff = Number(!isCartStoreOpen(a)) - Number(!isCartStoreOpen(b));
      if (openDiff !== 0) return openDiff;
      return (latest.get(b) ?? 0) - (latest.get(a) ?? 0);
    });
  }

  function toggleCartItemSelect(key: string) {
    // 一次只能結帳一間店：勾了別間店的商品，原本勾的那間店就自動取消
    const next = new Set(selectedCartKeys);
    if (next.has(key)) {
      next.delete(key);
      setSelectedCartKeys(next);
      return;
    }
    const entry = globalCart.find((e) => cartItemKey(e.planId, e.productName, e.style) === key);
    const sid = entry ? cartEntryStoreId(entry) : null;
    let switched = false;
    globalCart.forEach((e) => {
      const k = cartItemKey(e.planId, e.productName, e.style);
      if (next.has(k) && cartEntryStoreId(e) !== sid) {
        next.delete(k);
        switched = true;
      }
    });
    next.add(key);
    setSelectedCartKeys(next);
    if (switched) showToast("一次只能結帳一間店，已改選這間店的商品");
  }

  /** 多店鋪：勾／取消某一間店的全部商品（一次只能結帳一間店，所以會先清掉別間店的勾選） */
  function toggleSelectStoreCart(sid: string | null) {
    const keys = globalCart.filter((e) => isCartEntryBuyable(e) && cartEntryStoreId(e) === sid).map((e) => cartItemKey(e.planId, e.productName, e.style));
    const allChecked = keys.length > 0 && keys.every((k) => selectedCartKeys.has(k));
    setSelectedCartKeys(allChecked ? new Set() : new Set(keys));
  }

  function toggleSelectAllCart() {
    // 多店鋪：全選只選一間店（目前有勾的那間店，沒有勾的話選排在最上面、開放中的那間店）
    let scope = globalCart.filter((e) => isCartEntryBuyable(e));
    if (stores.length > 1) {
      const selectedEntry = globalCart.find((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)));
      const sid = selectedEntry ? cartEntryStoreId(selectedEntry) : cartStoreOrder()[0] ?? null;
      scope = scope.filter((e) => cartEntryStoreId(e) === sid);
    }
    const selectableKeys = scope.map((e) => cartItemKey(e.planId, e.productName, e.style));
    const allSelected = selectableKeys.length > 0 && selectableKeys.every((k) => selectedCartKeys.has(k));
    setSelectedCartKeys(allSelected ? new Set() : new Set(selectableKeys));
  }

  function deleteSelectedCartItems() {
    if (selectedCartKeys.size === 0) return showToast("請先勾選要刪除的商品");
    setGlobalCart((prev) => prev.filter((e) => !selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style))));
    setSelectedCartKeys(new Set());
  }

  async function fetchGiftQuotaForPlan(planId: string, items: GlobalCartEntry[], currentPicks?: Record<string, number>) {
    if (!currentCampaign) return;
    const liveProducts = cartPlanStatus[planId]?.products || [];
    const resolvedItems = items
      .map((e) => {
        const match = liveProducts.find((p) => p.name === e.productName && p.style === e.style);
        return match ? { productId: match.id, qty: e.qty } : null;
      })
      .filter((x): x is { productId: string; qty: number } => !!x);
    if (resolvedItems.length === 0) return;
    // 2.7節：每按一次加減都要重算——把目前已選的滿贈一起送過去，後端才知道還能給多少
    const picks = currentPicks ?? (giftPicksByPlan[planId] || {});
    setGiftQuotaLoadingByPlan((prev) => ({ ...prev, [planId]: true }));
    try {
      const r = await fetch("/api/cart/quote", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ campaignId: currentCampaign.id, items: resolvedItems, picks }),
      });
      const d = await r.json();
      if (r.ok) setGiftQuotaByPlan((prev) => ({ ...prev, [planId]: { quota: d.quota, styleLimits: d.styleLimits, overCapProductIds: d.overCapProductIds || [] } }));
    } catch {
      // 試算失敗不擋結帳流程，只是滿贈數量顯示不出來
    } finally {
      setGiftQuotaLoadingByPlan((prev) => ({ ...prev, [planId]: false }));
    }
  }

  /** 一次結帳＝一張訂單：滿贈把所有系列的商品合在一起算（單價超過上限的商品各自成單，後端處理） */
  async function fetchCheckoutGiftQuota(entries: GlobalCartEntry[], currentPicks?: Record<string, number>, campaignOverride?: any) {
    const campaignForQuote = campaignOverride ?? currentCampaign;
    if (!campaignForQuote) return;
    const resolvedItems = entries
      .map((e) => {
        const match = (cartPlanStatus[e.planId]?.products || []).find((p) => p.name === e.productName && p.style === e.style);
        return match ? { productId: match.id, qty: e.qty } : null;
      })
      .filter((x): x is { productId: string; qty: number } => !!x);
    if (resolvedItems.length === 0) return;
    const picks = currentPicks ?? checkoutGiftPicks;
    setCheckoutGiftLoading(true);
    try {
      const r = await fetch("/api/cart/quote", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ campaignId: campaignForQuote.id, items: resolvedItems, picks }),
      });
      const d = await r.json();
      if (r.ok) setCheckoutGiftQuota({ quota: d.quota, styleLimits: d.styleLimits, overCapProductIds: d.overCapProductIds || [] });
    } catch {
      // 試算失敗不擋結帳流程
    } finally {
      setCheckoutGiftLoading(false);
    }
  }

  async function goToCheckout() {
    const selectedActive = globalCart.filter((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)) && isCartEntryBuyable(e));
    if (selectedActive.length === 0) return showToast("請先勾選要結帳的商品（已失效的系列、缺貨的款式、非開放時間的店鋪無法結帳）");
    // 一次結帳一間店：用那間店目前開放的檔期（匯率、滿贈、取付上限都照那個檔期）
    const checkoutStoreIds = Array.from(new Set(selectedActive.map((e) => cartEntryStoreId(e))));
    if (checkoutStoreIds.length > 1) return showToast("一次只能結帳一間店的商品，請分開結帳");
    const checkoutStore = stores.find((st) => st.id === checkoutStoreIds[0]) || null;
    syncUrl({ view: "checkout" });
    setView("checkout");
    // 重新抓檔期與取付上限狀態，避免瀏覽過程中被別人的訂單打滿，畫面卻還顯示舊的可以按
    const checkoutCampaign = await refreshCampaignStatus(checkoutStore?.slug ?? storeSlugRef.current ?? "");
    const grouped = selectedActive.reduce<Record<string, GlobalCartEntry[]>>((acc, e) => {
      acc[e.planId] = acc[e.planId] || [];
      acc[e.planId].push(e);
      return acc;
    }, {});
    setWantsGiftByPlan((prev) => {
      const next = { ...prev };
      for (const planId of Object.keys(grouped)) if (!(planId in next)) next[planId] = true;
      return next;
    });
    // 進結帳頁當下就先清掉舊的滿贈試算結果、同步鎖住畫面，避免在重新查詢完成前，
    // 顧客還看得到、還能操作上一次進結帳頁時留下的舊資料
    const planIds = Object.keys(grouped);
    setGiftQuotaByPlan((prev) => {
      const next = { ...prev };
      for (const id of planIds) delete next[id];
      return next;
    });
    setGiftQuotaLoadingByPlan((prev) => {
      const next = { ...prev };
      for (const id of planIds) next[id] = true;
      return next;
    });
    setCheckoutGiftPicks({});
    setCheckoutError("");
    if (checkoutCampaign?.id) {
      fetch(`/api/campaigns/my-cod-usage?campaignId=${checkoutCampaign.id}`)
        .then((r) => r.json())
        .then((d) => setMyCodUsed({ regularUsed: Number(d.regularUsed) || 0, giftUsed: Number(d.giftUsed) || 0 }))
        .catch(() => {});
    }
    fetchCheckoutGiftQuota(selectedActive, undefined, checkoutCampaign);
  }

  // paymentOverride：結帳頁畫面上實際生效的付款方式（取付不可用時畫面會自動退回匯款，送出要跟畫面一致）
  async function submitCheckout(paymentOverride?: string) {
    if (submittingCheckout) return;
    if (!identity) {
      requireIdentity("checkout");
      return;
    }
    if (!identity.emailVerified) {
      showToast("請先驗證信箱後才能下單");
      return;
    }
    const selectedEntries = globalCart.filter((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)) && isCartEntryBuyable(e));
    const planIds = Array.from(new Set(selectedEntries.map((e) => e.planId)));
    if (planIds.length === 0) return;

    setSubmittingCheckout(true);
    setCheckoutErrorByPlan({});
    const succeededPlanIds: string[] = [];
    const errors: string[] = [];
    // 一次結帳只送出一張訂單（滿贈跨系列合併計算，不再依系列拆單）
    const payment = paymentOverride || checkoutPayment;
    const wantsGift = checkoutWantsGift;
    const giftSelections = Object.entries(checkoutGiftPicks).filter(([, qty]) => qty > 0).map(([giftStyleId, qty]) => ({ giftStyleId, qty }));
    let submitOk = false;
    try {
      const r = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: selectedEntries.map((e) => ({ seriesId: e.planId, name: e.productName, style: e.style, qty: e.qty })),
          username: identity.username,
          payment,
          campaignId: currentCampaign?.id || null,
          isAltSite,
          wantsGift,
          giftSelections,
        }),
      });
      // 後端如果拋出未處理的錯誤，回傳的會是 HTML 錯誤頁而不是 JSON，
      // 直接 r.json() 會解析失敗掉進 catch，真正的錯誤原因就被「網路連線失敗」蓋掉了
      const raw = await r.text();
      let d: any = null;
      try {
        d = JSON.parse(raw);
      } catch {
        d = null;
      }
      if (!r.ok) {
        const msg = d?.error || `送出失敗（伺服器回應 ${r.status}）${raw ? `：${raw.slice(0, 200)}` : ""}`;
        errors.push(msg);
        setCheckoutError(msg);
      } else {
        submitOk = true;
        succeededPlanIds.push(...planIds);
      }
    } catch (e: any) {
      const msg = e?.message ? `連線失敗：${e.message}` : "網路連線失敗";
      errors.push(msg);
      setCheckoutError(msg);
    }

    if (succeededPlanIds.length > 0) {
      const succeededKeys = new Set(
        selectedEntries
          .filter((e) => succeededPlanIds.includes(e.planId))
          .map((e) => cartItemKey(e.planId, e.productName, e.style))
      );
      setGlobalCart((prev) => prev.filter((e) => !succeededKeys.has(cartItemKey(e.planId, e.productName, e.style))));
      setSelectedCartKeys((prev) => {
        const next = new Set(prev);
        for (const e of selectedEntries) {
          if (succeededPlanIds.includes(e.planId)) next.delete(cartItemKey(e.planId, e.productName, e.style));
        }
        return next;
      });
    }

    if (errors.length === 0) {
      showToast(`已成功送出 ${succeededPlanIds.length} 筆訂單`);
      openCart();
    } else if (succeededPlanIds.length > 0) {
      showToast(`已成功送出 ${succeededPlanIds.length} 筆訂單，其餘失敗原因請見下方`);
    }
    // 失敗訊息不用toast顯示（會自動消失、來不及看清楚），完全依賴上面已經寫進
    // checkoutErrorByPlan、常駐顯示在每個系列小計下方的紅字
    setSubmittingCheckout(false);
  }

  function openCart() {
    syncUrl({ view: "cart" });
    setView("cart");
    refreshCartPlanStatuses();
  }

  async function openHistory() {
    if (!identity) {
      requireIdentity("history");
      return;
    }
    openHistoryNow(identity);
  }

  async function openHistoryNow(useIdentity?: Identity) {
    const id = useIdentity || identityRef.current;
    if (!id) return;
    syncUrl({ view: "history" });
    setView("history");
    setCategoryQuickOpen(false);
    setHistoryLoading(true);
    // 帳號由伺服器從登入狀態判斷，只會回傳自己的訂單
    const r = await fetch(`/api/orders`, { cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) showToast(d.error || "讀取訂單失敗");
    setHistory(d.orders || []);
    setExpandedOrders(new Set((d.orders || []).map((o: any) => o.orderNo))); // 預設全部展開
    setHistoryLoading(false);
  }

  const filteredHistory = useMemo(() => {
    const kw = historySearch.trim().toLowerCase();
    return history.filter((o: any) => {
      if (kw) {
        const orderNoMatch = String(o.orderNo || "").toLowerCase().includes(kw);
        const planNameMatch = String(o.planName || "").toLowerCase().includes(kw);
        const itemMatch = (o.items || []).some((it: any) =>
          String(it.name || "").toLowerCase().includes(kw) ||
          String(it.style || "").toLowerCase().includes(kw)
        );
        if (!orderNoMatch && !planNameMatch && !itemMatch) return false;
      }
      if (historyStatusFilter !== "all" && o.fulfillmentStatus !== historyStatusFilter) return false;
      if (historyStoreFilter !== "all" && o.storeId !== historyStoreFilter) return false;
      if (historyCampaignFilter !== "all" && o.campaignId !== historyCampaignFilter) return false;
      return true;
    });
  }, [history, historySearch, historyStatusFilter, historyStoreFilter, historyCampaignFilter]);

  // 歷史訂單篩選選單的選項：只列有下過單的店鋪、檔期；選了某間店之後，檔期只剩那間店的
  const historyStoreOptions = useMemo(() => {
    const m = new Map<string, string>();
    history.forEach((o: any) => o.storeId && m.set(o.storeId, o.storeName || ""));
    return Array.from(m.entries());
  }, [history]);
  const historyCampaignOptions = useMemo(() => {
    const m = new Map<string, string>();
    history.forEach((o: any) => {
      if (!o.campaignId) return;
      if (historyStoreFilter !== "all" && o.storeId !== historyStoreFilter) return;
      m.set(o.campaignId, o.campaignName || "");
    });
    return Array.from(m.entries());
  }, [history, historyStoreFilter]);

  function toggleOrderExpanded(orderNo: string) {
    setExpandedOrders((prev) => {
      const next = new Set(prev);
      if (next.has(orderNo)) next.delete(orderNo);
      else next.add(orderNo);
      return next;
    });
  }

  async function requestCancelOrder(orderNo: string) {
    if (!identity) return;
    if (!confirm("確定要申請取消這張訂單嗎？申請後需要等最高管理者審核通過才會真的取消。")) return;
    const r = await fetch(`/api/orders/${orderNo}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: identity.username }),
    });
    const d = await r.json();
    if (!r.ok) return showToast(d.error || "申請失敗");
    showToast("已送出取消申請，請等待審核");
    openHistoryNow();
  }

  async function changeAccountPassword() {
    setAccountMsg("");
    if (!identity) return;
    if (!accountPasswordSectionPw) return setAccountMsg("請輸入目前的密碼");
    if (accountNewPw.length < 6) return setAccountMsg("新密碼至少要 6 個字");
    if (accountNewPw !== accountConfirmPw) return setAccountMsg("兩次輸入的新密碼不一樣");

    setAccountSaving(true);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: identity.username, password: accountPasswordSectionPw, newPassword: accountNewPw }),
      });
      const d = await r.json();
      if (!r.ok) return setAccountMsg(d.error || "修改失敗");
      setAccountMsg("密碼已更新");
      setAccountPasswordSectionPw("");
      setAccountNewPw("");
      setAccountConfirmPw("");
    } catch {
      setAccountMsg("網路連線失敗，請再試一次");
    } finally {
      setAccountSaving(false);
    }
  }

  async function updateAccountProfile() {
    setAccountProfileMsg("");
    if (!identity) return;
    if (!accountCurrentPw && !accountNewEmail && !accountNewProfileUrl) return;
    if (!accountCurrentPw) return setAccountProfileMsg("請輸入目前的密碼");
    if (!accountNewEmail.trim() && !accountNewProfileUrl.trim()) return setAccountProfileMsg("請填寫要更新的信箱或個人頁網址");

    setAccountProfileSaving(true);
    try {
      const r = await fetch("/api/auth/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: identity.username,
          password: accountCurrentPw,
          newEmail: accountNewEmail.trim() || undefined,
          newProfileUrl: accountNewProfileUrl.trim() || undefined,
        }),
      });
      const d = await r.json();
      if (!r.ok) return setAccountProfileMsg(d.error || "更新失敗");
      setIdentity({ username: d.username, displayName: d.displayName || null, profileUrl: d.profileUrl, email: d.email, emailVerified: d.emailVerified, pendingProfileUrl: d.pendingProfileUrl });
      setAccountNewEmail("");
      setAccountNewProfileUrl("");
      const parts: string[] = [];
      if (d.verifyEmailSent) parts.push("信箱已更新，驗證信已寄出，請去收信點連結驗證（記得也檢查一下垃圾郵件匣）");
      if (d.profileUrlSubmittedForReview) parts.push("個人頁網址修改申請已送出，需等最高管理者審核通過才會生效");
      if (d.profileUrlCosmeticUpdate) parts.push("個人頁網址格式已更新（網址本體沒有變，不需要審核）");
      setAccountProfileMsg(parts.length > 0 ? parts.join("；") + "。" : "沒有偵測到任何變動，請確認有填寫要更新的內容。");
    } catch {
      setAccountProfileMsg("網路連線失敗，請再試一次");
    } finally {
      setAccountProfileSaving(false);
    }
  }

  async function resendMemberVerification() {
    setAccountProfileMsg("");
    if (!identity) return;
    if (!accountCurrentPw) return setAccountProfileMsg("請先在下面輸入目前的密碼，再點這個按鈕");
    setAccountProfileSaving(true);
    try {
      const r = await fetch("/api/auth/account", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: identity.username, password: accountCurrentPw, newEmail: identity.email }),
      });
      const d = await r.json();
      if (!r.ok) return setAccountProfileMsg(d.error || "失敗");
      setIdentity({ username: d.username, displayName: d.displayName || null, profileUrl: d.profileUrl, email: d.email, emailVerified: d.emailVerified, pendingProfileUrl: d.pendingProfileUrl });
      setAccountProfileMsg(d.verifyEmailSent ? "驗證信已重新寄出，請去收信點連結驗證（記得也檢查一下垃圾郵件匣）。" : "這個信箱已經驗證過了。");
    } catch {
      setAccountProfileMsg("網路連線失敗，請再試一次");
    } finally {
      setAccountProfileSaving(false);
    }
  }

  function goHome() {
    setSelectedCategoryId(null);
    loadPlans(null, "");
    setSearchQuery("");
    syncUrl({});
    scrollToTop();
  }

  // ---- 會員名稱（匯出賣貨便用）：編輯會員資料、登入後強制填寫的視窗共用 ----
  const [accountDisplayNameInput, setAccountDisplayNameInput] = useState("");
  const [accountDisplayNameMsg, setAccountDisplayNameMsg] = useState("");
  const [requiredDisplayNameInput, setRequiredDisplayNameInput] = useState("");
  const [requiredDisplayNameMsg, setRequiredDisplayNameMsg] = useState("");
  const [savingDisplayName, setSavingDisplayName] = useState(false);

  /** 成功回傳 null，失敗回傳錯誤訊息 */
  async function saveDisplayName(raw: string): Promise<string | null> {
    const name = normalizeDisplayName(raw);
    const fmtErr = displayNameFormatError(name);
    if (fmtErr) return fmtErr;
    setSavingDisplayName(true);
    try {
      const r = await fetch("/api/auth/display-name", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return d.error || "儲存失敗";
      setIdentity((prev) => {
        const next = prev ? { ...prev, displayName: d.displayName } : prev;
        identityRef.current = next;
        return next;
      });
      return null;
    } catch {
      return "網路連線失敗，請再試一次";
    } finally {
      setSavingDisplayName(false);
    }
  }

  async function logout() {
    setIdentity(null);
    identityRef.current = null;
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {}
    goHome();
  }

  // ---- 麵包屑 ----
  // 一個系列可以掛在多個分類底下，所以路徑要跟著「顧客從哪個分類點進來」顯示：
  // 從「徽章」點進去就顯示徽章、從「新品」點進去就顯示新品。
  // 直接用網址進來或從「全部」進來時沒有來源資訊，退回用系列的主分類。
  const chain =
    view === "order" && activePlan
      ? getCategoryChain(selectedCategoryId || activePlan.categoryId || null)
      : getCategoryChain(selectedCategoryId);
  const breadcrumbParts: { label: string; onClick?: () => void }[] = [
    { label: "全部", onClick: () => goHome() },
  ];
  chain.forEach((c) => {
    breadcrumbParts.push({ label: c.name, onClick: () => selectCategory(c.id) });
  });
  if (view === "order" && activePlan) {
    breadcrumbParts.push({ label: activePlan.name });
  }

  const isAccountArea = view === "history" || view === "account" || view === "favorites";

  function renderAccountNav(closeAfterSelect: boolean) {
    return (
      <>
        <p className="category-tree-title">會員專區</p>
        <div
          className={`account-nav-item ${view === "history" ? "active" : ""}`}
          onClick={() => { openHistoryNow(); if (closeAfterSelect) setMobileDrawerOpen(false); }}
        >
          顯示歷史資料
        </div>
        <div
          className={`account-nav-item ${view === "favorites" ? "active" : ""}`}
          onClick={() => { openFavoritesNow(); if (closeAfterSelect) setMobileDrawerOpen(false); }}
        >
          我的收藏
        </div>
        <div
          className={`account-nav-item ${view === "account" ? "active" : ""}`}
          onClick={() => { syncUrl({ view: "account" }); setView("account"); setAccountMsg(""); setCategoryQuickOpen(false); if (closeAfterSelect) setMobileDrawerOpen(false); }}
        >
          編輯會員資料
        </div>
      </>
    );
  }

  /** 歷史訂單的「店鋪｜檔期」標籤；只有一間店時只顯示檔期，都沒有就不顯示 */
  function renderHistStoreTag(o: any, className: string) {
    const storeName = multiStore ? o.storeName : null;
    if (!storeName && !o.campaignName) return null;
    return (
      <span className={className}>
        {storeName && <span className="hist-store-tag-store">{storeName}</span>}
        {storeName && o.campaignName && <span className="hist-store-tag-sep">｜</span>}
        {o.campaignName && <span>{o.campaignName}</span>}
      </span>
    );
  }

  /** 店鋪選單（電腦版 className="store-switch"、手機版 "store-switch-mobile"） */
  function renderStoreSwitch(className: string, label: string) {
    return (
      <div className={className}>
        <button type="button" className="store-switch-btn" onClick={() => setStoreMenuOpen((v) => !v)} aria-label="選擇店鋪">
          <span>{label}</span>
          <span className="caret">▼</span>
        </button>
        {storeMenuOpen && (
          <>
            {/* 點選單外面就關掉 */}
            <div style={{ position: "fixed", inset: 0, zIndex: 59 }} onClick={() => setStoreMenuOpen(false)} />
            <div className="store-menu">
              {stores.map((st) => (
                <div
                  key={st.id}
                  className={`store-menu-item ${st.id === currentStore?.id ? "active" : ""}`}
                  onClick={() => {
                    if (st.id === currentStore?.id) return setStoreMenuOpen(false);
                    applyStore(st.slug, true);
                  }}
                >
                  {st.id === currentStore?.id ? "✓ " : ""}
                  {st.name}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  function renderCategoryTree(onAfterSelect?: () => void) {
    const roots = categories.filter((c) => !c.parentId);
    return (
      <>

        <div
          className={`category-item root ${!selectedCategoryId ? "active" : ""}`}
          onClick={() => { selectCategory(null); onAfterSelect?.(); }}
        >
          全部
        </div>
        {roots.map((root) => {
          const children = categories.filter((c) => c.parentId === root.id);
          const hasChildren = children.length > 0;
          const expanded = expandedIds.has(root.id);
          return (
            <div key={root.id}>
              <div
                className={`category-item ${selectedCategoryId === root.id ? "active" : ""}`}
                onClick={() => { selectCategory(root.id); onAfterSelect?.(); }}
              >
                <span>{root.name}</span>
                {hasChildren && (
                  <span onClick={(e) => { e.stopPropagation(); toggleExpand(root.id); }} style={{ display: "flex", padding: 6, margin: -6 }}>
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                )}
              </div>
              {hasChildren && expanded && (
                <div>
                  {children.map((child) => {
                    // 分類支援三層：第二層底下如果還有分類，縮排再深一階列出來
                    const grandChildren = categories.filter((c) => c.parentId === child.id);
                    return (
                      <div key={child.id}>
                        <div
                          className={`subcategory-item ${selectedCategoryId === child.id ? "active" : ""}`}
                          style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
                          onClick={() => { selectCategory(child.id); onAfterSelect?.(); }}
                        >
                          <span>{child.name}</span>
                          {/* 第二層底下有第三層時，也要能收合，不然第三層永遠攤開很占空間 */}
                          {grandChildren.length > 0 && (
                            <span onClick={(e) => { e.stopPropagation(); toggleExpand(child.id); }} style={{ display: "flex", padding: 6, margin: -6 }}>
                              {expandedIds.has(child.id) ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </span>
                          )}
                        </div>
                        {expandedIds.has(child.id) &&
                          grandChildren.map((gc) => (
                            <div
                              key={gc.id}
                              className={`subcategory-item ${selectedCategoryId === gc.id ? "active" : ""}`}
                              style={{ paddingLeft: 36 }}
                              onClick={() => { selectCategory(gc.id); onAfterSelect?.(); }}
                            >
                              {gc.name}
                            </div>
                          ))}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  }

  function renderBreadcrumb() {
    return (
      <div className="breadcrumb-row">
        {breadcrumbParts.map((part, idx) => {
          const isLast = idx === breadcrumbParts.length - 1;
          return (
            <span key={idx}>
              <span
                className={`breadcrumb-item ${isLast ? "current" : ""}`}
                onClick={isLast ? undefined : part.onClick}
              >
                {part.label}
              </span>
              {!isLast && <span className="breadcrumb-sep">&rsaquo;</span>}
            </span>
          );
        })}
      </div>
    );
  }

  return (
    <>
      {!bannerDismissed && announcements[0] && (
        <div className="mibu-announcement-banner">
          <span className="mibu-announcement-banner-spacer" aria-hidden="true" />
          <span className="mibu-announcement-banner-text-wrap">
            <span className="mibu-announcement-banner-text" ref={measureTruncation(`banner-${announcements[0].id}`)}>
              {announcements[0].content}
            </span>
            {truncatedMap[`banner-${announcements[0].id}`] && (
              <span className="mibu-announcement-more" onClick={() => setAnnouncementModal(announcements[0])}>more</span>
            )}
          </span>
          <button className="mibu-announcement-banner-close" aria-label="關閉公告" onClick={() => setBannerDismissed(true)}>
            <X size={16} />
          </button>
        </div>
      )}
      <header className="mibu-header">
        <div className="mibu-header-inner">
          {!searchOpen && (
            <div className="mibu-header-row">
              <div className="mibu-logo-group">
                <button
                  className="mibu-icon-btn"
                  aria-label="展開分類目錄"
                  onClick={() => {
                    // 手機版一律用固定在標題列下方的分類選單（會員專區也是），捲到下面點也看得到
                    if (isAccountArea && window.innerWidth > 760) {
                      setCategoryQuickOpen((v) => !v);
                    } else if (isAccountArea) {
                      setMobileDrawerOpen((v) => !v);
                    } else {
                      setSidebarOpen((v) => !v);
                      setMobileDrawerOpen((v) => !v);
                    }
                  }}
                >
                  <Menu size={20} />
                </button>
                <span className="mibu-logo" onClick={goHome} style={{ cursor: "pointer" }}>
                  {/* 電腦版一行「米舖-官方周邊代購」；手機版空間不夠，改成「米舖」「官方周邊代購」上下兩行 */}
                  <span className="mibu-logo-main">米舖</span>
                  <span className="mibu-logo-sep">-</span>
                  <span className="mibu-logo-sub">官方周邊代購</span>
                </span>
                {/* 多店鋪：電腦版店鋪選單放在標題旁邊（只有一間店時不顯示） */}
                {multiStore && renderStoreSwitch("store-switch", currentStore?.name || "")}
              </div>
              <div className="mibu-right-group">
                <div className="mibu-search-desktop">
                  <Search size={15} color="var(--muted)" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") runSearch(); }}
                    placeholder="搜尋系列、商品"
                  />
                </div>
                <button className="mibu-icon-btn mibu-search-icon-mobile" aria-label="搜尋" onClick={() => setSearchOpen(true)}>
                  <Search size={19} />
                </button>
                <div className="mibu-hover-wrap" ref={announcementWrapRef}>
                  <button className="mibu-icon-btn" aria-label="公告" onClick={() => setAnnouncementPanelOpen((v) => !v)}>
                    <Bell size={19} />
                  </button>
                  {announcementPanelOpen && (
                    <div className="mibu-announcement-panel">
                      <div className="mibu-hover-panel-title">最新公告</div>
                      {announcements.length === 0 ? (
                        <div className="mibu-hover-panel-empty">目前沒有公告</div>
                      ) : (
                        announcements.map((a) => (
                          <div key={a.id} className="mibu-announcement-panel-item">
                            <div className="mibu-announcement-panel-date">{new Date(a.createdAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}</div>
                            <div className="mibu-announcement-panel-content-row">
                              <span className="mibu-announcement-panel-content" ref={measureTruncation(`bell-${a.id}`)}>
                                {a.content}
                              </span>
                              {truncatedMap[`bell-${a.id}`] && (
                                <span className="mibu-announcement-more" onClick={() => setAnnouncementModal(a)}>more</span>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
                <div className="mibu-hover-wrap">
                  <button className="mibu-icon-btn" aria-label="會員／我的訂單" onClick={openHistory}>
                    <UserCircle size={19} />
                  </button>
                  <div className="mibu-hover-panel">
                    {identity ? (
                      <>
                        <div className="mibu-hover-panel-title">{identity.displayName || identity.username}</div>
                        <div className="mibu-hover-panel-row"><span>個人頁</span><span style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{identity.profileUrl}</span></div>
                      </>
                    ) : (
                      <div className="mibu-hover-panel-empty">尚未登入，點擊查看歷史訂單時會先要求登入</div>
                    )}
                  </div>
                </div>
                <div className="mibu-hover-wrap">
                  <button className="mibu-cart-wrap" onClick={openCart} style={{ background: "none", border: "none", cursor: "pointer" }} aria-label="購物車">
                    <ShoppingCart size={19} color="var(--muted)" />
                    {globalCartCount > 0 && <span className="mibu-cart-badge">{globalCartCount}</span>}
                  </button>
                  <div className="mibu-hover-panel">
                    <div className="mibu-hover-panel-title">購物車</div>
                    {globalCart.length === 0 ? (
                      <div className="mibu-hover-panel-empty">購物車是空的</div>
                    ) : (
                      <>
                        {Object.entries(
                          globalCart.reduce<Record<string, number>>((acc, e) => {
                            acc[e.planName] = (acc[e.planName] || 0) + e.qty;
                            return acc;
                          }, {})
                        ).map(([planName, qty]) => (
                          <div className="mibu-hover-panel-row" key={planName}>
                            <span>{planName}</span>
                            <span>{qty} 件</span>
                          </div>
                        ))}
                        <div className="mibu-hover-panel-row" style={{ borderTop: "1px dashed var(--line)", marginTop: 6, paddingTop: 6, fontWeight: 600, color: "var(--text)" }}>
                          <span>合計</span><span>{globalCartCount} 件</span>
                        </div>
                      </>
                    )}
                  </div>
                </div>
                {identity ? (
                  <button className="mibu-auth-link" onClick={logout}>登出</button>
                ) : (
                  <button className="mibu-auth-link" onClick={() => requireIdentity(null)}>登入 / 註冊</button>
                )}
              </div>
            </div>
          )}
          {searchOpen && (
            <div className="mibu-header-row mibu-search-mobile-bar">
              <Search size={16} color="var(--muted)" />
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") runSearch(); }}
                placeholder="搜尋系列、商品"
              />
              <button className="mibu-icon-btn" aria-label="關閉搜尋" onClick={() => setSearchOpen(false)}>
                <X size={18} />
              </button>
            </div>
          )}
        </div>
      </header>
      {/* 多店鋪：手機版店鋪選單放在標題列下面一整排（只有一間店時不顯示） */}
      {multiStore && renderStoreSwitch("store-switch-mobile", `目前店鋪：${currentStore?.name || ""}`)}

      {view === "identity" ? (
        <div style={{ maxWidth: 460, margin: "48px auto", padding: "0 16px" }}>
          <div className="auth-card" style={{ margin: 0, boxShadow: "0 4px 24px rgba(0,0,0,.04)" }}>
            {registerDone ? (
              <div style={{ textAlign: "center" }}>
                <h2 className="section-title">{legacyClaimedOrders > 0 ? "帳號整合成功" : "註冊成功"}</h2>
                {legacyClaimedOrders > 0 && (
                  <p style={{ color: "#166534", fontSize: 14, marginBottom: 4 }}>
                    已經幫你把 {legacyClaimedOrders} 筆舊訂單轉移到這個新帳號，之後在「歷史訂單」就能看到。
                  </p>
                )}
                <p style={{ color: "#6B6858", fontSize: 14 }}>
                  {registerVerifyEmailSent
                    ? "我們已經寄了一封驗證信到你的信箱，記得去點連結驗證（如果收件匣沒看到，記得也檢查一下垃圾郵件匣）。"
                    : "但驗證信寄送失敗了，可以之後到「編輯會員資料」重新觸發寄送。"}
                </p>
                <button className="btn" onClick={continueAfterRegister}>開始逛逛</button>
              </div>
            ) : (
              <>
                <a className="auth-back-link" onClick={() => { setPendingAction(null); setView("plans"); }}>← 返回</a>
                {verifyBannerMsg && <div className="rules-box">{verifyBannerMsg}</div>}
                {authTab !== "legacy" && pendingAction === "order" && <div className="rules-box">送出訂單前，請先登入</div>}
                {authTab !== "legacy" && pendingAction === "favorites" && <div className="rules-box">收藏系列前，請先登入</div>}

                <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
                  <button className={`src-btn ${authTab === "login" ? "active" : ""}`} onClick={() => { setAuthTab("login"); setAuthMsg(""); }}>登入</button>
                  <button className={`src-btn ${authTab === "register" ? "active" : ""}`} onClick={() => { setAuthTab("register"); setAuthMsg(""); }}>註冊新帳號</button>
                  <button className={`src-btn ${authTab === "legacy" ? "active" : ""}`} onClick={() => { setAuthTab("legacy"); setAuthMsg(""); resetLegacyFlow(); }}>舊會員整合</button>
                </div>

                {authTab === "login" ? (
                  <>
                    <h2 className="section-title">登入</h2>
                    <div className="id-row">
                      <span className="id-label">帳號</span>
                      <input type="text" value={loginUsername} onChange={(e) => setLoginUsername(e.target.value)} onKeyDown={(e) => e.key === "Enter" && onLogin()} placeholder="輸入帳號或信箱" />
                    </div>
                    <div className="id-row">
                      <span className="id-label">密碼</span>
                      <input type="password" value={loginPassword} onChange={(e) => setLoginPassword(e.target.value)} onKeyDown={(e) => e.key === "Enter" && onLogin()} />
                    </div>
                    <div className="auth-msg">{authMsg}</div>
                    <button className="btn" onClick={onLogin} disabled={authSubmitting}>{authSubmitting ? "登入中…" : "登入"}</button>
                    <p style={{ fontSize: 13, marginTop: 10 }}>
                      <a href="/forgot-password" style={{ color: "var(--muted)" }}>忘記密碼？</a>
                    </p>
                  </>
                ) : authTab === "register" ? (
                  <>
                    <h2 className="section-title">建立新帳號</h2>
                    <div className="id-row">
                      <span className="id-label">帳號</span>
                      <input type="text" value={regUsername} onChange={(e) => setRegUsername(e.target.value)} placeholder="帳號" />
                    </div>
                    <div className="id-row">
                      <span className="id-label">會員名稱</span>
                      <input type="text" value={regDisplayName} onChange={(e) => setRegDisplayName(e.target.value)} placeholder="出貨開賣貨便時顯示的名稱，1～20 個字" maxLength={40} />
                    </div>
                    <div className="id-row">
                      <span className="id-label">密碼</span>
                      <input type="password" value={regPassword} onChange={(e) => setRegPassword(e.target.value)} placeholder="至少 6 個字" />
                    </div>
                    <div className="id-row">
                      <span className="id-label">確認密碼</span>
                      <input type="password" value={regConfirmPassword} onChange={(e) => setRegConfirmPassword(e.target.value)} placeholder="再輸入一次" />
                    </div>
                    <div className="id-row">
                      <span className="id-label">個人頁網址</span>
                      <input type="text" value={regProfileUrl} onChange={(e) => setRegProfileUrl(e.target.value)} placeholder="例如你的 FB 個人首頁網址" />
                    </div>
                    <div className="id-row">
                      <span className="id-label">Email</span>
                      <input type="text" value={regEmail} onChange={(e) => setRegEmail(e.target.value)} placeholder="請留下可收信的信箱，會寄驗證信" />
                    </div>
                    <div className="auth-msg">{authMsg}</div>
                    <button className="btn" onClick={onRegister} disabled={authSubmitting}>{authSubmitting ? "建立中…" : "註冊"}</button>
                  </>
                ) : (
                  <>
                    <h2 className="section-title">舊會員整合</h2>
                    <p style={{ color: "#6B6858", fontSize: 13, marginBottom: 14 }}>
                      這裡是用來整合你以前訂單紀錄用的。如果你以前沒有下單過，直接去「註冊新帳號」就可以了。
                    </p>

                    {legacyStep === "input" && (
                      <>
                        <div className="id-row">
                          <span className="id-label">暱稱</span>
                          <input
                            type="text"
                            value={legacyNickname}
                            onChange={(e) => setLegacyNickname(e.target.value)}
                            onKeyDown={(e) => e.key === "Enter" && onLegacyLookup()}
                            placeholder="請填寫 FB 暱稱"
                          />
                        </div>
                        <div className="auth-msg">{legacyMsg}</div>
                        <button className="btn" onClick={onLegacyLookup} disabled={legacySubmitting}>{legacySubmitting ? "查詢中…" : "查詢"}</button>
                      </>
                    )}

                    {legacyStep === "alreadyRegistered" && (
                      <div>
                        <p style={{ color: "#6B6858", fontSize: 14 }}>這個帳號已經註冊過了，請直接登入，或使用忘記密碼功能。</p>
                        <button className="btn" onClick={() => { setAuthTab("login"); resetLegacyFlow(); }}>去登入</button>
                      </div>
                    )}

                    {legacyStep === "notfound" && (
                      <div>
                        <p style={{ color: "#6B6858", fontSize: 14, marginBottom: 12 }}>
                          在舊資料裡找不到符合「{legacyNickname}」的紀錄。可能是暱稱打錯字、或是資料還沒有整理進來。
                          可以按下面的按鈕請管理者協助確認。
                        </p>
                        <div className="id-row">
                          <span className="id-label">補充說明</span>
                          <input
                            type="text"
                            value={legacyContactNote}
                            onChange={(e) => setLegacyContactNote(e.target.value)}
                            placeholder="選填，例如留個聯絡方式或以前買過什麼"
                          />
                        </div>
                        <div className="auth-msg">{legacyMsg}</div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button className="btn" onClick={onLegacyClaimRequest} disabled={legacySubmitting}>
                            {legacySubmitting ? "送出中…" : "請管理者協助確認"}
                          </button>
                          <button className="src-btn" onClick={resetLegacyFlow}>重新輸入暱稱</button>
                        </div>
                      </div>
                    )}

                    {legacyStep === "requestSent" && (
                      <div>
                        <p style={{ color: "#6B6858", fontSize: 14 }}>已經送出，請等待管理者協助確認，確認後可以請他跟你回報怎麼操作。</p>
                        <button className="btn" onClick={resetLegacyFlow}>回上一步</button>
                      </div>
                    )}

                    {legacyStep === "confirm" && (
                      <div>
                        <p style={{ color: "#6B6858", fontSize: 14, marginBottom: 10 }}>
                          {legacyCandidates.length > 1 ? "找到好幾筆符合的資料，請選出是你的那一筆：" : "找到符合的資料，這是你嗎？"}
                        </p>
                        {legacyCandidates.map((c) => (
                          <label
                            key={c.id}
                            style={{
                              display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", marginBottom: 8,
                              border: `1px solid ${legacySelectedId === c.id ? "var(--primary)" : "var(--line)"}`,
                              borderRadius: 8, cursor: "pointer", background: legacySelectedId === c.id ? "#FDF6EC" : "transparent",
                            }}
                          >
                            <input type="radio" name="legacyCandidate" checked={legacySelectedId === c.id} onChange={() => setLegacySelectedId(c.id)} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, color: "var(--muted)" }}>{c.nicknames.join(" / ") || "(無暱稱)"}</div>
                              <a href={c.profileUrl} target="_blank" rel="noreferrer" style={{ fontSize: 13, wordBreak: "break-all" }}>{c.profileUrl}</a>
                            </div>
                          </label>
                        ))}
                        <div className="auth-msg">{legacyMsg}</div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button className="btn" onClick={onLegacyConfirmYes} disabled={!legacySelectedId}>是我，繼續設定帳號</button>
                          <button className="src-btn" onClick={resetLegacyFlow}>不是我／重新輸入</button>
                        </div>
                      </div>
                    )}

                    {legacyStep === "form" && (
                      <>
                        <p style={{ color: "#6B6858", fontSize: 13, marginBottom: 10 }}>設定新帳號密碼，之後就用這組帳密登入。</p>
                        <div className="id-row">
                          <span className="id-label">帳號</span>
                          <input type="text" value={legacyUsername} onChange={(e) => setLegacyUsername(e.target.value)} placeholder="帳號，預設沿用你的暱稱" />
                        </div>
                        <div className="id-row">
                          <span className="id-label">密碼</span>
                          <input type="password" value={legacyPassword} onChange={(e) => setLegacyPassword(e.target.value)} placeholder="至少 6 個字" />
                        </div>
                        <div className="id-row">
                          <span className="id-label">確認密碼</span>
                          <input type="password" value={legacyConfirmPassword} onChange={(e) => setLegacyConfirmPassword(e.target.value)} placeholder="再輸入一次" />
                        </div>
                        <div className="id-row">
                          <span className="id-label">Email</span>
                          <input type="text" value={legacyEmail} onChange={(e) => setLegacyEmail(e.target.value)} placeholder="請留下可收信的信箱，會寄驗證信" />
                        </div>
                        <div className="auth-msg">{legacyMsg}</div>
                        <button className="btn" onClick={onLegacyClaim} disabled={legacySubmitting}>{legacySubmitting ? "建立中…" : "完成，建立帳號"}</button>
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="mibu-content-row" style={{ maxWidth: 1200, margin: "0 auto" }}>
          <aside
            className={`category-sidebar-desktop ${isAccountArea ? "account-sidebar-active" : ""}`}
            style={!isAccountArea ? { display: sidebarOpen ? undefined : "none" } : undefined}
          >
            {isAccountArea
              ? categoryQuickOpen
                ? renderCategoryTree(() => setCategoryQuickOpen(false))
                : renderAccountNav(false)
              : renderCategoryTree()}
          </aside>

          <div
            className={`category-drawer-mobile ${mobileDrawerOpen ? "open" : ""}`}
            // 點選單外面變暗的地方就關掉
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setMobileDrawerOpen(false);
                setSidebarOpen(false);
              }
            }}
          >
            <div className="category-drawer-panel">{renderCategoryTree(() => setMobileDrawerOpen(false))}</div>
          </div>

          <main className="main" style={{ flex: 1, minWidth: 0, padding: "20px 24px" }}>
            {!isAccountArea && view !== "cart" && view !== "checkout" && renderBreadcrumb()}

            {view === "plans" && (
              <div>
                {plansLoading ? (
                  <div className="spinner">載入中…</div>
                ) : (
                  <div className="plan-grid">
                    {plans.map((p) => (
                      <div key={p.id} className="plan-card-v2" onClick={() => openPlan(p)}>
                        <div className="plan-card-v2-img">
                          {p.imageUrl && <img src={sizedImageUrl(p.imageUrl, "thumb")} alt={p.name} loading="lazy" decoding="async" />}
                          {p.categoryName && <span className="plan-card-v2-tag">{p.categoryName}</span>}
                        </div>
                        <div className="plan-card-v2-body">
                          <p className="plan-card-v2-name">{p.name}</p>
                        </div>
                      </div>
                    ))}
                    {plans.length === 0 && <div className="spinner">沒有符合條件的系列</div>}
                  </div>
                )}
              </div>
            )}

            {view === "order" && productsLoading && (
              <div className="spinner">載入中…</div>
            )}

            {view === "order" && !productsLoading && activePlan && (
              <div>
                {activePlan.promoImages && activePlan.promoImages.length > 0 && (
                  <div className="promo-gallery">
                    {activePlan.promoImages.map((url, i) => (
                      <img key={i} src={sizedImageUrl(url, "medium")} alt={`宣傳圖 ${i + 1}`} loading="lazy" decoding="async" onClick={() => setLightboxUrl(url)} />
                    ))}
                  </div>
                )}

                {(() => {
                  const grouped = products.reduce<Record<string, Product[]>>((acc, p) => {
                    acc[p.name] = acc[p.name] || [];
                    acc[p.name].push(p);
                    return acc;
                  }, {});
                  const productNames = Object.keys(grouped);
                  if (productNames.length === 0) return null;

                  // 全部款式都缺貨的商品不能點；預設停在第一個還有貨的商品（整個系列都缺貨才停在第一個）
                  const isProductSoldOut = (pname: string) => grouped[pname].every((s) => s.isSoldOut);
                  const firstAvailable = productNames.find((n) => !isProductSoldOut(n)) || productNames[0];
                  const activeProductName =
                    selectedProductName && grouped[selectedProductName] && !isProductSoldOut(selectedProductName)
                      ? selectedProductName
                      : firstAvailable;
                  const activeStyles = grouped[activeProductName];
                  // 還沒選款式時 currentStyle 會是 undefined，主視覺要顯示商品封面圖、數量跟加入購物車要鎖住
                  const currentStyle = selectedStyleByProduct[activeProductName];
                  const hasPickedStyle = currentStyle !== undefined;
                  const current = activeStyles.find((s) => s.style === currentStyle) || activeStyles[0];
                  const coverImage = activeStyles[0]?.coverImageUrl;
                  const key = `${current.name}||${current.style}`;
                  const qty = hasPickedStyle ? (cart[key] || 0) : 0;

                  const productQtyTotal = (pname: string) =>
                    grouped[pname].reduce((sum, s) => sum + (cart[`${s.name}||${s.style}`] || 0), 0);

                  return (
                    <div className="product-card-v3">
                      <div className="product-title-block">
                        <h2 className="product-plan-title">{activePlan.name}</h2>
                      </div>

                      <div className="product-gallery-v3">
                        {(() => {
                          // 還沒選款式時先顯示商品封面圖；選了款式之後才切換成該款式自己的照片
                          const displayImage = hasPickedStyle ? current.imageUrl : (coverImage || current.imageUrl);
                          return displayImage ? (
                            <img
                              src={sizedImageUrl(displayImage, "medium")}
                              alt={hasPickedStyle ? (current.style || activeProductName) : activeProductName}
                              decoding="async"
                              onClick={() => setLightboxUrl(displayImage)}
                            />
                          ) : (
                            <div className="product-gallery-v3-empty">尚無圖片</div>
                          );
                        })()}
                      </div>

                      <div className="product-info-v3">

                        <div className="product-price-row">
                          {isAltSite && hasAltSitePrice(current) ? (
                            <span className="product-price-v3" style={{ display: "flex", gap: 14, alignItems: "baseline", flexWrap: "wrap" }}>
                              <span>
                                <span style={{ fontSize: "0.5em", color: "var(--muted)", marginRight: 4 }}>匯款/無卡</span>
                                <span style={{ fontSize: "0.7em" }}>NT$</span>{fmt(current.altSiteBankPrice ?? 0)}
                              </span>
                              <span style={{ color: "var(--text)" }}>
                                <span style={{ fontSize: "0.5em", color: "var(--muted)", marginRight: 4 }}>取付</span>
                                <span style={{ fontSize: "0.7em" }}>NT$</span>{fmt(current.altSiteCodPrice ?? 0)}
                              </span>
                            </span>
                          ) : (
                            <span className="product-price-v3"><span style={{ fontSize: "0.7em" }}>{current.linkedGiftStyleId ? "NT$" : "￥"}</span>{current.linkedGiftStyleId ? fmt(current.price) : fmtOriginal(current.price)}</span>
                          )}
                          <button
                            className={`favorite-icon-btn ${favoritedPlanIds.has(activePlan.id) ? "active" : ""}`}
                            onClick={() => toggleFavorite(activePlan.id)}
                            aria-label="收藏"
                          >
                            <Heart size={20} fill={favoritedPlanIds.has(activePlan.id) ? "#D85A30" : "none"} />
                          </button>
                        </div>

                        {/* 滿減標籤是標註「這個商品」的，放在商品按鈕跟款式中間會像是在標註款式 */}
                        {current.hasDiscountFlag && (
                          <span style={{ display: "inline-block", fontSize: 11, color: "#6B4E8E", background: "#ECE6F2", padding: "2px 10px", borderRadius: 999, marginBottom: 10 }}>
                            滿減商品
                          </span>
                        )}

                        <div className="product-info-v3-label">商品</div>
                        <div className="style-pills">
                          {productNames.map((pname) => (
                            <button
                              key={pname}
                              className={`style-pill ${activeProductName === pname ? "active" : ""} ${isProductSoldOut(pname) ? "sold-out" : ""}`}
                              disabled={isProductSoldOut(pname) && activeProductName !== pname}
                              onClick={() => {
                                if (isProductSoldOut(pname)) return;
                                setSelectedProductName(pname);
                                // 切換到別的商品時，回到「還沒選款式」的狀態，主視覺才會顯示那個商品的封面圖
                                setSelectedStyleByProduct((prev) => {
                                  const next = { ...prev };
                                  delete next[pname];
                                  return next;
                                });
                              }}
                            >
                              {pname}
                              {/* 這個商品的所有款式都缺貨：商品膠囊也標缺貨、不能點 */}
                              {isProductSoldOut(pname) ? (
                                <span className="sold-out-badge">缺貨</span>
                              ) : (
                                productQtyTotal(pname) > 0 && <span className="style-pill-badge">{productQtyTotal(pname)}</span>
                              )}
                            </button>
                          ))}
                        </div>


                        <div className="product-info-v3-label">款式</div>
                        <div className="style-pills">
                          {activeStyles.map((s) => (
                            <button
                              key={s.style}
                              className={`style-pill ${currentStyle === s.style ? "active" : ""} ${s.isSoldOut ? "sold-out" : ""}`}
                              disabled={!!s.isSoldOut}
                              onClick={() => { if (!s.isSoldOut) setSelectedStyleByProduct((prev) => ({ ...prev, [activeProductName]: s.style })); }}
                            >
                              {s.style || "單一款式"}
                              {s.isSoldOut ? (
                                <span className="sold-out-badge">缺貨</span>
                              ) : (
                                (cart[`${s.name}||${s.style}`] || 0) > 0 && (
                                  <span className="style-pill-badge">{cart[`${s.name}||${s.style}`]}</span>
                                )
                              )}
                            </button>
                          ))}
                        </div>

                        <div className="product-info-v3-label">數量</div>
                        <div className="stepper stepper-lg">
                          <button className="step-btn" disabled={!hasPickedStyle || qty <= 0} onClick={() => changeQty(current.name, current.style, -1)}>－</button>
                          <input
                            className="qty"
                            type="number"
                            min={0}
                            value={qty}
                            disabled={!hasPickedStyle}
                            onChange={(e) => setQtyExact(current.name, current.style, e.target.value)}
                          />
                          <button className="step-btn" disabled={!hasPickedStyle} onClick={() => changeQty(current.name, current.style, 1)}>＋</button>
                        </div>
                        {!hasPickedStyle && (
                          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>請先選擇款式</div>
                        )}

                        <div className="product-checkout-row">
                          <span className="product-checkout-total">合計 {current.linkedGiftStyleId ? "NT$" : "￥"} {current.linkedGiftStyleId ? fmt(cartTotal) : fmtOriginal(cartTotal)}</span>
                          <button
                            className="btn"
                            disabled={cartCount === 0}
                            onClick={addToCart}
                          >
                            加入購物車
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {view === "history" && (
              <div>
                <h2 className="section-title">我的歷史訂單</h2>

                {!historyLoading && history.length > 0 && (
                  <div className="hist-filter-bar">
                    <div className="hist-search-box">
                      <Search size={16} className="hist-search-icon" />
                      <input
                        type="text"
                        placeholder="搜尋訂單編號／系列名稱／商品"
                        value={historySearch}
                        onChange={(e) => setHistorySearch(e.target.value)}
                        className="hist-search-input"
                      />
                      {historySearch && (
                        <button className="hist-search-clear" onClick={() => setHistorySearch("")} aria-label="清除搜尋">
                          <X size={14} />
                        </button>
                      )}
                    </div>
                    {multiStore && (
                      <select
                        className="hist-filter-select"
                        value={historyStoreFilter}
                        onChange={(e) => {
                          setHistoryStoreFilter(e.target.value);
                          setHistoryCampaignFilter("all");
                        }}
                      >
                        <option value="all">全部店鋪</option>
                        {historyStoreOptions.map(([id, name]) => (
                          <option key={id} value={id}>{name}</option>
                        ))}
                      </select>
                    )}
                    <select
                      className="hist-filter-select"
                      value={historyCampaignFilter}
                      onChange={(e) => setHistoryCampaignFilter(e.target.value)}
                    >
                      <option value="all">全部檔期</option>
                      {historyCampaignOptions.map(([id, name]) => (
                        <option key={id} value={id}>{name}</option>
                      ))}
                    </select>
                    <select
                      className="hist-filter-select"
                      value={historyStatusFilter}
                      onChange={(e) => setHistoryStatusFilter(e.target.value)}
                    >
                      <option value="all">全部檔期狀態</option>
                      {Object.entries(FULFILLMENT_STATUS_MAP).map(([key, v]) => (
                        <option key={key} value={key}>{v.label}</option>
                      ))}
                    </select>
                  </div>
                )}

                {historyLoading && <div className="spinner">載入中…</div>}
                {!historyLoading && history.length === 0 && <div className="spinner">目前沒有訂單紀錄</div>}
                {!historyLoading && history.length > 0 && filteredHistory.length === 0 && (
                  <div className="spinner">沒有符合搜尋/篩選條件的訂單</div>
                )}
                {!historyLoading && filteredHistory.map((o) => {
                  const expanded = expandedOrders.has(o.orderNo);
                  return (
                    <div className="hist-card" key={o.orderNo}>
                      {/* 店鋪｜檔期：手機版自己一行放最上面（店名長的時候才不會跟日期擠在一起） */}
                      {renderHistStoreTag(o, "hist-store-tag hist-store-tag-mobile")}
                      <div className="hist-head" onClick={() => toggleOrderExpanded(o.orderNo)} style={{ cursor: "pointer" }}>
                        <span className="hist-src">
                          <span className="hist-meta-row">
                            {/* 電腦版：店鋪｜檔期放在訂單編號左邊同一行 */}
                            {renderHistStoreTag(o, "hist-store-tag hist-store-tag-desktop")}
                            <span className="hist-order-no">訂單編號 {o.orderNo}</span>
                            {o.fulfillmentStatus && FULFILLMENT_STATUS_MAP[o.fulfillmentStatus] && (
                              <span
                                className="hist-status-badge"
                                style={{ background: FULFILLMENT_STATUS_MAP[o.fulfillmentStatus].color }}
                              >
                                {FULFILLMENT_STATUS_MAP[o.fulfillmentStatus].label}
                              </span>
                            )}
                          </span>
                          {/* 手機版：日期放在訂單編號下一行 */}
                          <span className="hist-time hist-time-mobile">{new Date(o.createdAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}</span>
                          <span
                            className={`hist-plan-name ${o.planId ? "hist-plan-name-link" : ""}`}
                            onClick={(e) => {
                              if (!o.planId) return;
                              e.stopPropagation();
                              openPlan({ id: o.planId } as Plan);
                            }}
                            title={o.planId ? "點擊查看這個系列" : "這個系列無法查看（已刪除或資料不完整）"}
                          >
                            {o.planName}
                          </span>
                        </span>
                        <span className="hist-time hist-time-desktop">{new Date(o.createdAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}</span>
                        <ChevronDown size={22} className="hist-toggle-icon" style={{ transform: expanded ? "rotate(180deg)" : "none", transition: "transform .15s" }} />
                      </div>
                      {expanded && (
                        <>
                          {o.items.map((it: any, idx: number) => (
                            <div className="hist-item" key={idx}>
                              <div className="hist-item-left">
                                {it.imageUrl ? (
                                  <img src={sizedImageUrl(it.imageUrl, "thumb")} alt={it.name} className="hist-item-img" loading="lazy" decoding="async" />
                                ) : (
                                  <div className="hist-item-img hist-item-img-empty" />
                                )}
                                <div style={{ minWidth: 0 }}>
                                  {/* 手機版名稱太長時用「…」，數量一定顯示 */}
                                  <div className="hist-item-name-row">
                                    <span className="hist-item-name">
                                      {it.seriesName ? `${it.seriesName} / ` : ""}
                                      {it.name}{it.style ? `（${it.style}）` : ""}
                                    </span>
                                    <span className="hist-item-qty"> x{it.qty}</span>
                                  </div>
                                  {it.hasDiscountFlagSnapshot && <span style={{ display: "inline-block", fontSize: 11, color: "#6B4E8E", background: "#ECE6F2", padding: "2px 10px", borderRadius: 999, marginTop: 2 }}>滿減商品</span>}
                                  {it.unitPriceOriginal != null && it.fxRate != null && (
                                    <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>￥{fmtOriginal(it.unitPriceOriginal)} × 匯率 {it.fxRate}</div>
                                  )}
                                </div>
                              </div>
                              <span className="hist-item-price">NT$ {fmt(it.subtotal)}</span>
                            </div>
                          ))}
                          {o.wantsGift && o.giftSelections && o.giftSelections.length > 0 && (
                            <div style={{ margin: "8px 0" }}>
                              <div style={{ fontSize: 12, color: "var(--text)", fontWeight: 600, marginBottom: 6 }}>滿贈</div>
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                                {o.giftSelections.map((g: any, i: number) => (
                                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--text)" }}>
                                    {g.imageUrl ? (
                                      <img src={sizedImageUrl(g.imageUrl, "thumb")} alt={g.styleName} loading="lazy" decoding="async" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 5 }} />
                                    ) : (
                                      <div style={{ width: 28, height: 28, borderRadius: 5, background: "var(--line)" }} />
                                    )}
                                    <span>{g.styleName} x{g.qty}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {/* 2.8節：運費依「出貨批次」計算，同一張訂單分批到貨就會有好幾批、各自算運費 */}
                          {o.shippingBatches && o.shippingBatches.length > 0 && (
                            <div style={{ margin: "8px 0" }}>
                              <div style={{ fontSize: 12, color: "var(--text)", fontWeight: 600, marginBottom: 6 }}>出貨與運費</div>
                              {o.shippingBatches.map((b: any) => (
                                <div key={b.batchNo} style={{ fontSize: 13, padding: "4px 0", borderBottom: "1px dashed var(--line)" }}>
                                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                                    <span>第 {b.batchNo} 批</span>
                                    <span>運費 NT$ {fmt(b.shippingFee)}</span>
                                  </div>
                                  {/* 一行一個品項：擠成一段的話品項一多就很難讀 */}
                                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 3, paddingLeft: 8 }}>
                                    {b.items.map((bi: any, i: number) => (
                                      <div key={i} style={{ padding: "2px 0", display: "flex", alignItems: "center", gap: 5 }}>
                                        {bi.isGift && (
                                          <span style={{ display: "inline-block", fontSize: 11, color: "#3C3489", background: "#EEEDFE", padding: "1px 8px", borderRadius: 999, flexShrink: 0 }}>
                                            滿贈
                                          </span>
                                        )}
                                        <span>{bi.name}{bi.style ? `（${bi.style}）` : ""} x{bi.qty}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ))}
                              <div style={{ fontSize: 13, fontWeight: 600, marginTop: 6, textAlign: "right" }}>
                                運費合計 NT$ {fmt(o.totalShippingFee || 0)}
                              </div>
                            </div>
                          )}
                          <div className="hist-total">
                            交易方式：{paymentLabel(o.payment)}　商品合計 NT$ {fmt(o.total)}
                            {o.totalShippingFee > 0 && `　＋運費 NT$ ${fmt(o.totalShippingFee)}　總計 NT$ ${fmt(o.total + o.totalShippingFee)}`}
                          </div>
                          {o.paidAmount > 0 && (
                            <div className="hist-paid-confirm">
                              ✓ 已確認收到您的款項 NT$ {fmt(o.paidAmount)}
                            </div>
                          )}
                          <div className="hist-actions">
                            {o.cancelRequested ? (
                              <span className="hist-cancel-badge">取消審核中，請等待管理者確認</span>
                            ) : (
                              <button className="btn danger small" onClick={() => requestCancelOrder(o.orderNo)}>申請取消訂單</button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {view === "favorites" && (
              <div>
                <h2 className="section-title">我的收藏</h2>
                {favoritesLoading && <div className="spinner">載入中…</div>}
                {!favoritesLoading && favoritePlans.length === 0 && <div className="spinner">還沒有收藏任何系列</div>}
                {!favoritesLoading && favoritePlans.length > 0 && (
                  <div className="plan-grid">
                    {favoritePlans.map((p) => (
                      <div key={p.id} className="plan-card-v2" onClick={() => openPlan(p)}>
                        <div className="plan-card-v2-img">
                          {p.imageUrl && <img src={sizedImageUrl(p.imageUrl, "thumb")} alt={p.name} loading="lazy" decoding="async" />}
                          {p.categoryName && <span className="plan-card-v2-tag">{p.categoryName}</span>}
                        </div>
                        <div className="plan-card-v2-body">
                          <p className="plan-card-v2-name">{p.name}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {view === "cart" && (
              <div>
                <h2 className="section-title">購物車</h2>

                {globalCart.length === 0 && (
                  <div className="cart-empty">
                    <div className="cart-empty-icon"><ShoppingCart size={32} /></div>
                    <p>購物車是空的</p>
                    <button className="btn" onClick={goHome}>去逛逛系列</button>
                  </div>
                )}

                {globalCart.length > 0 && (
                  <div className="cart-toolbar">
                    {/* 多店鋪：全選改成每間店各一個（在店名前面），這裡只顯示已選幾項 */}
                    {multiStore ? (
                      <span style={{ fontSize: 14 }}>已選 <strong>{selectedCartKeys.size}</strong> 項</span>
                    ) : (
                      <label className="cart-checkbox-label">
                        <input type="checkbox" className="cart-checkbox" onChange={toggleSelectAllCart} checked={
                          globalCart.filter((e) => isCartEntryBuyable(e)).length > 0 &&
                          globalCart.filter((e) => isCartEntryBuyable(e)).every((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)))
                        } />
                        <span>全選（{selectedCartKeys.size} 項已選）</span>
                      </label>
                    )}
                    <button className="btn small secondary" onClick={deleteSelectedCartItems} disabled={selectedCartKeys.size === 0}>刪除已選</button>
                  </div>
                )}

                {(() => {
                  // 購物車分兩個框：一般商品一個框（裡面按系列分小區塊）、滿贈系列商品另一個框
                  const isGiftItem = (e: GlobalCartEntry) =>
                    !!cartPlanStatus[e.planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.linkedGiftStyleId;
                  const normalItems = globalCart.filter((e) => !isGiftItem(e));
                  const giftItems = globalCart.filter((e) => isGiftItem(e));

                  function renderBox(list: GlobalCartEntry[], boxTitle?: string) {
                    if (list.length === 0) return null;
                    return (
                      <div className="cart-group">
                        {boxTitle && (
                          <div style={{ fontSize: 14, fontWeight: 700, color: "var(--primary)", marginBottom: 12 }}>{boxTitle}</div>
                        )}
                        {Object.entries(
                          list.reduce<Record<string, GlobalCartEntry[]>>((acc, e) => {
                            acc[e.planId] = acc[e.planId] || [];
                            acc[e.planId].push(e);
                            return acc;
                          }, {})
                        )
                          .sort(([planIdA], [planIdB]) => {
                            const inactiveA = cartPlanStatus[planIdA] ? !cartPlanStatus[planIdA].found : false;
                            const inactiveB = cartPlanStatus[planIdB] ? !cartPlanStatus[planIdB].found : false;
                            return Number(inactiveA) - Number(inactiveB);
                          })
                          .map(([planId, entries], groupIdx) => renderPlanGroup(planId, entries, groupIdx))}
                      </div>
                    );
                  }

                  function renderPlanGroup(planId: string, entries: GlobalCartEntry[], groupIdx: number) {
                  const live = cartPlanStatus[planId];
                  const planName = live?.name || entries[0].planName;
                  const isInactive = live ? !live.found : false;
                  const groupTotal = entries.reduce((s, e) => s + e.qty * e.price, 0);
                  const groupIsGiftConv = entries.length > 0 && entries.every((e) => !!cartPlanStatus[planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.linkedGiftStyleId);
                  // 獨立網頁：這組裡有任何商品設定了專用價格，小計就要分匯款/取付兩種顯示
                  const groupHasAltPrice = isAltSite && entries.some((e) => hasAltSitePrice(e));
                  const groupAltBankTotal = entries.reduce((s, e) => s + e.qty * (hasAltSitePrice(e) ? (altSitePriceFor(e, "匯款") ?? 0) : e.price), 0);
                  const groupAltCodTotal = entries.reduce((s, e) => s + e.qty * (hasAltSitePrice(e) ? (altSitePriceFor(e, "取付") ?? 0) : e.price), 0);

                  return (
                    <div
                      key={planId}
                      className={isInactive ? "cart-group-inactive" : ""}
                      style={{ paddingTop: groupIdx > 0 ? 16 : 0, marginTop: groupIdx > 0 ? 16 : 0, borderTop: groupIdx > 0 ? "1px solid var(--line)" : "none" }}
                    >
                      <div className="cart-group-header">
                        <div>
                          <span
                            className="cart-group-plan-name"
                            onClick={() => { if (live?.found !== false) openPlan({ id: planId } as Plan); }}
                          >
                            {planName || "（找不到這個系列）"}
                          </span>
                        </div>
                        {isInactive && <span className="cart-inactive-badge">已失效</span>}
                      </div>

                      {entries.map((e, idx) => {
                        const key = cartItemKey(planId, e.productName, e.style);
                        const singleCap = singleItemGiftCap(e.price, currentCampaign);
                        const isLast = idx === entries.length - 1;
                        const isGiftConv = !!cartPlanStatus[planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.linkedGiftStyleId;
                        const currencySymbol = isGiftConv ? "NT$" : "￥";
                        const showAltPrice = isAltSite && hasAltSitePrice(e);
                        const soldOut = !isInactive && isCartEntrySoldOut(e);
                        return (
                          <div key={key} style={{ borderBottom: isLast ? "none" : "1px dashed var(--line)", opacity: soldOut ? 0.6 : 1 }}>
                          <div className="cart-item-row cart-item-row-cart" style={{ borderBottom: "none" }}>
                            <div className="cart-item-left">
                              <input
                                type="checkbox"
                                className="cart-checkbox"
                                disabled={!isCartEntryBuyable(e)}
                                checked={isCartEntryBuyable(e) && selectedCartKeys.has(key)}
                                onChange={() => toggleCartItemSelect(key)}
                              />
                              {e.imageUrl ? (
                                <img src={sizedImageUrl(e.imageUrl, "thumb")} alt={e.productName} className="cart-item-img" loading="lazy" decoding="async" />
                              ) : (
                                <div className="cart-item-img cart-item-img-empty" />
                              )}
                              <div className="cart-item-info">
                                <span className="cart-item-name">
                                  {e.productName}{e.style ? `（${e.style}）` : ""}
                                  {soldOut && <span className="sold-out-tag">缺貨</span>}
                                </span>
                                {soldOut && <span style={{ fontSize: 12, color: "#A32D2D" }}>此款式已缺貨，無法結帳，請移除</span>}
                                {cartPlanStatus[planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.hasDiscountFlag && (
                                  <span style={{ display: "inline-block", fontSize: 11, color: "#6B4E8E", background: "#ECE6F2", padding: "2px 10px", borderRadius: 999 }}>滿減商品</span>
                                )}
                                {showAltPrice ? (
                                  <span className="cart-item-unit-price">
                                    匯款/無卡 NT$ {fmt(e.altSiteBankPrice ?? 0)} ／ 取付 NT$ {fmt(e.altSiteCodPrice ?? 0)} 每件
                                  </span>
                                ) : (
                                  <span className="cart-item-unit-price">{currencySymbol} {currencySymbol === "￥" ? fmtOriginal(e.price) : fmt(e.price)} / 件</span>
                                )}
                              </div>
                            </div>
                            <div className="cart-item-right">
                              {!isInactive && !soldOut ? (
                                <div className="stepper">
                                  <button className="step-btn" disabled={e.qty <= 1} onClick={() => changeCartQty(planId, e.productName, e.style, -1)}>－</button>
                                  <input
                                    className="qty"
                                    type="number"
                                    min={1}
                                    value={e.qty}
                                    onChange={(ev) => setCartQtyExact(planId, e.productName, e.style, ev.target.value)}
                                  />
                                  <button className="step-btn" onClick={() => changeCartQty(planId, e.productName, e.style, 1)}>＋</button>
                                </div>
                              ) : (
                                <span style={{ fontSize: 13, color: "var(--muted)" }}>x{e.qty}</span>
                              )}
                              {!showAltPrice && <span className="cart-item-price">{currencySymbol} {currencySymbol === "￥" ? fmtOriginal(e.qty * e.price) : fmt(e.qty * e.price)}</span>}
                              <span className="cart-item-remove" onClick={() => removeCartItem(planId, e.productName, e.style)} title="移除">×</span>
                            </div>
                          </div>
                          {singleCap != null && (
                            <div style={{ fontSize: 12, color: "#993C1D", padding: "0 8px 8px", marginLeft: 98 }}>
                              此商品已達單筆訂單滿贈上限，最多可選擇 {singleCap} 個滿贈
                            </div>
                          )}
                          </div>
                        );
                      })}

                      <div className="cart-group-footer">
                        {groupHasAltPrice ? (
                          <div style={{ fontSize: 13 }}>
                            <div><span style={{ color: "var(--muted)" }}>小計（匯款/無卡）</span> <span style={{ fontWeight: 700 }}>NT$ {fmt(groupAltBankTotal)}</span></div>
                            <div style={{ marginTop: 2 }}><span style={{ color: "var(--muted)" }}>小計（取付）</span> <span style={{ fontWeight: 700 }}>NT$ {fmt(groupAltCodTotal)}</span></div>
                          </div>
                        ) : (
                          <span style={{ fontWeight: 600 }}>小計 {groupIsGiftConv ? "NT$" : "￥"} {groupIsGiftConv ? fmt(groupTotal) : fmtOriginal(groupTotal)}</span>
                        )}
                        <button className="btn small secondary" onClick={() => removeCartGroup(planId)}>清除這組</button>
                      </div>
                    </div>
                  );
                  }

                  // 多店鋪：每間店一個區塊（店名＋檔期狀態），裡面跟原本一樣分一般商品框、滿贈系列商品框。
                  // 開放中的店在前；同樣開放時，最後加入商品的那間店在最上面。只有一間店時畫面跟原本一樣。
                  if (!multiStore) {
                    return (
                      <>
                        {renderBox(normalItems)}
                        {renderBox(giftItems, "贈品／滿贈系列商品")}
                      </>
                    );
                  }
                  return (
                    <>
                      {cartStoreOrder().map((sid) => {
                        const st = stores.find((x) => x.id === sid);
                        const status = sid ? cartStoreStatus[sid] : undefined;
                        const open = isCartStoreOpen(sid);
                        const inStore = (e: GlobalCartEntry) => cartEntryStoreId(e) === sid;
                        return (
                          <div key={sid || "none"} className="cart-store-section">
                            <div className="cart-store-head">
                              {(() => {
                                // 每間店各自的「全選」：勾了就選這間店所有能買的商品（非開放的店不能勾）
                                const keys = globalCart.filter((e) => inStore(e) && isCartEntryBuyable(e)).map((e) => cartItemKey(e.planId, e.productName, e.style));
                                const picked = keys.filter((k) => selectedCartKeys.has(k)).length;
                                const total = globalCart.filter(inStore).length;
                                return (
                                  <label className="cart-checkbox-label cart-store-selectall">
                                    <input
                                      type="checkbox"
                                      className="cart-checkbox"
                                      disabled={!open || keys.length === 0}
                                      checked={keys.length > 0 && picked === keys.length}
                                      onChange={() => toggleSelectStoreCart(sid)}
                                    />
                                    <span>全選（{picked}/{total}）</span>
                                  </label>
                                );
                              })()}
                              <span className="cart-store-name">{st?.name || "其他"}</span>
                              <span className={`cart-store-badge ${open ? "open" : "closed"}`}>
                                {open ? `${status?.campaignName ? `${status.campaignName} ` : ""}開放中` : "目前非開放時間，商品先留在購物車"}
                              </span>
                            </div>
                            <div className={open ? "" : "cart-store-closed"}>
                              {renderBox(normalItems.filter(inStore))}
                              {renderBox(giftItems.filter(inStore), "贈品／滿贈系列商品")}
                            </div>
                          </div>
                        );
                      })}
                    </>
                  );
                })()}

                {globalCart.length > 0 && (
                  <div className="cart-checkout-bar">
                    {(() => {
                      // 一般商品是人民幣、滿贈系列商品（店家拿出來賣的贈品）本來就是台幣，合計要分開，不能相加
                      const selected = globalCart.filter((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)));
                      const isGiftSeries = (e: GlobalCartEntry) =>
                        !!cartPlanStatus[e.planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.linkedGiftStyleId;
                      const rmbItems = selected.filter((e) => !isGiftSeries(e));
                      const twdItems = selected.filter((e) => isGiftSeries(e));
                      const rmbTotal = rmbItems.reduce((s, e) => s + e.qty * e.price, 0);
                      const twdTotal = twdItems.reduce((s, e) => s + e.qty * e.price, 0);
                      return (
                        <span>
                          已選 <strong>{selectedCartKeys.size}</strong> 項商品
                          合計{" "}
                          {twdItems.length > 0 && rmbItems.length === 0 ? (
                            <strong>NT$ {fmt(twdTotal)}</strong>
                          ) : (
                            <>
                              <strong>￥ {fmtOriginal(rmbTotal)}</strong>
                              {twdItems.length > 0 && <> ＋ <strong>NT$ {fmt(twdTotal)}</strong></>}
                            </>
                          )}
                        </span>
                      );
                    })()}
                    {(() => {
                      // 多店鋪：開放與否看「勾選的那間店」；只有一間店時照原本看目前檔期
                      if (!multiStore) {
                        return (
                          <button className="btn" disabled={selectedCartKeys.size === 0 || !campaignOpen} onClick={goToCheckout}>
                            {campaignOpen ? "前往結帳" : "目前非開放購買"}
                          </button>
                        );
                      }
                      const firstSelected = globalCart.find((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)));
                      const sid = firstSelected ? cartEntryStoreId(firstSelected) : null;
                      const st = stores.find((x) => x.id === sid);
                      const open = isCartStoreOpen(sid);
                      return (
                        <button className="btn" disabled={selectedCartKeys.size === 0 || !open} onClick={goToCheckout}>
                          {!firstSelected ? "前往結帳" : open ? `前往結帳（${st?.name || ""}）` : "目前非開放購買"}
                        </button>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}

            {view === "checkout" && (
              <div>
                {checkoutNotice && (
                  <div className="checkout-notice-box">
                    <span className="checkout-notice-icon" aria-hidden="true">ℹ</span>
                    <span className="checkout-notice-text">{checkoutNotice}</span>
                  </div>
                )}
                <h2 className="section-title">結帳</h2>
                <a className="checkout-back-link" onClick={openCart}><span aria-hidden="true">←</span>返回購物車</a>

                {(() => {
                  const selectedEntries = globalCart.filter((e) => selectedCartKeys.has(cartItemKey(e.planId, e.productName, e.style)) && isCartEntryBuyable(e));
                  const grouped = selectedEntries.reduce<Record<string, GlobalCartEntry[]>>((acc, e) => {
                    acc[e.planId] = acc[e.planId] || [];
                    acc[e.planId].push(e);
                    return acc;
                  }, {});

                  // 2.6節：依「交易方式 × 商品是否標記v × 是否選滿贈」找出這一項適用的匯率（換算後的NT$金額、匯率數字都回傳，畫面上要分開顯示原幣跟換算後金額）
                  function isGiftConversionItem(planId: string, e: GlobalCartEntry): boolean {
                    const liveProduct = cartPlanStatus[planId]?.products.find((p) => p.name === e.productName && p.style === e.style);
                    return !!liveProduct?.linkedGiftStyleId;
                  }
                  function itemRateInfo(planId: string, e: GlobalCartEntry, payment: string, wantsGift: boolean): { rate: number | null; enabled: boolean; hasDiscountFlag: boolean } {
                    const liveProduct = cartPlanStatus[planId]?.products.find((p) => p.name === e.productName && p.style === e.style);
                    const hasDiscountFlag = liveProduct?.hasDiscountFlag ?? true;
                    if (!currentCampaign) return { rate: null, enabled: false, hasDiscountFlag };
                    const { enabled, rate } = resolveTxnRate(currentCampaign as CampaignRates, payment === "取付" ? "cod" : "bank", hasDiscountFlag, wantsGift);
                    return { rate: enabled ? rate : null, enabled, hasDiscountFlag };
                  }
                  function itemAmount(planId: string, e: GlobalCartEntry, payment: string, wantsGift: boolean): number {
                    // 獨立網頁：有設定專用價格的商品，依付款方式直接用對應的台幣價格，不套匯率
                    if (isAltSite && hasAltSitePrice(e)) {
                      return e.qty * (altSitePriceFor(e, payment === "取付" ? "取付" : "匯款") ?? 0);
                    }
                    // 「贈品/滿贈」系列賣出的商品，價格直接就是台幣，不套匯率
                    if (isGiftConversionItem(planId, e)) return e.qty * e.price;
                    const { rate } = itemRateInfo(planId, e, payment, wantsGift);
                    if (rate == null) return e.qty * e.price; // 這個組合沒開放時，先顯示原價，送出時後端會再擋一次
                    return ceilToTwd(e.price, rate) * e.qty;
                  }
                  // 這件商品單獨算，會不會自己就已經達到廠商滿贈上限（跟2.7節拆單邏輯共用同一個判斷）
                  function singleItemGiftCapLocal(e: GlobalCartEntry): number | null {
                    return singleItemGiftCap(e.price, currentCampaign);
                  }

                  // 一次結帳＝一張訂單，付款方式與要不要滿贈都是整筆共用的；
                  // 用舊的 by-plan 狀態會永遠拿到預設值，取消勾選滿贈時總計不會變
                  const grandTotal = Object.entries(grouped).reduce((sum, [planId, entries]) => {
                    return sum + entries.reduce((s, e) => s + itemAmount(planId, e, checkoutPayment, checkoutWantsGift), 0);
                  }, 0);

                  // 滿贈要選滿才能送出（一次結帳＝一張訂單，整筆一起判斷）
                  let giftNotFull = false;
                  if (checkoutWantsGift && checkoutGiftQuota && checkoutGiftQuota.quota > 0) {
                    const pickedTotal = Object.values(checkoutGiftPicks).reduce((s, n) => s + n, 0);
                    if (pickedTotal < checkoutGiftQuota.quota) giftNotFull = true;
                  }
                  // 下方總計列要用「實際生效」的付款方式與組合狀態（取付不可用時會自動退回匯款，反之亦然），
                  // 由下面的明細區塊算好後寫進來
                  const checkoutView = { total: grandTotal, unavailable: false, payment: checkoutPayment };

                  return (
                    <>
                      {[0].map(() => {
                        // 一次結帳＝一張訂單：付款方式、滿贈都是整筆共用，不再依系列分開
                        const entries = selectedEntries;
                        const planName = "";
                        // 滿贈系列商品有自己獨立的取付額度，跟一般商品分開算：
                        // 全部都是滿贈商品 → 只看滿贈那組上限；全是一般商品 → 只看一般上限；混合 → 兩個都要過
                        const groupItemsAreGift = entries.map((e) => isGiftConversionItem(e.planId, e) || (isAltSite && hasAltSitePrice(e)));
                        const hasGiftItems = groupItemsAreGift.some(Boolean);
                        const hasRegularItems = groupItemsAreGift.some((x) => !x);
                        // 取付能不能選，要在「選的當下」就判斷清楚，不能等按送出才被後端擋。
                        // 三件事都要過：① 檔期總額度夠 ② 這位顧客的單人額度夠 ③ 該匯率組合有開啟
                        const codRegularTotal = entries.reduce(
                          (s, e, i) => (groupItemsAreGift[i] ? s : s + itemAmount(e.planId, e, "取付", checkoutWantsGift)),
                          0
                        );
                        const codGiftTotal = entries.reduce(
                          (s, e, i) => (groupItemsAreGift[i] ? s + itemAmount(e.planId, e, "取付", checkoutWantsGift) : s),
                          0
                        );
                        // ① 檔期總額度：要把這張訂單的金額算進去，不能只看「還沒用完」
                        const campaignCodEnough =
                          campaignCodCap == null || campaignCodUsed + codRegularTotal <= campaignCodCap;
                        const campaignGiftCodEnough =
                          giftCodCap == null || giftCodUsed + codGiftTotal <= giftCodCap;
                        // ② 單人額度
                        const perUserCap = currentCampaign?.per_user_cod_cap ?? null;
                        const perUserGiftCap = currentCampaign?.per_user_gift_cod_cap ?? null;
                        // 進結帳頁只看「這次購物車金額有沒有超過上限」，不累計以前用掉的——
                        // 累計額度是按下送出時後端才要判斷的事
                        const perUserEnough = perUserCap == null || codRegularTotal <= Number(perUserCap);
                        const perUserGiftEnough = perUserGiftCap == null || codGiftTotal <= Number(perUserGiftCap);
                        // ③ 匯率組合有沒有開啟（沒設匯率的組合不能下單，之前會誤報成「額度超過」）
                        const codRateEnabled = entries.every((e, i) => {
                          if (groupItemsAreGift[i]) return true; // 滿贈系列商品不套匯率
                          return itemRateInfo(e.planId, e, "取付", checkoutWantsGift).enabled;
                        });

                        const codOffered =
                          (!hasRegularItems || (campaignCodEnough && perUserEnough)) &&
                          (!hasGiftItems || (campaignGiftCodEnough && perUserGiftEnough)) &&
                          codRateEnabled;
                        const codDisabled = !codOffered;
                        // 某個「付款方式 × 要不要滿贈」組合有沒有開放：一般商品都要查得到已啟用的匯率
                        // （滿贈系列商品、獨立網頁專用價商品不套匯率，不受影響）
                        const comboOpen = (pay: string, gift: boolean) =>
                          entries.every((e, i) => groupItemsAreGift[i] || itemRateInfo(e.planId, e, pay, gift).enabled);
                        const bankDisabled = !comboOpen("匯款", checkoutWantsGift);
                        const rawPayment = checkoutPayment;
                        let payment = rawPayment;
                        if (payment === "取付" && codDisabled) payment = "匯款";
                        if (payment === "匯款" && bankDisabled && !codDisabled) payment = "取付";
                        const wantsGift = checkoutWantsGift;
                        // 換成另一種滿贈選擇時，這個付款方式有沒有開放；沒開放就不讓顧客切換
                        const giftToggleDisabled = hasRegularItems && !comboOpen(payment, !wantsGift);
                        // 目前選的組合沒開放：不能用原價當台幣顯示（會變成1:1），金額改顯示「—」並擋住送出
                        const comboUnavailable = hasRegularItems && !comboOpen(payment, wantsGift);
                        const groupTotal = entries.reduce((s, e) => s + itemAmount(e.planId, e, payment, wantsGift), 0);
                        checkoutView.total = groupTotal;
                        checkoutView.unavailable = comboUnavailable;
                        checkoutView.payment = payment;
                        const quota = checkoutGiftQuota;
                        const giftLoading = checkoutGiftLoading;
                        const picks = checkoutGiftPicks;
                        const pickedTotal = Object.values(picks).reduce((s, n) => s + n, 0);

                        // 依匯率分組：同一個分組裡，可能有商品用不同匯率（滿減v / 一般），分開顯示原幣小計+換算後小計。
                        // 「贈品/滿贈」系列賣出的商品不套匯率，另外累加成一筆直接台幣小計，不歸進任何匯率分組。
                        const rateGroups = new Map<string, { rate: number; original: number; twd: number; hasDiscountFlag: boolean }>();
                        let giftConversionTotal = 0;
                        // 明細也要跟左邊的商品區塊一樣分三區：可拆單、單價超上限、滿贈系列
                        const overCapIdsForDetail = new Set(quota?.overCapProductIds || []);
                        const productIdOf = (e: GlobalCartEntry) =>
                          (cartPlanStatus[e.planId]?.products || []).find((p) => p.name === e.productName && p.style === e.style)?.id || "";
                        const overCapRateGroups = new Map<string, { rate: number; original: number; twd: number; hasDiscountFlag: boolean }>();
                        entries.forEach((e) => {
                          if (isAltSite && hasAltSitePrice(e)) {
                            giftConversionTotal += itemAmount(e.planId, e, payment, wantsGift);
                            return;
                          }
                          if (isGiftConversionItem(e.planId, e)) {
                            giftConversionTotal += itemAmount(e.planId, e, payment, wantsGift);
                            return;
                          }
                          const info = itemRateInfo(e.planId, e, payment, wantsGift);
                          const key = info.rate == null ? "unavailable" : `${info.rate}|${info.hasDiscountFlag}`;
                          const original = e.qty * e.price;
                          const twd = itemAmount(e.planId, e, payment, wantsGift);
                          // 單價超過滿贈上限的商品，明細也要獨立一區顯示
                          const target = (wantsGift && overCapIdsForDetail.has(productIdOf(e))) ? overCapRateGroups : rateGroups;
                          if (!target.has(key)) target.set(key, { rate: info.rate ?? 0, original: 0, twd: 0, hasDiscountFlag: info.hasDiscountFlag });
                          const g = target.get(key)!;
                          g.original += original;
                          g.twd += twd;
                        });

                        function adjustGiftPick(styleId: string, delta: number, max: number) {
                          setCheckoutGiftPicks((cur) => {
                            const otherTotal = Object.entries(cur).filter(([k]) => k !== styleId).reduce((s, [, v]) => s + v, 0);
                            const next = Math.max(0, Math.min(max, (cur[styleId] || 0) + delta, (quota?.quota ?? 0) - otherTotal));
                            const nextPicks = { ...cur, [styleId]: next };
                            // 2.7節：選了之後其他款式能拿多少會跟著變，立刻用新的已選內容重新試算
                            fetchCheckoutGiftQuota(entries, nextPicks);
                            return nextPicks;
                          });
                        }

                        return (
                          <div key="checkout-all" className="cart-group" style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
                            <div style={{ flex: "1.4 1 280px", minWidth: 0 }}>
                              {(() => {
                                // 勾選要滿贈時，把商品分兩區顯示：可拆單的、以及單價已超過廠商上限的
                                // （後者每件各自一張採購單，滿贈各自計算後加總，不跟別人湊組）
                                const overCapIds = new Set(quota?.overCapProductIds || []);
                                const idOf = (e: GlobalCartEntry) =>
                                  (cartPlanStatus[e.planId]?.products || []).find((p) => p.name === e.productName && p.style === e.style)?.id || "";
                                const overCapEntries = wantsGift ? entries.filter((e) => overCapIds.has(idOf(e))) : [];
                                const normalEntries = wantsGift ? entries.filter((e) => !overCapIds.has(idOf(e))) : entries;

                                function renderEntry(e: GlobalCartEntry) {
                                const singleCap = singleItemGiftCapLocal(e);
                                const isGiftConv = isGiftConversionItem(e.planId, e);
                                const useAltPrice = isAltSite && hasAltSitePrice(e);
                                const currencySymbol = (isGiftConv || useAltPrice) ? "NT$" : "￥";
                                const displayUnitPrice = useAltPrice ? (altSitePriceFor(e, payment === "取付" ? "取付" : "匯款") ?? 0) : e.price;
                                return (
                                  <div key={`${e.productName}||${e.style}`} style={{ padding: "10px 0", borderBottom: "1px dashed var(--line)" }}>
                                    <div className="cart-item-row" style={{ padding: 0, border: "none" }}>
                                      <div className="cart-item-left">
                                        {e.imageUrl ? <img src={sizedImageUrl(e.imageUrl, "thumb")} alt={e.productName} className="cart-item-img" loading="lazy" decoding="async" /> : <div className="cart-item-img cart-item-img-empty" />}
                                        <div style={{ minWidth: 0 }}>
                                          {/* 手機版名稱太長時用「…」，數量一定顯示 */}
                                          <div className="co-name-row">
                                            <span className="co-name">{e.productName}{e.style ? `（${e.style}）` : ""}</span>
                                            <span className="co-qty"> x{e.qty}</span>
                                          </div>
                                          {(cartPlanStatus[e.planId]?.products.find((p) => p.name === e.productName && p.style === e.style)?.hasDiscountFlag) && (
                                            <span style={{ display: "inline-block", fontSize: 11, color: "#6B4E8E", background: "#ECE6F2", padding: "2px 10px", borderRadius: 999, marginTop: 2 }}>滿減商品</span>
                                          )}
                                          <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>{currencySymbol}{currencySymbol === "￥" ? fmtOriginal(displayUnitPrice) : fmt(displayUnitPrice)} ／件</div>
                                        </div>
                                      </div>
                                      <span className="cart-item-price">{currencySymbol}{currencySymbol === "￥" ? fmtOriginal(e.qty * displayUnitPrice) : fmt(e.qty * displayUnitPrice)}</span>
                                    </div>
                                    {singleCap != null && (
                                      <div style={{ fontSize: 12, color: "#993C1D", marginTop: 4 }}>
                                        此商品已達單筆訂單滿贈上限，最多可選擇 {singleCap} 個滿贈
                                      </div>
                                    )}
                                  </div>
                                );
                                }

                                // 滿贈系列商品（店家拿贈品出來賣的）本來就不參與滿贈計算，一律獨立成一區
                                const giftSeriesEntries = normalEntries.filter((e) => isGiftConversionItem(e.planId, e));
                                const splittableEntries = normalEntries.filter((e) => !isGiftConversionItem(e.planId, e));
                                const sectionTitle = (text: string, first: boolean) => (
                                  <div style={{ fontSize: 12, fontWeight: 600, color: "var(--primary)", margin: first ? "0 0 6px" : "14px 0 6px", paddingBottom: 4, borderBottom: "1px dashed var(--line)" }}>
                                    {text}
                                  </div>
                                );

                                return (
                                  <>
                                    {splittableEntries.length > 0 && (
                                      <>
                                        {wantsGift && sectionTitle("可拆單商品", true)}
                                        {splittableEntries.map(renderEntry)}
                                      </>
                                    )}
                                    {overCapEntries.length > 0 && (
                                      <>
                                        {sectionTitle("單價已達滿贈上限的商品（每件各自計算滿贈）", splittableEntries.length === 0)}
                                        {overCapEntries.map(renderEntry)}
                                      </>
                                    )}
                                    {giftSeriesEntries.length > 0 && (
                                      <>
                                        {sectionTitle("贈品／滿贈系列商品", splittableEntries.length === 0 && overCapEntries.length === 0)}
                                        {giftSeriesEntries.map(renderEntry)}
                                      </>
                                    )}
                                  </>
                                );
                              })()}
                            </div>

                            <div style={{ flex: "1 1 260px", minWidth: 0, background: "var(--card-bg, #fff)", border: "1px solid var(--line)", borderRadius: 10, padding: 14 }}>
                              <div style={{ fontWeight: 600, marginBottom: 10 }}>結帳明細</div>

                              <div className="id-label" style={{ marginBottom: 6 }}>這個系列的交易方式</div>
                              <div className="source-btns">
                                {/* 取付不可用時按鈕還是顯示，只是反灰 */}
                                {["匯款", "取付"].map((p) => (
                                  <button
                                    key={p}
                                    className={`src-btn ${payment === p ? "active" : ""}`}
                                    disabled={(p === "取付" && codDisabled) || (p === "匯款" && bankDisabled)}
                                    onClick={() => {
                                      setCheckoutPayment(p);
                                      setCheckoutError("");
                                    }}
                                  >
                                    {paymentLabel(p)}
                                  </button>
                                ))}
                              </div>
                              {codDisabled && (
                                <div style={{ color: "#B3261E", fontSize: 12, marginTop: 6 }}>
                                  {(() => {
                                    // 單人額度顯示的是「上限」；檔期額度是店家內部設定，不給顧客看金額
                                    if (!codRateEnabled) return "目前這個商品組合不開放取付，請改用匯款/無卡";
                                    if (!perUserGiftEnough) return `滿贈系列商品金額已超過滿贈取付額度 NT$${fmt(Number(perUserGiftCap))}，無法使用取付`;
                                    if (!perUserEnough) return `金額已超過取付額度 NT$${fmt(Number(perUserCap))}，無法使用取付`;
                                    if (hasGiftItems && !campaignGiftCodEnough) return "目前檔期滿贈系列商品取付名額不足，請改用匯款/無卡";
                                    return "目前檔期取付名額不足，請改用匯款/無卡";
                                  })()}
                                </div>
                              )}
                              {bankDisabled && !codDisabled && (
                                <div style={{ color: "#B3261E", fontSize: 12, marginTop: 6 }}>目前這個商品組合不開放匯款/無卡，請改用取付</div>
                              )}

                              <div style={{ marginTop: 12 }}>
                                {(() => {
                                  const allGiftConv = entries.length > 0 && entries.every((e) => isGiftConversionItem(e.planId, e));
                                  if (allGiftConv) return null;
                                  return (
                                    <>
                                      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14 }}>
                                        <input
                                          type="checkbox"
                                          checked={wantsGift}
                                          disabled={giftToggleDisabled}
                                          onChange={(e2) => { setCheckoutWantsGift(e2.target.checked); if (e2.target.checked) fetchCheckoutGiftQuota(entries, checkoutGiftPicks); }}
                                        />
                                        要滿贈
                                      </label>
                                      {giftToggleDisabled && (
                                        <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4 }}>
                                          {wantsGift ? `${paymentLabel(payment)}目前必須選擇滿贈` : `${paymentLabel(payment)}目前不開放滿贈`}
                                        </div>
                                      )}
                                      {wantsGift && giftLoading && !quota && (
                                  <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 8 }}>正在計算可選數量…</div>
                                )}
                                {wantsGift && quota && (
                                  <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 12, marginTop: 8, opacity: giftLoading ? 0.55 : 1, transition: "opacity .15s" }}>
                                    <div style={{ fontSize: 13, color: pickedTotal < quota.quota ? "#B3261E" : "var(--muted)", marginBottom: 8 }}>
                                      可選 {pickedTotal} / {quota.quota} 個{pickedTotal < quota.quota && "（要選滿才能送出）"}
                                    </div>
                                    {quota.styleLimits.map((s) => {
                                      const picked = picks[s.giftStyleId] || 0;
                                      const atStyleMax = s.max > 0 && picked >= s.max;
                                      const quotaUsedUp = pickedTotal >= quota.quota;
                                      return (
                                        <div key={s.giftStyleId} style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 10, gap: 8 }}>
                                          <span style={{ display: "flex", alignItems: "flex-start", gap: 8, flex: "1 1 auto", minWidth: 0 }}>
                                            {s.imageUrl && <img src={sizedImageUrl(s.imageUrl, "thumb")} alt="" loading="lazy" decoding="async" style={{ width: 32, height: 32, objectFit: "cover", borderRadius: 5, flexShrink: 0 }} />}
                                            <span style={{ minWidth: 0 }}>
                                              <span style={{ fontSize: 13, display: "block", wordBreak: "break-word" }}>{s.styleName}</span>
                                              {(() => {
                                                // 提示文字放名稱下方獨立一行，每一列結構才會一致（放後面會讓每行長度參差不齊）
                                                let hint = "";
                                                if (s.unlocked === false) hint = "金額未達門檻";
                                                else if (s.max === 0) hint = "可選額度已用完";
                                                else if (quotaUsedUp && picked < s.max) hint = "可選總數已滿";
                                                else if (atStyleMax) hint = `已達這款上限 ${s.max}`;
                                                return hint ? (
                                                  <span style={{ fontSize: 11, color: "var(--muted)", display: "block", marginTop: 2 }}>{hint}</span>
                                                ) : null;
                                              })()}
                                            </span>
                                          </span>
                                          <div className="stepper" style={{ flexShrink: 0 }}>
                                            <button className="step-btn" disabled={giftLoading || picked <= 0} onClick={() => adjustGiftPick(s.giftStyleId, -1, s.max)}>－</button>
                                            <input className="qty" value={picked} readOnly />
                                            <button className="step-btn" disabled={giftLoading || picked >= s.max || quotaUsedUp} onClick={() => adjustGiftPick(s.giftStyleId, 1, s.max)}>＋</button>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                                    </>
                                  );
                                })()}
                              </div>

                              <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line)" }}>
                                {(() => {
                                  const renderRateGroups = (groups: typeof rateGroups) =>
                                    Array.from(groups.entries()).map(([key, g]) => (
                                      <div key={key} style={{ marginBottom: 10 }}>
                                        <div style={{ fontSize: 12, color: "#33415C", marginBottom: 4 }}>
                                          {key === "unavailable" ? "此組合目前未開放" : `${g.hasDiscountFlag ? "滿減商品" : "一般商品"} × 匯率 ${g.rate}`}
                                        </div>
                                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                                          <span>￥{fmtOriginal(g.original)}</span>
                                          <span style={{ fontWeight: 600 }}>{key === "unavailable" ? "—" : `NT$ ${fmt(g.twd)}`}</span>
                                        </div>
                                      </div>
                                    ));
                                  const detailTitle = (text: string) => (
                                    <div style={{ fontSize: 11, fontWeight: 600, color: "var(--muted)", margin: "0 0 6px" }}>{text}</div>
                                  );
                                  // 只要明細裡同時存在多個類別，就要標示每一區是什麼，跟有沒有勾選滿贈無關
                                  // （滿贈系列商品是獨立的商品類別，不標的話顧客看不懂那筆金額是什麼）
                                  const sectionCount = (rateGroups.size > 0 ? 1 : 0) + (overCapRateGroups.size > 0 ? 1 : 0) + (giftConversionTotal > 0 ? 1 : 0);
                                  const showTitles = sectionCount > 1;
                                  return (
                                    <>
                                      {rateGroups.size > 0 && (
                                        <>
                                          {showTitles && detailTitle("可拆單商品")}
                                          {renderRateGroups(rateGroups)}
                                        </>
                                      )}
                                      {overCapRateGroups.size > 0 && (
                                        <>
                                          {detailTitle("單價已達滿贈上限的商品")}
                                          {renderRateGroups(overCapRateGroups)}
                                        </>
                                      )}
                                      {giftConversionTotal > 0 && (
                                        <div style={{ marginBottom: 10 }}>
                                          {showTitles && detailTitle("贈品／滿贈系列商品")}
                                          <div style={{ display: "flex", justifyContent: "flex-end", fontSize: 13 }}>
                                            <span style={{ fontWeight: 600 }}>NT$ {fmt(giftConversionTotal)}</span>
                                          </div>
                                        </div>
                                      )}
                                    </>
                                  );
                                })()}
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 8 }}>
                                  <span style={{ fontSize: 13, color: "var(--muted)" }}>小計</span>
                                  <span style={{ fontWeight: 700, fontSize: 16 }}>{comboUnavailable ? "—" : `NT$ ${fmt(groupTotal)}`}</span>
                                </div>
                                {comboUnavailable && (
                                  <div style={{ color: "#B3261E", fontSize: 12, marginTop: 6 }}>
                                    目前不開放「{paymentLabel(payment)}＋{wantsGift ? "要滿贈" : "不要滿贈"}」，請改選其他方式
                                  </div>
                                )}
                                {checkoutError && (
                                  <div style={{ color: "#B3261E", fontSize: 12, marginTop: 6 }}>{checkoutError}</div>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}

                      <div className="cart-checkout-bar">
                        <span style={{ fontWeight: 600 }}>總計 {checkoutView.unavailable ? "—" : `NT$ ${fmt(checkoutView.total)}`}</span>
                        <button className="btn" disabled={submittingCheckout || giftNotFull || checkoutView.unavailable} onClick={() => submitCheckout(checkoutView.payment)} title={giftNotFull ? "滿贈可選數量還沒選滿" : undefined}>
                          {submittingCheckout ? "送出中…" : checkoutView.unavailable ? "此組合未開放" : giftNotFull ? "滿贈還沒選滿" : "確認送出訂單"}
                        </button>
                      </div>
                    </>
                  );
                })()}
              </div>
            )}

            {view === "account" && identity && (
              <div>
                <h2 className="section-title">編輯會員資料</h2>
                <div className="auth-card" style={{ marginTop: 0 }}>
                  <div className="id-row"><span className="id-label">帳號</span><span>{identity.username}</span></div>
                  <div className="id-row"><span className="id-label">會員名稱</span><span>{identity.displayName || "（尚未設定）"}</span></div>
                  <div className="id-row"><span className="id-label">個人頁</span><span style={{ wordBreak: "break-all" }}>{identity.profileUrl}</span></div>
                  {identity.pendingProfileUrl && (
                    <div className="id-row">
                      <span className="id-label">審核中</span>
                      <span style={{ wordBreak: "break-all", color: "#B08E5A", fontSize: 13 }}>
                        {identity.pendingProfileUrl}（等待最高管理者審核）
                      </span>
                    </div>
                  )}
                  <div className="id-row">
                    <span className="id-label">Email</span>
                    <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {identity.email}
                      <span style={{ fontSize: 12, color: identity.emailVerified ? "#27500A" : "#B08E5A" }}>
                        {identity.emailVerified ? "（已驗證）" : "（尚未驗證）"}
                      </span>
                      {!identity.emailVerified && (
                        <button className="btn small secondary" onClick={resendMemberVerification} disabled={accountProfileSaving}>
                          {accountProfileSaving ? "寄送中…" : "驗證信箱"}
                        </button>
                      )}
                    </span>
                  </div>
                </div>

                <div className="auth-card">
                  <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>修改會員名稱</h3>
                  <p style={{ fontSize: 12, color: "#8A8779", margin: "0 0 8px" }}>出貨開賣貨便時顯示的名稱，1～{DISPLAY_NAME_MAX} 個字，不能和其他會員重複。</p>
                  <div className="id-row">
                    <span className="id-label">新會員名稱</span>
                    <input type="text" value={accountDisplayNameInput} onChange={(e) => { setAccountDisplayNameInput(e.target.value); setAccountDisplayNameMsg(""); }} placeholder={identity.displayName || "輸入會員名稱"} maxLength={40} />
                  </div>
                  <div className="auth-msg">{accountDisplayNameMsg}</div>
                  <button
                    className="btn"
                    disabled={savingDisplayName}
                    onClick={async () => {
                      const err = await saveDisplayName(accountDisplayNameInput);
                      if (err) return setAccountDisplayNameMsg(err);
                      setAccountDisplayNameInput("");
                      setAccountDisplayNameMsg("會員名稱已更新");
                    }}
                  >
                    {savingDisplayName ? "儲存中…" : "更新"}
                  </button>
                </div>
                <div className="auth-card">
                  <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>修改信箱／個人頁網址</h3>
                  <div className="id-row">
                    <span className="id-label">新 Email</span>
                    <input type="text" value={accountNewEmail} onChange={(e) => setAccountNewEmail(e.target.value)} placeholder="留空表示不更改" />
                  </div>
                  <div className="id-row">
                    <span className="id-label">新個人頁</span>
                    <input type="text" value={accountNewProfileUrl} onChange={(e) => setAccountNewProfileUrl(e.target.value)} placeholder="留空表示不更改，送出後需等管理者審核才會生效" />
                  </div>
                  <div className="id-row">
                    <span className="id-label">目前密碼</span>
                    <input type="password" value={accountCurrentPw} onChange={(e) => setAccountCurrentPw(e.target.value)} placeholder="驗證身分用" />
                  </div>
                  <div className="auth-msg">{accountProfileMsg}</div>
                  <button className="btn" onClick={updateAccountProfile} disabled={accountProfileSaving}>{accountProfileSaving ? "儲存中…" : "更新"}</button>
                </div>

                <div className="auth-card">
                  <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>修改密碼</h3>
                  <div className="id-row">
                    <span className="id-label">目前密碼</span>
                    <input type="password" value={accountPasswordSectionPw} onChange={(e) => setAccountPasswordSectionPw(e.target.value)} />
                  </div>
                  <div className="id-row">
                    <span className="id-label">新密碼</span>
                    <input type="password" value={accountNewPw} onChange={(e) => setAccountNewPw(e.target.value)} />
                  </div>
                  <div className="id-row">
                    <span className="id-label">確認新密碼</span>
                    <input type="password" value={accountConfirmPw} onChange={(e) => setAccountConfirmPw(e.target.value)} />
                  </div>
                  <div className="auth-msg">{accountMsg}</div>
                  <button className="btn" onClick={changeAccountPassword} disabled={accountSaving}>{accountSaving ? "儲存中…" : "更新密碼"}</button>
                </div>

                <div className="auth-card">
                  <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>連結舊訂單資料</h3>
                  <p style={{ fontSize: 12, color: "#8A8779", margin: "0 0 8px" }}>
                    如果你以前用別的暱稱下過單、但一開始不小心直接註冊了新帳號，可以在這裡把舊訂單連結到現在這個帳號。
                  </p>

                  {linkStep === "input" && (
                    <>
                      <div className="id-row">
                        <span className="id-label">舊暱稱</span>
                        <input
                          type="text"
                          value={linkNickname}
                          onChange={(e) => setLinkNickname(e.target.value)}
                          onKeyDown={(e) => e.key === "Enter" && onLinkLookup()}
                          placeholder="請填寫 FB 暱稱"
                        />
                        <button className="btn small" onClick={onLinkLookup} disabled={linkSubmitting}>{linkSubmitting ? "查詢中…" : "查詢"}</button>
                      </div>
                      <div className="auth-msg">{linkMsg}</div>
                    </>
                  )}

                  {linkStep === "notfound" && (
                    <div>
                      <p style={{ color: "#6B6858", fontSize: 13, marginBottom: 10 }}>
                        在舊資料裡找不到符合「{linkNickname}」的紀錄。可以按下面的按鈕請管理者協助確認。
                      </p>
                      <div className="id-row">
                        <span className="id-label">補充說明</span>
                        <input type="text" value={linkContactNote} onChange={(e) => setLinkContactNote(e.target.value)} placeholder="選填，例如以前買過什麼" />
                      </div>
                      <div className="auth-msg">{linkMsg}</div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn small" onClick={onLinkClaimRequest} disabled={linkSubmitting}>{linkSubmitting ? "送出中…" : "請管理者協助確認"}</button>
                        <button className="src-btn" onClick={resetLinkFlow}>重新輸入</button>
                      </div>
                    </div>
                  )}

                  {linkStep === "requestSent" && (
                    <div>
                      <p style={{ color: "#6B6858", fontSize: 13 }}>已經送出，請等待管理者協助確認。</p>
                      <button className="btn small" onClick={resetLinkFlow}>回上一步</button>
                    </div>
                  )}

                  {linkStep === "confirm" && (
                    <div>
                      <p style={{ color: "#6B6858", fontSize: 13, marginBottom: 10 }}>
                        {linkCandidates.length > 1 ? "找到好幾筆符合的資料，請選出是你的那一筆：" : "找到符合的資料，這是你嗎？"}
                      </p>
                      {linkCandidates.map((c) => (
                        <label
                          key={c.id}
                          style={{
                            display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", marginBottom: 8,
                            border: `1px solid ${linkSelectedId === c.id ? "var(--primary)" : "var(--line)"}`,
                            borderRadius: 8, cursor: "pointer", background: linkSelectedId === c.id ? "#FDF6EC" : "transparent",
                          }}
                        >
                          <input type="radio" name="linkCandidate" checked={linkSelectedId === c.id} onChange={() => setLinkSelectedId(c.id)} />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13, color: "var(--muted)" }}>{c.nicknames.join(" / ") || "(無暱稱)"}</div>
                            <a href={c.profileUrl} target="_blank" rel="noreferrer" style={{ fontSize: 13, wordBreak: "break-all" }}>{c.profileUrl}</a>
                          </div>
                        </label>
                      ))}
                      <div className="auth-msg">{linkMsg}</div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn small" onClick={onLinkConfirm} disabled={!linkSelectedId || linkSubmitting}>{linkSubmitting ? "連結中…" : "是我，連結到這個帳號"}</button>
                        <button className="src-btn" onClick={resetLinkFlow}>不是我／重新輸入</button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </main>
        </div>
      )}

      <div className={`toast ${toast ? "show" : ""}`}>{toast}</div>

      {lightboxUrl && (
        <div className="lightbox show" onClick={() => setLightboxUrl(null)}>
          <span className="lightbox-close" onClick={() => setLightboxUrl(null)}>&times;</span>
          <img src={sizedImageUrl(lightboxUrl, "large")} className="lightbox-img" alt="放大檢視" onClick={(e) => e.stopPropagation()} />
        </div>
      )}

      {announcementModal && (
        <div className="announcement-modal-overlay" onClick={() => setAnnouncementModal(null)}>
          <div className="announcement-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="announcement-modal-head">
              <span className="announcement-modal-title">公告內容</span>
              <button className="announcement-modal-close" aria-label="關閉" onClick={() => setAnnouncementModal(null)}>
                <X size={18} />
              </button>
            </div>
            <div className="announcement-modal-date">{new Date(announcementModal.createdAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}</div>
            <div className="announcement-modal-content">{announcementModal.content}</div>
          </div>
        </div>
      )}

      {/* 登入中但還沒設定會員名稱：強制填寫，沒有關閉按鈕、點外面也關不掉，只能存好或登出 */}
      {identity && !identity.displayName && (
        <div className="announcement-modal-overlay" style={{ zIndex: 200 }}>
          <div className="announcement-modal-card" role="dialog" aria-modal="true" aria-labelledby="required-display-name-title">
            <div id="required-display-name-title" className="announcement-modal-title" style={{ marginBottom: 6 }}>請設定會員名稱</div>
            <p style={{ fontSize: 13, color: "#6B6858", margin: "0 0 12px", lineHeight: 1.6 }}>
              出貨時會用這個名稱開立賣貨便，設定後才能繼續使用。1～{DISPLAY_NAME_MAX} 個字，不能和其他會員重複。
            </p>
            <div className="id-row">
              <span className="id-label">會員名稱</span>
              <input
                type="text"
                value={requiredDisplayNameInput}
                maxLength={40}
                autoFocus
                onChange={(e) => { setRequiredDisplayNameInput(e.target.value); setRequiredDisplayNameMsg(""); }}
                onKeyDown={async (e) => {
                  if (e.key !== "Enter" || savingDisplayName) return;
                  const err = await saveDisplayName(requiredDisplayNameInput);
                  if (err) setRequiredDisplayNameMsg(err);
                  else setRequiredDisplayNameInput("");
                }}
              />
            </div>
            <div className="auth-msg">{requiredDisplayNameMsg}</div>
            <button
              className="btn"
              style={{ width: "100%" }}
              disabled={savingDisplayName}
              onClick={async () => {
                const err = await saveDisplayName(requiredDisplayNameInput);
                if (err) setRequiredDisplayNameMsg(err);
                else setRequiredDisplayNameInput("");
              }}
            >
              {savingDisplayName ? "儲存中…" : "儲存"}
            </button>
            <div style={{ textAlign: "center", marginTop: 10 }}>
              <a style={{ fontSize: 13, color: "var(--muted)", cursor: "pointer" }} onClick={() => { setRequiredDisplayNameInput(""); setRequiredDisplayNameMsg(""); logout(); }}>登出</a>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
