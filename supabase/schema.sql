-- 米舖訂購系統 — Supabase (PostgreSQL) schema
-- 在 Supabase 專案的 SQL Editor 貼上並執行一次即可建好所有資料表。

create extension if not exists "pgcrypto";

-- 一次性邀請碼（給 staff 等級用；owner 還是用固定的環境變數邀請碼，不受影響）
create table if not exists admin_invite_codes (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  used        boolean not null default false,
  used_by     text,
  created_at  timestamptz default now(),
  used_at     timestamptz
);

-- 管理者（後台帳號，跟 members 完全分開，互不影響）
-- role: 'owner'（最高權限，能碰會員相關工具）／'staff'（一般管理者，不能碰會員資料）
create table if not exists admins (
  id                    uuid primary key default gen_random_uuid(),
  username              text not null unique,
  email                 text unique,
  email_verified         boolean not null default false,
  password_hash         text not null,
  role                  text not null default 'staff' check (role in ('owner', 'staff')),
  verify_token          text,
  verify_token_expires  timestamptz,
  reset_token           text,
  reset_token_expires   timestamptz,
  created_at            timestamptz default now()
);

-- 分類（兩層：分類 > 子分類。子分類的 parent_id 指向上層分類；頂層分類 parent_id 為 null）
create table if not exists categories (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  parent_id     uuid references categories(id) on delete cascade,
  sort_order    int default 0,
  created_at    timestamptz default now()
);
alter table categories add column if not exists is_gift_category boolean not null default false; -- 是否為滿贈分類，勾選後底下新增系列時可選檔期自動建立滿贈系列/商品
create index if not exists idx_categories_parent on categories (parent_id);

-- 系列（原本「企劃清單」分頁，已改名為系列）
create table if not exists series (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,               -- 系列名稱
  image_url     text,                        -- 系列圖片
  visible_to    text[] default '{}',         -- 顯示對象，例如 {LINE,DC}；空陣列 = 全部看得到
  category_id   uuid references categories(id) on delete set null,  -- 歸屬的分類或子分類（可為任一層）
  promo_images  text[] default '{}',         -- 宣傳圖（可多張），顯示在商品頁最上方
  is_visible    boolean not null default true, -- 店家手動決定要不要顯示給顧客看，跟時間/檔期無關
  is_legacy_archive boolean not null default false, -- true＝舊資料匯入建立的封存系列（商品目錄不完整，前台不可點擊進入）
  sort_order    int default 0,
  created_at    timestamptz default now()
);
create index if not exists idx_series_category on series (category_id);

-- 系列可以同時掛在多個分類底下（例如某個系列既屬於「徽章」、又因為有新品而放進「新品」）。
-- series.category_id 保留當作「主分類」，麵包屑在沒有來源資訊時會用它。
create table if not exists series_categories (
  series_id   uuid not null references series(id) on delete cascade,
  category_id uuid not null references categories(id) on delete cascade,
  primary key (series_id, category_id)
);
create index if not exists idx_series_categories_category on series_categories (category_id);

-- 把現有的 series.category_id 搬進關聯表，既有設定不會消失。
-- 每次跑 schema 都會執行，所以之前漏掉沒寫關聯表的系列（例如商品批次匯入自動建立的）
-- 也會在這裡自動補上，前台才看得到。
insert into series_categories (series_id, category_id)
select id, category_id from series where category_id is not null
on conflict do nothing;

-- 商品（原本每個系列分頁裡的價目表）
create table if not exists products (
  id            uuid primary key default gen_random_uuid(),
  series_id       uuid not null references series(id) on delete cascade,
  name          text not null,
  style         text default '',
  price         numeric not null default 0,
  image_url     text,
  sort_order    int default 0
);

-- 會員（統一帳號系統，不分 LINE/Discord/FB，一組帳號密碼登入）
create table if not exists members (
  id                    uuid primary key default gen_random_uuid(),
  username              text not null,
  password_hash         text not null,               -- bcrypt
  profile_url           text not null,               -- 個人頁網址（例如 FB 個人首頁）
  profile_url_norm      text not null,                -- 正規化後的網址，避免同一人重複註冊
  email                 text not null,
  email_verified        boolean not null default false,
  verify_token          text,
  verify_token_expires  timestamptz,
  reset_token           text,
  reset_token_expires   timestamptz,
  pending_profile_url      text,          -- 使用者申請修改個人頁網址，要等最高管理者審核通過才會生效
  pending_profile_url_norm text,
  discord_username      text,          -- Discord 帳號名稱（喊單 Bot 綁定用）
  discord_user_id       text,          -- Discord 使用者ID（喊單 Bot 綁定用）
  created_at            timestamptz default now()
);
create unique index if not exists idx_members_username on members (lower(username));
create unique index if not exists idx_members_email on members (lower(email));
create unique index if not exists idx_members_profile_url_norm on members (profile_url_norm);
create index if not exists idx_members_discord_user_id on members (discord_user_id);
-- 會員名稱：匯出賣貨便時顯示的名稱，1~20 個字、不分大小寫不能重複（舊會員是空的，登入後會被要求填寫）
alter table members add column if not exists display_name text;
-- 商品（款式）缺貨：前台照樣顯示但不能加入購物車、不能下單；不刪除商品，已下單的出貨運費照常計算
alter table products add column if not exists is_sold_out boolean not null default false;
create unique index if not exists idx_members_display_name on members (lower(display_name)) where display_name is not null;

