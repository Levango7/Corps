"use client";

import { ArrowRight, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";

/**
 * 工作区首页第一入口：把主线的「委托」放在仪表盘 Widget 之前。
 * 链接到助手页；示例入口会自动显示「创建示例材料并填入」卡片。
 */
export default function DelegationEntry({ wid }: { wid: string }) {
  const t = useTranslations("dashboard");
  return (
    <section
      aria-labelledby="delegation-entry-title"
      className="mb-[var(--space-6)] rounded-[var(--radius-lg)] border border-[var(--accent-soft)] bg-[var(--surface)] p-[var(--space-4)] shadow-[var(--elev-sm)] sm:p-[var(--space-5)]"
    >
      <div className="flex flex-col gap-[var(--space-4)] sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[length:var(--text-xs)] font-[weight:var(--weight-medium)] text-[var(--accent)]">
            <Sparkles size={14} aria-hidden="true" />
            {t("delegationEyebrow")}
          </p>
          <h2
            id="delegation-entry-title"
            className="mt-1 text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)] text-[var(--fg)]"
          >
            {t("delegationTitle")}
          </h2>
          <p className="mt-1 max-w-2xl text-[length:var(--text-sm)] text-[var(--muted)]">
            {t("delegationSubtitle")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <a
            href={`/w/${wid}/assistant`}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent)] px-4 py-2 text-[length:var(--text-sm)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
          >
            {t("delegationCta")}
            <ArrowRight size={15} aria-hidden="true" />
          </a>
          <a
            href={`/w/${wid}/assistant?example=1`}
            className="text-[length:var(--text-sm)] text-[var(--accent)] hover:underline"
          >
            {t("delegationExampleCta")}
          </a>
        </div>
      </div>
    </section>
  );
}
