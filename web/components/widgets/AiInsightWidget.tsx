"use client";

/**
 * AiInsightWidget — AI 洞察卡片 Widget（用于 WidgetGrid）。
 *
 * 职责：
 * - 先探测 /api/v1/ai/configured；AI 未配置时直接显示占位，不请求 insights
 *   （否则每次打开概览都会留一条 404 控制台红字）
 * - AI 已配置时调用 /api/v1/workspaces/{wid}/ai/insights 拉取 AI 助理生成的洞察
 * - API 不存在（404）或未启用时显示优雅占位（不报错）
 * - 每条洞察：AI 图标 + 标题 + 摘要 + 置信度
 * - 卡片样式 + Sparkles AI 图标
 * - 所有样式走 design token（var(--*)），无裸 hex
 * - lucide-react 图标 size 14/16
 *
 * 容错策略：
 * - 探测失败按「已配置」处理（与 useAiConfigured 同口径，fail-open 仅限探测）
 * - 未配置 / 404 / 501 → 显示"AI 洞察暂未启用"占位
 * - 其他网络错误 → 错误态文案
 * - 空数据 → 显示"暂无洞察"空状态
 * - 永不抛出未捕获异常
 *
 * 用法：
 *   <AiInsightWidget wid={wid} />
 */

import { useCallback, useEffect, useState } from "react";
import { Sparkles, Lightbulb, TrendingUp, AlertTriangle } from "lucide-react";
import { useTranslations } from "next-intl";
import { api, ApiError } from "@/lib/api";
import { useAiConfigured } from "@/lib/ai/use-ai-configured";

/** 单条 AI 洞察 */
interface AiInsight {
  id: string;
  title: string;
  summary: string;
  /** 洞察类型：opportunity（机会）/ risk（风险）/ trend（趋势）/ suggestion（建议） */
  type: "opportunity" | "risk" | "trend" | "suggestion";
  /** 置信度 0~1 */
  confidence?: number;
  createdAt: string;
}

/** ai/insights GET 响应 data */
interface AiInsightData {
  items: AiInsight[];
}

interface AiInsightWidgetProps {
  /** 工作区 ID */
  wid: string;
  /** 最多显示多少条洞察，默认 3 */
  limit?: number;
}

/** 洞察类型 → 图标 + 颜色映射（labelKey 在 dashboard 命名空间下） */
const INSIGHT_META: Record<
  AiInsight["type"],
  { icon: typeof Lightbulb; color: string; labelKey: string }
> = {
  opportunity: { icon: TrendingUp, color: "var(--success)", labelKey: "insightTypeOpportunity" },
  risk: { icon: AlertTriangle, color: "var(--danger)", labelKey: "insightTypeRisk" },
  trend: { icon: TrendingUp, color: "var(--accent)", labelKey: "insightTypeTrend" },
  suggestion: { icon: Lightbulb, color: "var(--warn)", labelKey: "insightTypeSuggestion" },
};

/** 置信度 → 文案 key（null 表示无置信度数据，不渲染） */
function confidenceLabelKey(confidence?: number): string | null {
  if (confidence === undefined) return null;
  if (confidence >= 0.8) return "confidenceHigh";
  if (confidence >= 0.5) return "confidenceMedium";
  return "confidenceLow";
}