-- 收藏清單（會員收藏的系列）
create table if not exists favorites (
  id          uuid primary key default gen_random_uuid(),
  member_id   uuid not null references members(id) on delete cascade,
  series_id     uuid not null references series(id) on delete cascade,
  created_at  timestamptz default now(),
  unique (member_id, series_id)
);
create index if not exists idx_favorites_member on favorites (member_id);

-- 訂單（一張訂單一筆，品項另外存 order_items）
create table if not exists orders (
  id                 uuid primary key default gen_random_uuid(),
  order_no           text not null unique,
  series_id            uuid references series(id) on delete set null,  -- 系列被刪除後，訂單仍然保留（只是不再連到那筆系列）
  series_name_snapshot text,                      -- 下單當下的系列名稱快照，不會因系列被刪而遺失
  username           text not null,               -- 下單當時的帳號
  profile_url        text not null,               -- 下單當時的個人頁網址快照
  payment            text not null,               -- 匯款 / 取付
  paid_status        text default '',             -- 空 / 已付款 等
  paid_amount        numeric default 0,           -- 已收金額（管理者在後台填寫，會同步顯示在會員的訂單頁面，也會同步到 Google Sheet 的付款狀態欄）
  cancel_requested_at timestamptz,                 -- 使用者申請取消訂單的時間，要等最高管理者審核（核准＝刪除、拒絕＝清空這個欄位）
  legacy_identity_id uuid,                         -- 舊資料匯入：對應到 legacy_identities 的身份（沒有特別建外鍵，靠程式端維護）
  legacy_unmatched   boolean not null default false, -- 舊資料匯入時對不到身份名冊，需要後台手動指定擁有者
  legacy_source_ref  text,                           -- 舊資料匯入的來源識別碼，防止重複匯入同一筆訂單
  created_at         timestamptz default now(),
  updated_at         timestamptz default now()
);
create index if not exists idx_orders_series on orders (series_id);
create index if not exists idx_orders_username on orders (lower(username));

create table if not exists order_items (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references orders(id) on delete cascade,
  product_name  text not null,
  style         text default '',
  qty           int not null,
  unit_price    numeric not null,
  subtotal      numeric not null,
  image_url     text
);
create index if not exists idx_order_items_order on order_items (order_id);
-- 這三個欄位是後來才加的，如果表在更早版本就已經建立過，
-- create table if not exists 不會補上新欄位，這裡明確用 alter table 補齊
alter table order_items add column if not exists unit_price_original numeric; -- 原幣（人民幣）單價快照
alter table order_items add column if not exists fx_rate numeric; -- 下單當下套用的匯率快照
alter table order_items add column if not exists has_discount_flag_snapshot boolean; -- 下單當下這個商品是否標記滿減(v)
-- 一次結帳只產生一張訂單（滿贈要跨系列合併計算，不能再依系列拆單），
-- 所以「這個品項屬於哪個系列」改記在品項層級，orders.series_id 只在單一系列訂單時填寫
alter table order_items add column if not exists series_id uuid references series(id) on delete set null;
alter table order_items add column if not exists series_name_snapshot text;

-- updated_at 自動更新
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_orders_updated_at on orders;
create trigger trg_orders_updated_at before update on orders
  for each row execute function set_updated_at();

-- 商品圖片儲存空間（公開讀取，只有後台用 service role 金鑰才能上傳）
insert into storage.buckets (id, name, public)
values ('product-images', 'product-images', true)
on conflict (id) do nothing;

-- ============================================================
-- 舊會員身份整合：身份名冊（跨平台暱稱對照）+ 待處理請求
-- ============================================================

create table if not exists legacy_identities (
  id                    uuid primary key default gen_random_uuid(),
  fb_profile_url        text not null,
  fb_profile_url_norm   text,                     -- 正規化過的網址，用來判斷是不是同一個人，防止重複匯入
  fb_nickname           text,
  claimed_by_member_id  uuid references members(id) on delete set null,
  claimed_at            timestamptz,
  created_at            timestamptz not null default now()
);
create index if not exists idx_legacy_identities_fb_nick on legacy_identities (lower(fb_nickname));
create unique index if not exists idx_legacy_identities_fb_profile_url_norm on legacy_identities (fb_profile_url_norm) where fb_profile_url_norm is not null;
create index if not exists idx_legacy_identities_claimed_by on legacy_identities (claimed_by_member_id);

