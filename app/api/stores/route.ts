import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { listStores } from "@/lib/stores";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/** 前台：店鋪清單（店鋪選單用，排第一的是預設店鋪） */
export async function GET() {
  const supabase = getSupabaseAdmin();
  const stores = await listStores(supabase);
  return NextResponse.json({ stores });
}
