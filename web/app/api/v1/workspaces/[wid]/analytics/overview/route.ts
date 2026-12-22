import { NextRequest, NextResponse } from "next/server";
import { getWorkspaceContextV2, runWithWorkspace } from "@/lib/auth";
import { shanghaiDay, shanghaiWeekKey, CORE_EVENTS } from "@/lib/analytics-time";
import { matchFunnel, type FunnelEvent } from "@/lib/analytics-funnel";
import { summarizeExecutionEvents, summarizeFirstValue } from "@/lib/analytics-execution";
import { apiMsg } from "@/lib/api-messages";
import { requirePermission } from "@/lib/permissions";
import { authFailure } from "@/lib/auth-response";
import { withRed } from "@/lib/red-metrics";

/**
 * GET /api/v1/workspaces/:wid/analytics/overview — 工作区分析概览。
 *
 * P2 数据埋点：注册/激活/留存/转化漏斗。
 *
 * 返回：
 *  - funnel：两段序列化漏斗（获客段 + 激活段，D2 修复）
 *  - daily：最近 14 天每日事件计数（D1 修复：Asia/Shanghai 日界）
 *  - topEvents：Top 8 事件名 + 计数
 *  - waw/coreActiveUsers：周/工作区内核心活跃（D3 修复）
 *  - retention：D1/D7/D30 回访率（D3 修复）
 *  - sessions：窗口内去重 sessionId 计数（D3 修复）
 *  - activeUsers：过渡期保留（面板切换完成前双发），随后移除
 *  - execution：决策执行楔子事件（done / terminal failed / corrected / rolled_back）在当前窗口内的计数与比率
 *  - firstValue：窗口内注册并完成首条决策执行的用户，注册 → 首次 done 的中位分钟数
 *
 * 权限：owner/admin 可见（成员返回 403）。
 * RLS：走 runWithWorkspace，工作区隔离。
 */

/**
 * 获客段漏斗步骤（按 sessionId 分组串联，匿名可算）。
 * label 不写死：labelKey 走 API_MESSAGES，由 apiMsg(req, …) 按请求 locale 现取
 * （与 next-intl 同源的 cookie/Accept-Language 协商，见 lib/api-messages.ts）——
 * 英文用户看分析页不该看到中文漏斗标签（P0-6）。
 */
const ACQUISITION_STEPS = [
  { name: "landing_view", labelKey: "funnelLandingView" },
  { name: "click_signup", labelKey: "funnelClickSignup" },
  { name: "register_submit", labelKey: "funnelRegisterSubmit" },
  { name: "register_success", labelKey: "funnelRegisterSuccess" },
] as const;

/** 激活段漏斗步骤（按 workspaceId+userId 分组串联，全服务端事件）。 */
const ACTIVATION_STEPS = [
  { name: "register_success", labelKey: "funnelRegisterSuccess" },
  { name: "decision_execution_done", labelKey: "funnelDecisionExecutionDone" },
  { name: "activation_completed", labelKey: "funnelActivationCompleted" },
] as const;

const RANGE_DAYS = 14;
const MS_PER_DAY = 86_400_000;

/** D_n 回访观察点（FUNNEL-METRICS §3.3）。 */
const RETENTION_POINTS = [1, 7, 30] as const;

/**
 * 单次查询事件上限（M1 修复：防全量加载导致 OOM / 长事务）。
 * 14 天窗口期下 10_000 条覆盖绝大多数工作区；超出时仅最近 10_000 条参与聚合，
 * totalEvents 仍走独立 count 查询保证准确（不受 take 截断影响）。
 * 调用方可通过 ?limit= 调高（上限 50_000），用于高流量工作区按需放宽。
 */
const DEFAULT_EVENT_LIMIT = 10_000;
const MAX_EVENT_LIMIT = 50_000;

