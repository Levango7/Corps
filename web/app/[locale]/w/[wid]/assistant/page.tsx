"use client";

/**
 * AI 决策执行中心 · /w/[wid]/assistant
 * 旧对话保留在 /assistant/chat；首页只呈现委托、执行证据和撤销。
 */

import { use } from "react";
import dynamic from "next/dynamic";
import AiNotConfiguredBanner from "@/components/ai/AiNotConfiguredBanner";

const DecisionLoopPanel = dynamic(() => import("@/components/ai/DecisionLoopPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

const AgentExecutionPanel = dynamic(() => import("@/components/ai/AgentExecutionPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

export default function AssistantPage({ params }: { params: Promise<{ wid: string }> }) {
  const { wid } = use(params);
  return (
    <>
      <AiNotConfiguredBanner />
      <DecisionLoopPanel wid={wid} />
      <AgentExecutionPanel wid={wid} />
    </>
  );
}