create table if not exists legacy_claim_requests (
  id                    uuid primary key default gen_random_uuid(),
  input_nickname        text not null,
  contact_note          text,
  status                text not null default 'pending' check (status in ('pending', 'resolved', 'rejected')),
  resolved_identity_id  uuid references legacy_identities(id) on delete set null,
  admin_note            text,
  created_at            timestamptz not null default now(),
  resolved_at           timestamptz
);
create index if not exists idx_legacy_claim_requests_status on legacy_claim_requests (status);

alter table orders add column if not exists legacy_identity_id uuid;
create index if not exists idx_orders_legacy_identity on orders (legacy_identity_id);
create unique index if not exists idx_orders_legacy_source_ref on orders (legacy_source_ref) where legacy_source_ref is not null;

-- 公告：可發佈多條，保留歷史紀錄
create table if not exists announcements (
  id          uuid primary key default gen_random_uuid(),
  content     text not null,
  created_at  timestamptz not null default now()
);
create index if not exists idx_announcements_created_at on announcements (created_at desc);

-- 網站設定（key-value），第一個用途是結帳頁的說明欄
create table if not exists site_settings (
  key         text primary key,
  value       text,
  updated_at  timestamptz not null default now()
);

-- ============================================================
-- 檔期（Campaign）— 規格書 2.4~2.7 節，全新概念，跟系列(series)無關
-- 純粹是時間窗口：開放時間內可下單，時間外僅能瀏覽，跟商品/系列完全沒有關聯
-- ============================================================

create table if not exists campaigns (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  opens_at      timestamptz not null,
  closes_at     timestamptz not null,

  -- 2.4節：取付檔期總上限（可留空=不限），已用金額由系統自動累計，不是店家手動輸入
  cod_campaign_cap   numeric,
  cod_campaign_used  numeric not null default 0,
  -- 2.6節：8種交易組合，{匯款,取付} x {有滿減,無滿減} x {有滿贈,無滿贈}，各自可開關+各自匯率
  txn_bank_discount_gift_enabled      boolean not null default true,
  txn_bank_discount_gift_rate         numeric,
  txn_bank_discount_nogift_enabled    boolean not null default true,
  txn_bank_discount_nogift_rate       numeric,
  txn_bank_nodiscount_gift_enabled    boolean not null default true,
  txn_bank_nodiscount_gift_rate       numeric,
  txn_bank_nodiscount_nogift_enabled  boolean not null default true,
  txn_bank_nodiscount_nogift_rate     numeric,
  txn_cod_discount_gift_enabled       boolean not null default true,
  txn_cod_discount_gift_rate          numeric,
  txn_cod_discount_nogift_enabled     boolean not null default true,
  txn_cod_discount_nogift_rate        numeric,
  txn_cod_nodiscount_gift_enabled     boolean not null default true,
  txn_cod_nodiscount_gift_rate        numeric,
  txn_cod_nodiscount_nogift_enabled   boolean not null default true,
  txn_cod_nodiscount_nogift_rate      numeric,

  -- 2.7節：滿贈基礎單位、廠商單張採購單贈品上限（跟第3節拆單工具共用同一份設定）
  gift_base_unit         numeric not null default 100,
  vendor_order_gift_cap  int,

  sort_order    int default 0,
  created_at    timestamptz default now(),
  updated_at    timestamptz default now()
);

-- 滿贈款式登記（2.7節，綁在特定檔期底下，一對多關係，獨立成表）
create table if not exists gift_styles (
  id                uuid primary key default gen_random_uuid(),
  campaign_id       uuid not null references campaigns(id) on delete cascade,
  style_name        text not null,
  threshold_amount  numeric not null,
  created_at        timestamptz default now()
);
-- image_url 是後來才加的欄位，如果表在更早版本就已經建立過，
-- create table if not exists 不會補上新欄位，這裡明確用 alter table 補齊
alter table gift_styles add column if not exists image_url text;
create index if not exists idx_gift_styles_campaign on gift_styles (campaign_id);

