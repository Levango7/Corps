"use client";

/**
 * AI 决策执行中心 · /w/[wid]/assistant
 *
 * 桌面与移动端是两套编排（不是把桌面压窄）：
 * - 桌面：周决策面板 + 委托表单 + 执行列表同屏；
 * - 移动：周决策折叠为摘要卡；主体改为「发起委托 / 执行记录」双 Tab，
 *   默认落在大输入框，主按钮吸底，执行记录用紧凑卡片。
 *
 * 旧对话保留在 /assistant/chat。
 */

import { use, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { ChevronDown } from "lucide-react";
import { useTranslations } from "next-intl";
import AiNotConfiguredBanner from "@/components/ai/AiNotConfiguredBanner";

const DecisionLoopPanel = dynamic(() => import("@/components/ai/DecisionLoopPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

const AgentExecutionPanel = dynamic(() => import("@/components/ai/AgentExecutionPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

type MobileTab = "compose" | "list";

export default function AssistantPage({ params }: { params: Promise<{ wid: string }> }) {
  const { wid } = use(params);
  const tExec = useTranslations("ai.execution");
  const tLoop = useTranslations("ai.decisionLoop");
  /** null = 尚未完成媒体查询；此时只渲染骨架，避免桌面/移动两棵树同时挂载与双轮询。 */
  const [isMobile, setIsMobile] = useState<boolean | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>("compose");

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const tabClass = (active: boolean) =>
    `flex h-11 items-center justify-center gap-2 rounded-[var(--radius-md)] text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] transition-colors ${
      active
        ? "bg-[var(--accent-soft)] text-[var(--accent-soft-fg)]"
        : "text-[var(--fg-2)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
    }`;

  return (
    <>
      <AiNotConfiguredBanner />
      {isMobile === null ? (
        <div className="p-4">
          <div className="h-40 animate-pulse rounded-[var(--radius-lg)] bg-[var(--surface-2)]" />
        </div>
      ) : isMobile ? (
        <div className="pb-[calc(var(--space-6)+env(safe-area-inset-bottom))]">
          {/* 周决策在移动端默认折叠，先让委托表单进首屏 */}
          <details className="mx-4 mt-4 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)]">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 p-4 text-[length:var(--text-base)] font-[weight:var(--weight-semibold)]">
              <span>{tLoop("title")}</span>
              <ChevronDown size={16} className="shrink-0 text-[var(--muted)]" aria-hidden />
            </summary>
            <div className="px-2 pb-2">
              <DecisionLoopPanel wid={wid} />
            </div>
          </details>

          <div
            role="tablist"
            aria-label={tExec("title")}
            className="mx-4 mt-4 grid grid-cols-2 gap-1 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-1"
          >
            <button
              type="button"
              role="tab"
              id="assistant-tab-compose"
              aria-selected={mobileTab === "compose"}
              aria-controls="assistant-panel"
              onClick={() => setMobileTab("compose")}
              className={tabClass(mobileTab === "compose")}
            >
              {tExec("mobileCompose")}
            </button>
            <button
              type="button"
              role="tab"
              id="assistant-tab-list"
              aria-selected={mobileTab === "list"}
              aria-controls="assistant-panel"
              onClick={() => setMobileTab("list")}
              className={tabClass(mobileTab === "list")}
            >
              {tExec("listTitle")}
            </button>
          </div>

          <div
            id="assistant-panel"
            role="tabpanel"
            aria-labelledby={`assistant-tab-${mobileTab}`}
            className="mt-3"
          >
            <AgentExecutionPanel wid={wid} section={mobileTab} />
          </div>
        </div>
      ) : (
        <>
          <DecisionLoopPanel wid={wid} />
          <AgentExecutionPanel wid={wid} section="all" />
        </>
      )}
    </>
  );
}