async function getAnalyticsOverview(
  req: NextRequest,
  { params }: { params: Promise<{ wid: string }> },
) {
  const { wid } = await params;
  const ctx = await getWorkspaceContextV2(req, wid);
  if (!ctx)
    // V2 契约上从不返回 null（见 lib/auth.ts 的 WorkspaceContextV2 文档：
    // "调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）"）。
    return NextResponse.json(
      { code: 500, message: apiMsg(req, "internalError"), data: null },
      { status: 500 },
    );
  if (!ctx.ok) return authFailure(ctx, req);

  // 仅 analytics:read 权限可见分析数据
  const denied = await requirePermission(ctx, "analytics", "read", req);
  if (denied) return denied;

  // M1 修复：支持 ?limit= 查询参数按需放宽事件拉取上限
  const limitParam = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "", 10);
  const eventLimit =
    Number.isFinite(limitParam) && limitParam > 0
      ? Math.min(limitParam, MAX_EVENT_LIMIT)
      : DEFAULT_EVENT_LIMIT;

  try {
    const since = new Date(Date.now() - RANGE_DAYS * MS_PER_DAY);

    const data = await runWithWorkspace(
      wid,
      async (tx) => {
        // 拉取窗口内事件（M1 修复：加 take 上限，防大数据量全量加载导致性能退化和 OOM）。
        // totalEvents 走下方独立 count 查询保证准确，不受 take 截断影响。
        const allEvents = await tx.analyticsEvent.findMany({
          where: { workspaceId: wid, createdAt: { gte: since } },
          select: {
            name: true,
            createdAt: true,
            userId: true,
            sessionId: true,
          },
          orderBy: { createdAt: "asc" },
          take: eventLimit,
        });

        // ─── D2 两段序列化漏斗 ───
        // 获客段按 sessionId 分组
        const acquisitionEvents: FunnelEvent[] = allEvents
          .filter((e: { name: string; sessionId: string | null }) =>
            (ACQUISITION_STEPS as readonly { name: string }[]).some((s) => s.name === e.name),
          )
          .map((e: { name: string; createdAt: Date; sessionId: string | null }) => ({
            name: e.name,
            createdAt: e.createdAt,
            groupKey: e.sessionId ?? "null",
          }));
        const acquisition = matchFunnel(
          acquisitionEvents,
          ACQUISITION_STEPS.map((s) => ({ name: s.name, label: apiMsg(req, s.labelKey) })),
        );

        // 激活段按 (workspaceId, userId) 分组——此处 wid 固定，按 userId 分组即可
        const activationEvents: FunnelEvent[] = allEvents
          .filter((e: { name: string; userId: string | null }) =>
            (ACTIVATION_STEPS as readonly { name: string }[]).some((s) => s.name === e.name),
          )
          .filter((e: { userId: string | null }) => !!e.userId)
          .map((e: { name: string; createdAt: Date; userId: string | null }) => ({
            name: e.name,
            createdAt: e.createdAt,
            groupKey: e.userId!,
          }));
        const activation = matchFunnel(
          activationEvents,
          ACTIVATION_STEPS.map((s) => ({ name: s.name, label: apiMsg(req, s.labelKey) })),
        );

        // ─── D1 修复：daily 按 Asia/Shanghai 日界分桶 ───
        const dailyMap = new Map<string, Record<string, number>>();
        for (const e of allEvents) {
          const day = shanghaiDay(e.createdAt);
          if (!dailyMap.has(day)) dailyMap.set(day, {});
          const dayCounts = dailyMap.get(day)!;
          dayCounts[e.name] = (dayCounts[e.name] ?? 0) + 1;
          dayCounts._total = (dayCounts._total ?? 0) + 1;
        }
        const daily = Array.from(dailyMap.entries())
          .map(([date, counts]: [string, Record<string, number>]) => ({ date, ...counts }))
          .sort((a, b) => a.date.localeCompare(b.date));

        // Top 事件名 + 计数（内存排序，避免 Prisma 6 groupBy orderBy _count 类型不兼容）
        const nameCounts = new Map<string, number>();
        for (const e of allEvents) {
          nameCounts.set(e.name, (nameCounts.get(e.name) ?? 0) + 1);
        }
        const topEvents = Array.from(nameCounts.entries())
          .map(([name, count]: [string, number]) => ({ name, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 8);

        // M1 修复：totalEvents 走独立 count 查询，不受 take 截断影响（准确总量）
        const totalEvents = await tx.analyticsEvent.count({
          where: { workspaceId: wid, createdAt: { gte: since } },
        });
        const eventsTruncated = totalEvents > allEvents.length;

        // ─── D3 修复：activeUsers 过渡保留 + coreActiveUsers 严格口径 ───
        // activeUsers（过渡期双发，面板切换完成后移除）：14 天任意事件去重 userId
        const activeUsers = new Set(
          allEvents
            .filter((e: { userId: string | null }) => !!e.userId)
            .map((e: { userId: string | null }) => e.userId!),
        ).size;

        // coreActiveUsers：窗口内 CORE_EVENTS 去重 userId（严格口径）
        const coreActiveUsers = new Set(
          allEvents
            .filter(
              (e: { name: string; userId: string | null }) => CORE_EVENTS.has(e.name) && !!e.userId,
            )
            .map((e: { userId: string | null }) => e.userId!),
        ).size;

        // ─── D3 修复：WAW 周活跃 ───
        // 本工作区内：当前周（周一 00:00 UTC+8 起）CORE_EVENTS 去重 userId
        // 全局 WAW 跨工作区聚合另设端点，此处仅出工作区内值
        const now = Date.now();
        const weekStartKey = shanghaiWeekKey(new Date(now));
        const wawUsers = new Set(
          allEvents
            .filter(
              (e: { name: string; userId: string | null; createdAt: Date }) =>
                CORE_EVENTS.has(e.name) &&
                !!e.userId &&
                shanghaiWeekKey(e.createdAt) === weekStartKey,
            )
            .map((e: { userId: string | null }) => e.userId!),
        ).size;

        // ─── D3 修复：retention D1/D7/D30 ───
        // D_n 回访率 ＝ 工作区内 register_success 所在日（Asia/Shanghai）后第 n 天
        // 产生 ≥1 次 CORE_EVENTS 的用户数 ÷ 注册满 n 天的用户数
        // D0 以 register_success 事件 createdAt 为准（批准口径）
        const retention: Record<string, { active: number; eligible: number; rate: number }> = {};
        const registerEvents = allEvents.filter(
          (e: { name: string; userId: string | null }) =>
            e.name === "register_success" && !!e.userId,
        );
        for (const n of RETENTION_POINTS) {
          let active = 0;
          let eligible = 0;
          for (const reg of registerEvents) {
            const d0 = shanghaiDay(reg.createdAt);
            const d0Time = new Date(d0 + "T00:00:00+08:00").getTime();
            const targetDayStart = d0Time + n * MS_PER_DAY;
            const targetDayEnd = targetDayStart + MS_PER_DAY;
            // 注册满 n 天：targetDayStart <= now
            if (targetDayStart > now) continue;
            eligible++;
            // 第 n 天内有 CORE_EVENTS
            const hasCore = allEvents.some(
              (e: { name: string; userId: string | null; createdAt: Date }) =>
                CORE_EVENTS.has(e.name) &&
                e.userId === reg.userId &&
                e.createdAt.getTime() >= targetDayStart &&
                e.createdAt.getTime() < targetDayEnd,
            );
            if (hasCore) active++;
          }
          const rate = eligible === 0 ? 0 : Math.round((active / eligible) * 100);
          retention[`d${n}`] = { active, eligible, rate };
        }

        // ─── D3 修复：sessions 窗口内去重 sessionId 计数 ───
        const sessions = new Set(
          allEvents
            .filter((e: { sessionId: string | null }) => !!e.sessionId)
            .map((e: { sessionId: string | null }) => e.sessionId!),
        ).size;

        return {
          funnel: { acquisition, activation },
          daily,
          topEvents,
          totalEvents,
          // M1 修复：暴露截断标志，前端可提示"数据量过大，仅展示最近 N 条"
          eventsTruncated,
          eventSampleSize: allEvents.length,
          activeUsers,
          coreActiveUsers,
          waw: { weekStart: weekStartKey, users: wawUsers },
          retention,
          sessions,
          execution: summarizeExecutionEvents(allEvents),
          firstValue: summarizeFirstValue(allEvents),
        };
      },
      ctx.payload.sub,
    );

    return NextResponse.json({
      code: 200,
      data: {
        range: { days: RANGE_DAYS, since: since.toISOString() },
        ...data,
      },
    });
  } catch (error) {
    console.error("[GET analytics/overview] error:", error);
    return NextResponse.json(
      { code: 500, data: null, message: apiMsg(req, "internalError") },
      { status: 500 },
    );
  }
}

// RED 指标接线：Rate/Duration 通过 withRed 包装器自动记录
export const GET = withRed(getAnalyticsOverview);
