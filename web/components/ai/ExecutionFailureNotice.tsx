"use client";

import { AlertCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { classifyExecutionFailure } from "@/lib/ai/execution/failure-display";

type ExecutionT = ReturnType<typeof useTranslations<"ai.execution">>;

/** 分类 → 文案（显式分支而不是拼 key，保证 next-intl 键字面量可被静态检查）。 */
function failureCopy(t: ExecutionT, kind: ReturnType<typeof classifyExecutionFailure>) {
  switch (kind) {
    case "provider":
      return { title: t("failureProviderTitle"), hint: t("failureProviderHint") };
    case "format":
      return { title: t("failureFormatTitle"), hint: t("failureFormatHint") };
    case "recipient":
      return { title: t("failureRecipientTitle"), hint: t("failureRecipientHint") };
    case "plan":
      return { title: t("failurePlanTitle"), hint: t("failurePlanHint") };
    default:
      return { title: t("failureUnknownTitle"), hint: t("failureUnknownHint") };
  }
}

/**
 * 执行失败说明（dead_letter / 失败态执行记录）：
 * 先给归类后的「发生了什么 + 下一步怎么办」，再保留原始错误作为排障细节。
 */
export default function ExecutionFailureNotice({
  lastError,
  compact = false,
}: {
  lastError: string;
  compact?: boolean;
}) {
  const t = useTranslations("ai.execution");
  const { title, hint } = failureCopy(t, classifyExecutionFailure(lastError));
  return (
    <div role="alert" className={compact ? "mt-1" : "mt-2"}>
      <p
        className={
          compact
            ? "flex items-start gap-1.5 text-[length:var(--text-xs)] font-[weight:var(--weight-medium)] text-[var(--danger-fg)]"
            : "flex items-start gap-1.5 text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--danger-fg)]"
        }
      >
        <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>{title}</span>
      </p>
      <p
        className={
          compact
            ? "ml-5 mt-0.5 text-[length:var(--text-xs)] text-[var(--muted)]"
            : "ml-5 mt-1 text-[length:var(--text-sm)] text-[var(--muted)]"
        }
      >
        {hint}
      </p>
      <p
        className={
          compact
            ? "ml-5 mt-1 line-clamp-2 break-words text-[length:var(--text-xs)] text-[var(--muted)]"
            : "ml-5 mt-1 break-words text-[length:var(--text-xs)] text-[var(--muted)]"
        }
      >
        {lastError}
      </p>
    </div>
  );
}