-- 2.4節：商品要加「是否開放取付」勾選欄位，預設打勾（開放）
alter table products add column if not exists cod_allowed boolean not null default true;
-- 2.6節：是否標記v(滿減)，決定結帳時套用8種匯率組合裡的哪一軌，不是給顧客看的折扣
alter table products add column if not exists has_discount_flag boolean not null default true;
-- 2.2/2.8節：每個款式各自的固定運費金額，CSV匯入時一併寫入，後台手動新增款式則需個別填寫
alter table products add column if not exists shipping_fee numeric not null default 0;
-- 自動建立滿贈商品時，直接記錄這個商品對應到哪一筆滿贈款式登記，拆單工具判斷「這個商品要不要算進採購需求」時依此欄位，不用回頭比對名稱/款式字串
alter table products add column if not exists linked_gift_style_id uuid references gift_styles(id) on delete set null;
-- 2.2節：商品本身另外有一張「封面圖」，跟每個款式各自的照片是分開的兩件事，
-- 封面圖用在商品格線卡片上，款式照片則用在點進商品後選款式時顯示。
-- 同一個「商品名稱」底下的所有款式列，共用同一張封面圖（因為封面圖是商品層級，不是款式層級）。
alter table products add column if not exists cover_image_url text;
-- 獨立網頁（/remit 之類的專用路徑）專用的兩種台幣價格：滿贈分類的商品在獨立網頁上，
-- 依顧客選擇匯款或取付顯示不同金額，跟主站顯示的 price 是三個各自獨立的價格。
-- 一般商品這兩欄留空，在獨立網頁上跟主站顯示完全一樣。
alter table products add column if not exists alt_site_bank_price numeric;
alter table products add column if not exists alt_site_cod_price numeric;

alter table campaigns disable row level security;
-- fulfillment_status 是後來才加的欄位，如果 campaigns 表在更早版本就已經建立過，
-- create table if not exists 不會補上新欄位，這裡明確用 alter table 補齊
alter table campaigns add column if not exists fulfillment_status text; -- 已購買/運輸中/已到貨/已開賣場，店家手動選的顯示標記，顯示在該檔期底下每張訂單上，跟通知信無關
-- 滿贈系列商品要有自己獨立的取付額度上限，跟一般商品的取付上限(cod_campaign_cap)分開累計，互不影響
alter table campaigns add column if not exists gift_cod_campaign_cap numeric;
-- 2.7節：顧客結帳當下還不知道這批貨之後會下到哪個平台，由店家指定「結帳頁的滿贈上限要依哪個平台的每款上限計算」
alter table campaigns add column if not exists checkout_gift_platform_id uuid;
-- 3.1節：拆單要讓「贈品數＋折扣金額」最大化，但折扣是人民幣、贈品估值是台幣售價，
-- 兩者要換算成同一幣值才能比較。店家在這裡填一個匯率當作拆單試算的基準。
alter table campaigns add column if not exists split_calc_fx_rate numeric;
-- 成本表：這個檔期的每公斤運費（台幣），乘上所有物流單號的重量加總就是這期的運費成本
alter table campaigns add column if not exists shipping_cost_per_kg numeric;
-- 單人取付上限：每個顧客在這個檔期的取付「總額」上限（同一個人買好幾次會累計）。
-- 跟檔期總上限一樣分兩組：一般商品、滿贈系列商品各自累計、互不影響。
alter table campaigns add column if not exists per_user_cod_cap numeric;
alter table campaigns add column if not exists per_user_gift_cod_cap numeric;
alter table campaigns add column if not exists gift_cod_campaign_used numeric not null default 0;

alter table gift_styles disable row level security;

-- 完全移除系列層級的取付上限機制（改用檔期層級的 campaigns.cod_campaign_cap，見2.4節）
-- 註：新版 series 表定義本來就沒有 cod_limit 這個欄位，這裡不需要再額外執行任何清理

-- 2.5節：訂單記錄下單當下屬於哪個檔期；2.7節：是否選滿贈、選了哪些款式各幾個
alter table orders add column if not exists campaign_id uuid references campaigns(id) on delete set null;
alter table orders add column if not exists wants_gift boolean not null default true;

create table if not exists order_gift_selections (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references orders(id) on delete cascade,
  gift_style_id uuid references gift_styles(id) on delete set null,
  style_name_snapshot text, -- 款式被刪除後，訂單仍保留當初選的名稱
  qty           int not null,
  created_at    timestamptz default now()
);
-- image_url_snapshot 是後來才加的欄位，如果這張表在更早版本就已經建立過，
-- create table if not exists 不會補上新欄位，這裡明確用 alter table 補齊
alter table order_gift_selections add column if not exists image_url_snapshot text;
create index if not exists idx_order_gift_selections_order on order_gift_selections (order_id);
alter table order_gift_selections disable row level security;

-- ============================================================
-- 第3節：內部工具 — 廠商採購拆單最佳化
-- 3.2節：廠商規則設定，每個檔期各自一份
-- ============================================================

