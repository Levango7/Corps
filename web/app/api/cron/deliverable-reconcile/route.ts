import { NextRequest, NextResponse } from "next/server";
import { apiMsg } from "@/lib/api-messages";
import { reconcileDeliverables } from "@/lib/delivery/reconcile";
import { withRed } from "@/lib/red-metrics";

async function getDeliverableReconciler(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "cronSecretNotConfigured"), data: null },
      { status: 500 },
    );
  }
  if (req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json(
      { code: 401, message: apiMsg(req, "unauthorized"), data: null },
      { status: 401 },
    );
  }

  const rawLimit = Number.parseInt(new URL(req.url).searchParams.get("limit") ?? "20", 10);
  const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
  try {
    const stats = await reconcileDeliverables({ limit });
    return NextResponse.json({ code: 200, data: stats, message: apiMsg(req, "ok") });
  } catch (error) {
    console.error("[cron deliverable-reconcile] error:", error);
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  }
}

export const GET = withRed(getDeliverableReconciler);
