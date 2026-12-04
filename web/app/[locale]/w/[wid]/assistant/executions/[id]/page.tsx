"use client";

/**
 * 决策台账 · /w/[wid]/assistant/executions/[id]
 * 一次委托的只读证据页：来源、产物当前状态、KPI 与发起人人工备注。
 */

import { use } from "react";
import dynamic from "next/dynamic";

const ExecutionRunbookPanel = dynamic(() => import("@/components/ai/ExecutionRunbookPanel"), {
  ssr: false,
  loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
});

export default function ExecutionRunbookPage({
  params,
}: {
  params: Promise<{ wid: string; id: string }>;
}) {
  const { wid, id } = use(params);
  return <ExecutionRunbookPanel wid={wid} id={id} />;
}