-- 折扣門檻表：純粹「採購單金額(人民幣) → 折扣多少錢」，跟滿贈完全無關，三平台共用同一份
create table if not exists vendor_discount_tiers (
  id                uuid primary key default gen_random_uuid(),
  campaign_id       uuid not null references campaigns(id) on delete cascade,
  threshold_amount  numeric not null,  -- 採購單金額門檻，人民幣單位，例如 100/200/300/400
  discount_amount   numeric not null,  -- 對應的廠商折扣金額，人民幣單位，例如 15/30/50/65
  sort_order        int default 0,
  created_at        timestamptz default now()
);
create index if not exists idx_vendor_discount_tiers_campaign on vendor_discount_tiers (campaign_id);

-- 廠商採購平台：同一個檔期可以有好幾個平台（如A/B/C），各自的單筆採購單贈品總量上限不同
create table if not exists vendor_platforms (
  id                    uuid primary key default gen_random_uuid(),
  campaign_id           uuid not null references campaigns(id) on delete cascade,
  name                  text not null,
  order_gift_cap        int not null default 0, -- 這個平台每張採購單的贈品總量上限
  sort_order            int default 0, -- 店家自訂的優先順序：拆單決定新採購單送去哪個平台時，依此順序嘗試分配
  created_at            timestamptz default now()
);
create index if not exists idx_vendor_platforms_campaign on vendor_platforms (campaign_id);

-- 各平台對「滿贈款式登記」(gift_styles)裡每一個款式的上限（同一平台每個款式都填一樣的數字，等於「固定上限」）
create table if not exists vendor_platform_style_caps (
  id                uuid primary key default gen_random_uuid(),
  platform_id       uuid not null references vendor_platforms(id) on delete cascade,
  gift_style_id     uuid not null references gift_styles(id) on delete cascade,
  per_style_cap     int not null default 0,
  unique (platform_id, gift_style_id)
);
create index if not exists idx_vendor_platform_style_caps_platform on vendor_platform_style_caps (platform_id);

alter table vendor_discount_tiers disable row level security;
alter table vendor_platforms disable row level security;
alter table vendor_platform_style_caps disable row level security;

-- ============================================================
-- 3.3節：拆單主頁面 — 我方採購單
-- 這輪先做「店家手動建立採購單、指定平台、把商品品項分配進去、配置滿贈」這個核心工作流，
-- 自動最佳化建議演算法留待之後加強，這輪讓店家可以手動操作、且有正確的上限檢查
-- ============================================================

create table if not exists vendor_purchase_batches (
  id                uuid primary key default gen_random_uuid(),
  campaign_id       uuid not null references campaigns(id) on delete cascade,
  platform_id       uuid references vendor_platforms(id) on delete set null,
  label             text, -- 店家自訂標籤，方便辨識（留空則用建立順序編號顯示）
  extra_adjustment  numeric not null default 0, -- 3.2節「額外調整加總」，可正可負，直接影響實收金額
  created_at        timestamptz default now()
);
-- 額外調整支援連續輸入多筆數字（如 -20 -30），系統自動加總；這裡保留原始輸入文字方便店家之後回頭編輯
alter table vendor_purchase_batches add column if not exists extra_adjustment_text text;
create index if not exists idx_vendor_purchase_batches_campaign on vendor_purchase_batches (campaign_id);

-- 一張採購單裡的商品品項：對應某張顧客訂單裡的某個品項，可能只分配走其中一部分數量
-- （同一個 order_item 的其餘數量可能被分配進另一張採購單，因為拆分最小單位是「一件商品」）
create table if not exists vendor_purchase_batch_items (
  id              uuid primary key default gen_random_uuid(),
  batch_id        uuid not null references vendor_purchase_batches(id) on delete cascade,
  order_item_id   uuid not null references order_items(id) on delete cascade,
  qty             int not null,
  created_at      timestamptz default now()
);
create index if not exists idx_vendor_purchase_batch_items_batch on vendor_purchase_batch_items (batch_id);
create index if not exists idx_vendor_purchase_batch_items_order_item on vendor_purchase_batch_items (order_item_id);

-- 一張採購單配置了哪些滿贈款式、各自幾個（受平台的單筆總量上限＋各款式上限雙重限制）
create table if not exists vendor_purchase_batch_gifts (
  id              uuid primary key default gen_random_uuid(),
  batch_id        uuid not null references vendor_purchase_batches(id) on delete cascade,
  gift_style_id   uuid not null references gift_styles(id) on delete cascade,
  qty             int not null,
  created_at      timestamptz default now(),
  unique (batch_id, gift_style_id)
);
create index if not exists idx_vendor_purchase_batch_gifts_batch on vendor_purchase_batch_gifts (batch_id);

