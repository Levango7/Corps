"use client";

/**
 * 决策驾驶舱 · /w/[wid]/assistant/executions
 * 工作区级只读总览：跨执行 KPI、周趋势、需关注任务与最近执行。
 */

import { use } from "react";
import dynamic from "next/dynamic";

const DecisionCockpitPanel = dynamic(() => import("@/components/ai/DecisionCockpitPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

export default function DecisionCockpitPage({ params }: { params: Promise<{ wid: string }> }) {
  const { wid } = use(params);
  return <DecisionCockpitPanel wid={wid} />;
}
