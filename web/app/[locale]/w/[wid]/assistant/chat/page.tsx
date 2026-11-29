"use client";

import { use } from "react";
import dynamic from "next/dynamic";
import AiNotConfiguredBanner from "@/components/ai/AiNotConfiguredBanner";

const AssistantPanel = dynamic(
  () => import("@/components/ai/AssistantPanel").then((m) => m.AssistantPanel),
  {
    ssr: false,
    loading: () => <div className="animate-pulse h-32 rounded-lg bg-[var(--surface-2)]" />,
  },
);

export default function AssistantChatPage({ params }: { params: Promise<{ wid: string }> }) {
  const { wid } = use(params);
  return (
    <>
      <AiNotConfiguredBanner />
      <AssistantPanel wid={wid} />
    </>
  );
}