-- 額外採購紀錄（3.3節）：跟其他賣家/管道額外買到的現貨，用來抵掉贈品缺口，不強制走拆單
create table if not exists vendor_extra_purchases (
  id              uuid primary key default gen_random_uuid(),
  campaign_id     uuid not null references campaigns(id) on delete cascade,
  gift_style_id   uuid references gift_styles(id) on delete set null,
  qty             int not null,
  note            text,
  created_at      timestamptz default now()
);
-- 3.3節：額外採購表單需要能填「訂單編號（採購單號）」跟「小計」，並計入該次檔期的成本，這兩個是後來才加的欄位
alter table vendor_extra_purchases add column if not exists order_number text;
alter table vendor_extra_purchases add column if not exists subtotal numeric;
create index if not exists idx_vendor_extra_purchases_campaign on vendor_extra_purchases (campaign_id);

-- 額外採購比照一般採購單的結構：
--   額外採購單 ─┬─ 款式明細（一張單可以買好幾個款式，各自記數量與成本）
--               └─ 廠商訂單編號 → 物流單號 → 物流單裡的款式（數量、到貨勾選）
-- 到貨勾選在最底層，所以同一張物流單裝了不同款式，可以各自勾到貨。

-- 款式明細：一張額外採購單可以有好幾個款式
create table if not exists extra_purchase_items (
  id                 uuid primary key default gen_random_uuid(),
  extra_purchase_id  uuid not null references vendor_extra_purchases(id) on delete cascade,
  gift_style_id      uuid references gift_styles(id) on delete set null,
  qty                int not null,
  subtotal           numeric,
  created_at         timestamptz default now()
);
create index if not exists idx_extra_purchase_items_purchase on extra_purchase_items (extra_purchase_id);

create table if not exists extra_purchase_order_numbers (
  id                 uuid primary key default gen_random_uuid(),
  extra_purchase_id  uuid not null references vendor_extra_purchases(id) on delete cascade,
  order_number       text not null,
  created_at         timestamptz default now()
);
create index if not exists idx_extra_po_numbers_purchase on extra_purchase_order_numbers (extra_purchase_id);

create table if not exists extra_purchase_shipments (
  id               uuid primary key default gen_random_uuid(),
  order_number_id  uuid not null references extra_purchase_order_numbers(id) on delete cascade,
  tracking_number  text,
  weight_kg        numeric,
  created_at       timestamptz default now()
);
create index if not exists idx_extra_shipments_order_number on extra_purchase_shipments (order_number_id);
-- 舊版本把數量與到貨狀態放在物流單上（那時一張單只有一個款式），現在改放到下面的品項表
alter table extra_purchase_shipments add column if not exists qty int;
alter table extra_purchase_shipments add column if not exists arrived boolean;

-- 物流單裡裝了哪些款式、各幾個、到了沒（到貨勾選在這一層）
create table if not exists extra_purchase_shipment_items (
  id                      uuid primary key default gen_random_uuid(),
  shipment_id             uuid not null references extra_purchase_shipments(id) on delete cascade,
  extra_purchase_item_id  uuid not null references extra_purchase_items(id) on delete cascade,
  qty                     int not null,
  arrived                 boolean not null default false,
  created_at              timestamptz default now()
);
create index if not exists idx_extra_shipment_items_shipment on extra_purchase_shipment_items (shipment_id);

-- 舊資料搬移（只搬一次，重跑不會重複）
-- ① 原本「一筆額外採購＝一個款式」→ 轉成那張單底下的一筆款式明細
insert into extra_purchase_items (extra_purchase_id, gift_style_id, qty, subtotal)
select p.id, p.gift_style_id, p.qty, p.subtotal
from vendor_extra_purchases p
where p.gift_style_id is not null
  and not exists (select 1 from extra_purchase_items i where i.extra_purchase_id = p.id);

-- ② 原本填在單上的訂單編號 → 轉成訂單編號紀錄
insert into extra_purchase_order_numbers (extra_purchase_id, order_number)
select p.id, p.order_number
from vendor_extra_purchases p
where p.order_number is not null and p.order_number <> ''
  and not exists (select 1 from extra_purchase_order_numbers o where o.extra_purchase_id = p.id);

-- ③ 原本記在物流單上的數量／到貨狀態 → 轉成物流單品項（舊資料一張單只有一個款式，不會對錯）
insert into extra_purchase_shipment_items (shipment_id, extra_purchase_item_id, qty, arrived)
select s.id, i.id, coalesce(s.qty, 0), coalesce(s.arrived, false)
from extra_purchase_shipments s
join extra_purchase_order_numbers o on o.id = s.order_number_id
join extra_purchase_items i on i.extra_purchase_id = o.extra_purchase_id
where s.qty is not null
  and not exists (select 1 from extra_purchase_shipment_items si where si.shipment_id = s.id);

alter table vendor_purchase_batches disable row level security;
alter table vendor_purchase_batch_items disable row level security;
alter table vendor_purchase_batch_gifts disable row level security;
alter table vendor_extra_purchases disable row level security;