export default function AiInsightWidget({ wid, limit = 3 }: AiInsightWidgetProps) {
  const t = useTranslations("dashboard");
  const { configured: aiConfigured, loading: probeLoading } = useAiConfigured();
  const [data, setData] = useState<AiInsightData | null>(null);
  const [loading, setLoading] = useState(true);
  const [notAvailable, setNotAvailable] = useState(false);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await api<AiInsightData>(`/api/v1/workspaces/${wid}/ai/insights`);
      setData(result);
      setNotAvailable(false);
      setError(false);
    } catch (err) {
      // 404 或 ApiError 404/501 → AI 洞察未启用，显示占位而非错误
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        setNotAvailable(true);
      } else {
        setError(true);
      }
    } finally {
      setLoading(false);
    }
  }, [wid]);

  useEffect(() => {
    // 探测中先保持骨架屏，等 /ai/configured 返回再决定是否请求 insights
    if (probeLoading) return;
    // AI 未配置：直接把状态落到「未启用」占位，不发 insights 请求（避免 404 噪音）
    if (!aiConfigured) {
      setNotAvailable(true);
      setError(false);
      setLoading(false);
      return;
    }
    load();
  }, [probeLoading, aiConfigured, load]);

  // 骨架屏
  if (loading) {
    return (
      <div
        className="flex flex-col gap-[var(--space-2)] p-[var(--space-3)]"
        aria-busy="true"
        aria-label={t("aiInsightLoading")}
      >
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="flex flex-col gap-[var(--space-1)]">
            <span className="h-3 w-2/3 rounded bg-[var(--surface-3)] animate-pulse" />
            <span className="h-2 w-full rounded bg-[var(--surface-3)] animate-pulse" />
          </div>
        ))}
      </div>
    );
  }

  // AI 洞察未启用占位
  if (notAvailable) {
    return (
      <div
        className="flex flex-col items-center gap-[var(--space-2)] p-[var(--space-4)] text-center"
        role="status"
      >
        <Sparkles size={16} className="text-[var(--muted)]" aria-hidden />
        <span className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--fg-2)]">
          {t("aiInsightDisabled")}
        </span>
        <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
          {t("aiInsightDisabledHint")}
        </span>
      </div>
    );
  }

  // 错误态
  if (error && !data) {
    return (
      <div
        className="flex items-center gap-[var(--space-2)] p-[var(--space-3)] text-[length:var(--text-sm)] text-[var(--muted)]"
        role="status"
        aria-live="polite"
      >
        <Sparkles size={14} aria-hidden />
        <span>{t("aiInsightLoadFailed")}</span>
      </div>
    );
  }

  const items = (data?.items ?? []).slice(0, limit);

  // 空状态
  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-[var(--space-2)] p-[var(--space-4)] text-center">
        <Sparkles size={16} className="text-[var(--muted)]" aria-hidden />
        <span className="text-[length:var(--text-sm)] text-[var(--muted)]">
          {t("aiInsightEmpty")}
        </span>
        <span className="text-[length:var(--text-xs)] text-[var(--meta)]">
          {t("aiInsightEmptyHint")}
        </span>
      </div>
    );
  }

  return (
    <div
      className="flex flex-col gap-[var(--space-2)] p-[var(--space-3)]"
      role="region"
      aria-label={t("aiInsight")}
    >
      {/* 头部：AI 图标 + 标题 */}
      <div className="flex items-center gap-[var(--space-2)]">
        <Sparkles size={14} className="text-[var(--accent)]" aria-hidden />
        <span className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--fg)]">
          {t("aiInsight")}
        </span>
      </div>

      {/* 洞察列表 */}
      <ul className="flex flex-col gap-[var(--space-2)]">
        {items.map((insight) => {
          const meta = INSIGHT_META[insight.type] ?? INSIGHT_META.suggestion;
          const Icon = meta.icon;
          const confLabelKey = confidenceLabelKey(insight.confidence);
          return (
            <li
              key={insight.id}
              className="flex flex-col gap-[var(--space-1)] rounded-[var(--radius-sm)] border border-[var(--border-soft)] bg-[var(--surface)] p-[var(--space-2)]"
            >
              <div className="flex items-center gap-[var(--space-2)]">
                <Icon size={14} className="shrink-0" style={{ color: meta.color }} aria-hidden />
                <span className="flex-1 truncate text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--fg)]">
                  {insight.title}
                </span>
                {/* 类型标签 */}
                <span
                  className="shrink-0 rounded-[var(--radius-pill)] px-[var(--space-1)] py-[0.5px] text-[length:var(--text-xs)]"
                  style={{
                    color: meta.color,
                    background: `color-mix(in srgb, ${meta.color} 12%, transparent)`,
                  }}
                >
                  {t(meta.labelKey)}
                </span>
              </div>
              {/* 摘要 */}
              <p className="text-[length:var(--text-xs)] leading-[var(--leading-normal)] text-[var(--muted)] line-clamp-2">
                {insight.summary}
              </p>
              {/* 置信度（如有） */}
              {confLabelKey && (
                <span className="text-[length:var(--text-xs)] text-[var(--meta)]">
                  {t(confLabelKey)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