-- ============================================================
-- 2.8節：運費與出貨批次（以「訂單品項」為單位，非整張訂單）
-- 操作入口在顧客訂單畫面：店家勾選「已到貨」的品項 → 建立出貨批次 → 系統算出這批的運費加總
-- 同一張顧客訂單可能因為品項分批到貨，被拆進好幾個不同的出貨批次
-- ============================================================

create table if not exists shipping_batches (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid not null references orders(id) on delete cascade,
  customer_shipping_fee numeric not null default 0, -- 這批品項的商品固定運費加總（顧客要付的）
  internal_cost     numeric, -- 店家付給物流商的實際費用，純內部成本紀錄，不會轉嫁給顧客
  note              text,
  created_at        timestamptz default now()
);
create index if not exists idx_shipping_batches_order on shipping_batches (order_id);
-- 顧客已經在賣貨便下單了：每次都是整批重新匯出賣貨便，勾了的批次數量會填 0，避免重複下單
alter table shipping_batches add column if not exists myship_ordered boolean not null default false;

-- 哪些訂單品項被歸進這個出貨批次（同一個品項可能只有部分數量被歸進來，因為分批到貨）
create table if not exists shipping_batch_items (
  id                uuid primary key default gen_random_uuid(),
  shipping_batch_id uuid not null references shipping_batches(id) on delete cascade,
  order_item_id     uuid references order_items(id) on delete cascade,
  order_gift_selection_id uuid references order_gift_selections(id) on delete cascade, -- 滿贈品項比照一般商品，也能被歸進出貨批次，只是運費固定0
  qty               int not null,
  shipping_fee      numeric not null default 0, -- 這幾件的運費小計（滿贈品項固定0）
  created_at        timestamptz default now(),
  check ((order_item_id is not null and order_gift_selection_id is null) or (order_item_id is null and order_gift_selection_id is not null))
);
create index if not exists idx_shipping_batch_items_batch on shipping_batch_items (shipping_batch_id);
create index if not exists idx_shipping_batch_items_order_item on shipping_batch_items (order_item_id);

alter table shipping_batches disable row level security;
alter table shipping_batch_items disable row level security;

-- ============================================================
-- 保險機制：不管上面個別關閉RLS的語句有沒有漏掉、或是被 Supabase 專案設定
-- （Authentication → Policies → Enable RLS on new tables）自動重新打開，
-- 這裡動態抓出 public schema 底下「現有的所有表格」統一關閉一次，
-- 每次貼這份 schema.sql 都會自動執行，不用再額外手動關一次。
-- ============================================================
-- ============================================================
-- 3.5節：到貨追蹤（三層結構：我方採購單 → 廠商訂單編號 → 物流單號）
-- 顆粒度精確到「這筆商品/滿贈品項屬於哪一個物流單號」，只記到貨/未到貨兩態
-- ============================================================

-- 廠商訂單編號：一張我方採購單，可能被廠商拆成多筆廠商自己的訂單編號
create table if not exists vendor_order_numbers (
  id              uuid primary key default gen_random_uuid(),
  batch_id        uuid not null references vendor_purchase_batches(id) on delete cascade,
  order_number    text not null,
  created_at      timestamptz default now()
);
create index if not exists idx_vendor_order_numbers_batch on vendor_order_numbers (batch_id);

-- 物流單號：一個廠商訂單編號，可能又被拆成多個物流/運送單號分開寄出
create table if not exists vendor_shipments (
  id                      uuid primary key default gen_random_uuid(),
  vendor_order_number_id  uuid not null references vendor_order_numbers(id) on delete cascade,
  tracking_number         text,
  created_at              timestamptz default now()
);
-- 成本表：這批貨的實際重量（公斤），乘上檔期設定的每公斤運費就是運費成本
alter table vendor_shipments add column if not exists weight_kg numeric;
create index if not exists idx_vendor_shipments_order_number on vendor_shipments (vendor_order_number_id);

-- 物流單號底下裝了哪些品項：可能是一般商品品項(batch_item_id)、也可能是滿贈品項(batch_gift_id)，
-- 兩者擇一，滿贈品項比照一般商品一樣要能被分配進物流單號、一樣追蹤到貨狀態
create table if not exists vendor_shipment_items (
  id              uuid primary key default gen_random_uuid(),
  shipment_id     uuid not null references vendor_shipments(id) on delete cascade,
  batch_item_id   uuid references vendor_purchase_batch_items(id) on delete cascade,
  batch_gift_id   uuid references vendor_purchase_batch_gifts(id) on delete cascade,
  qty             int not null,
  arrived         boolean not null default false,
  created_at      timestamptz default now(),
  check ((batch_item_id is not null and batch_gift_id is null) or (batch_item_id is null and batch_gift_id is not null))
);
create index if not exists idx_vendor_shipment_items_shipment on vendor_shipment_items (shipment_id);
create index if not exists idx_vendor_shipment_items_batch_item on vendor_shipment_items (batch_item_id);
create index if not exists idx_vendor_shipment_items_batch_gift on vendor_shipment_items (batch_gift_id);

alter table vendor_order_numbers disable row level security;
alter table vendor_shipments disable row level security;
alter table vendor_shipment_items disable row level security;

-- ============================================================
-- 保險機制：不管上面個別關閉RLS的語句有沒有漏掉、或是被 Supabase 專案設定
-- （Authentication → Policies → Enable RLS on new tables）自動重新打開，
-- 這裡動態抓出 public schema 底下「現有的所有表格」統一關閉一次，
-- 每次貼這份 schema.sql 都會自動執行，不用再額外手動關一次。
-- ============================================================
-- ============================================================
-- 3.3節：跨顧客重新指派（挪用）與欠貨追蹤
-- ============================================================

-- 補充：採購單品項要能記錄「挪用註記」，方便對帳時看出這幾件商品原本分屬不同顧客
alter table vendor_purchase_batch_items add column if not exists reassignment_note text;

-- 欠貨紀錄：某顧客的某商品被挪用走，欠他幾個，等原本那批貨到貨時優先補給他
create table if not exists backorders (
  id            uuid primary key default gen_random_uuid(),
  campaign_id   uuid not null references campaigns(id) on delete cascade,
  username      text not null,
  product_name  text not null,
  style         text default '',
  qty           int not null,
  fulfilled     boolean not null default false,
  created_at    timestamptz default now()
);
-- 欠貨清單也要能看出是哪個系列的商品（跨系列訂單很常見，只有商品名稱分不出來）
alter table backorders add column if not exists series_name_snapshot text;
create index if not exists idx_backorders_campaign on backorders (campaign_id);
create index if not exists idx_backorders_lookup on backorders (campaign_id, product_name, style, fulfilled, created_at);

alter table backorders disable row level security;

-- ============================================================
-- 多店鋪：同一個網站分成好幾間店（會員、管理員共用；分類、系列、檔期各屬於一間店）
-- 訂單、採購、出貨、滿贈都掛在檔期底下，檔期分店後就自動跟著分開，不用另外標記。
-- ============================================================
create table if not exists stores (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,          -- 前台網址用的店鋪代碼，例如 ?store=hsr-shop
  sort_order  int not null default 0,        -- 前台店鋪選單的順序，數字小的在前；排第一的是預設店鋪
  created_at  timestamptz default now()
);
-- 第一次執行時建立第一間店「崩壞:星穹鐵道」，現有的所有資料都歸到這間店（之後可以在後台「店鋪管理」改名）
insert into stores (name, slug, sort_order)
select '崩壞:星穹鐵道', 'hsr-shop', 0
where not exists (select 1 from stores);

alter table categories add column if not exists store_id uuid references stores(id) on delete restrict;
alter table series     add column if not exists store_id uuid references stores(id) on delete restrict;
alter table campaigns  add column if not exists store_id uuid references stores(id) on delete restrict;
create index if not exists idx_categories_store on categories (store_id);
create index if not exists idx_series_store on series (store_id);
create index if not exists idx_campaigns_store on campaigns (store_id);

-- 還沒有店鋪的資料（既有資料）一律歸到預設店鋪（排第一的那間）
update categories set store_id = (select id from stores order by sort_order, created_at limit 1) where store_id is null;
update series     set store_id = (select id from stores order by sort_order, created_at limit 1) where store_id is null;
update campaigns  set store_id = (select id from stores order by sort_order, created_at limit 1) where store_id is null;

-- 新增資料時沒指定店鋪，自動歸到預設店鋪（批次匯入、舊的新增功能都不用改也不會漏）
create or replace function set_default_store_id() returns trigger as $$
begin
  if new.store_id is null then
    new.store_id := (select id from stores order by sort_order, created_at limit 1);
  end if;
  return new;
end;
$$ language plpgsql;
drop trigger if exists trg_categories_default_store on categories;
create trigger trg_categories_default_store before insert on categories for each row execute function set_default_store_id();
drop trigger if exists trg_series_default_store on series;
create trigger trg_series_default_store before insert on series for each row execute function set_default_store_id();
drop trigger if exists trg_campaigns_default_store on campaigns;
create trigger trg_campaigns_default_store before insert on campaigns for each row execute function set_default_store_id();

-- ============================================================
-- 保險機制：不管上面個別關閉RLS的語句有沒有漏掉、或是被 Supabase 專案設定
-- （Authentication → Policies → Enable RLS on new tables）自動重新打開，
-- 這裡動態抓出 public schema 底下「現有的所有表格」統一關閉一次，
-- 每次貼這份 schema.sql 都會自動執行，不用再額外手動關一次。
-- ============================================================
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;
END $$;
